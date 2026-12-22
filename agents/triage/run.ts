import { readFileSync } from "node:fs";
import { askTirion } from "../../orchestrator/src/tirion.js";
import type { Property } from "../spec_writer/run.js";

export type Counterexample = {
  input: Record<string, unknown>; // argument name -> minimal failing value from the prover
  error: string; // what check raised
};

export type Verdict =
  // input_repr: the prover's repr of the counterexample, added by the orchestrator, not the agent. ship.ts uses it to
  // tell an int past 2**53 (saved as a digit string, which JSON.parse would round) from a real string.
  | { verdict: "REAL_BUG"; explanation: string; failing_input: Record<string, unknown>; input_repr?: string }
  | { verdict: "WRONG_PROPERTY"; what_was_wrong: string; corrected_property: Property }
  | { verdict: "UNSURE"; reason: string };

const PROMPT = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");

// cwd must be the target repo checkout, never Night-Rover, so the model cannot see agents/examples/gold.
export async function triage(
  prop: Property,
  cex: Counterexample,
  source: string,
  cwd: string,
  timeoutS = 600,
): Promise<Verdict> {
  const { id, target, claim, strategy, check, bins } = prop;
  const prompt = `${PROMPT}
\`\`\`json
${JSON.stringify({ id, target, claim, strategy, check, bins }, null, 2)}
\`\`\`

## Counterexample

Input:
\`\`\`json
${JSON.stringify(cex.input, null, 2)}
\`\`\`

Error:
\`\`\`
${cex.error}
\`\`\`

## Function source

\`\`\`python
${source}
\`\`\`
`;
  const { final_text } = await askTirion({ prompt, files: [], cwd, mode: "ask", timeoutS, stage: "Triage" });
  const start = final_text.indexOf("{");
  const end = final_text.lastIndexOf("}");
  const v = start >= 0 && end > start ? JSON.parse(final_text.slice(start, end + 1)) : null;
  const fail = () => new Error(`triage: bad reply for ${id}: ${final_text.slice(0, 200)}`);

  if (v?.verdict === "REAL_BUG" && v.explanation && v.failing_input) return v;
  if (v?.verdict === "UNSURE" && v.reason) return v;
  if (v?.verdict === "WRONG_PROPERTY" && v.what_was_wrong && v.corrected_property) {
    const at = new Date().toISOString();
    return {
      verdict: "WRONG_PROPERTY",
      what_was_wrong: v.what_was_wrong,
      corrected_property: {
        ...v.corrected_property,
        id,
        target,
        state: "proposed",
        round: prop.round,
        rewrites: prop.rewrites + 1,
        history: [...prop.history, { state: "proposed", at, note: `rewritten by triage: ${v.what_was_wrong}` }],
      },
    };
  }
  throw fail();
}
