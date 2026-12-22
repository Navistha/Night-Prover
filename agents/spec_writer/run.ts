import { readFileSync } from "node:fs";
import { askTirion } from "../../orchestrator/src/tirion.js";

export type SpecInput = {
  target: string; // path/file.py::function, relative to the target repo root
  source: string;
  docstring: string;
  imports: string[]; // the module's import lines
  nearby: string[]; // names of other functions in the same module
  module?: string; // the name to import it by, if that is not the target path with dots (python_path in the target yaml)
};

export type Property = {
  id: string;
  target: string;
  claim: string;
  strategy: string;
  check: string;
  bins: { name: string; predicate: string }[];
  state: string;
  round: number;
  rewrites: number;
  history: { state: string; at: string; note: string }[];
};

const PROMPT = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");

// cwd must be the target repo checkout, never Night-Rover, so the model cannot see agents/examples/gold.
export async function writeSpecs(fn: SpecInput, cwd: string, timeoutS = 600): Promise<Property[]> {
  const prompt = `${PROMPT}
target: ${fn.target}${fn.module ? `\n\nImport the module as: ${fn.module}` : ""}

Docstring:
\`\`\`
${fn.docstring}
\`\`\`

Source:
\`\`\`python
${fn.source}
\`\`\`

Module imports: ${fn.imports.length ? fn.imports.join("; ") : "(none)"}

Nearby functions: ${fn.nearby.length ? fn.nearby.join(", ") : "(none)"}
`;
  const { final_text } = await askTirion({ prompt, files: [], cwd, mode: "ask", timeoutS, stage: "SpecWriter" });
  const start = final_text.indexOf("[");
  const end = final_text.lastIndexOf("]");
  const parsed: unknown = start >= 0 && end > start ? JSON.parse(final_text.slice(start, end + 1)) : null;
  if (!Array.isArray(parsed)) {
    throw new Error(`spec_writer: no JSON array in reply for ${fn.target}: ${final_text.slice(0, 200)}`);
  }
  const at = new Date().toISOString();
  return parsed.map((p) => ({
    ...p,
    state: "proposed",
    round: 1,
    rewrites: 0,
    history: [{ state: "proposed", at, note: "written by spec_writer" }],
  }));
}
