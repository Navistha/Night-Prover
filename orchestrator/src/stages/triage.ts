import { existsSync, readFileSync } from "node:fs";
import { triage as askTriage, type Verdict } from "../../../agents/triage/run.js";
import { contractProperty, move, type Property } from "../state/store.js";
import { PlanLimitError } from "../tirion.js";
import { insideRepo, saveJson } from "../worker.js";
import { firstLine, wellFormed } from "./spec_writer.js";

export const MAX_REWRITES = 2;

export type Ask = (p: Property, source: string, cwd: string) => Promise<Verdict>;

// A BROKEN property is triaged once; these verdicts keep it BROKEN with this note prefix.
export const triaged = (p: Property) => /^(REAL_BUG|UNSURE):/.test(p.history.at(-1)?.note ?? "");

// agents/triage with the prover's counterexample.
const realAsk: Ask = (p, source, cwd) => {
  const cex = p.counterexample;
  if (!cex) throw new Error("no counterexample saved");
  return askTriage(contractProperty(p), { input: cex.input, error: cex.error }, source, cwd);
};

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// A rewrite must still be a whole property, or the prover would fail on it.
function checkVerdict(v: Verdict): Verdict {
  if (v.verdict !== "WRONG_PROPERTY") return v;
  if (!wellFormed(v.corrected_property)) throw new Error("triage: the corrected property is incomplete");
  return v;
}

const jobId = (p: Property) => `${p.id}@r${p.round}`;

// BROKEN -> REAL_BUG (stays BROKEN, verdict saved for the shipper), UNSURE (stays BROKEN), PROPOSED (rewrite) or REJECTED.
// Every verdict is saved to <workDir>/verdicts/<id>@r<round>.json first, so a resume loads it instead of asking Tirion
// again; a REAL_BUG verdict file is the verdict.json that integrations/github/ship.ts takes.
// An error is retried once; after that the property stays BROKEN as UNSURE, so nothing unchecked is filed as a bug.
// A Claude plan limit is thrown on at once: the pipeline pauses and calls again (budget.ts).
export async function triage(
  p: Property,
  source: string,
  cwd: string,
  log: (message: string) => void,
  ask: Ask = realAsk,
  workDir = ".np-work",
): Promise<Property> {
  if (p.rewrites >= MAX_REWRITES) return move(p, "REJECTED", "rewrite limit");

  const saved = `${workDir}/verdicts/${jobId(p).replace(/[^\w.#-]/g, "_")}.json`;
  let v: Verdict | undefined = existsSync(insideRepo(saved)) ? JSON.parse(readFileSync(insideRepo(saved), "utf8")) : undefined;
  if (!v) {
    const attempt = async () => checkVerdict(await ask(p, source, cwd));
    try {
      v = await attempt();
    } catch (e) {
      if (e instanceof PlanLimitError) throw e;
      log(`${p.id}: triage hit an error, trying once more - ${firstLine(e)}`);
      try {
        v = await attempt();
      } catch (e2) {
        if (e2 instanceof PlanLimitError) throw e2;
        return move(p, "BROKEN", `UNSURE: triage could not decide: ${firstLine(e2)}`);
      }
    }
    if (v.verdict === "REAL_BUG" && p.counterexample?.repr) v = { ...v, input_repr: p.counterexample.repr };
    saveJson(workDir, "verdicts", jobId(p), v);
  }

  if (v.verdict === "REAL_BUG") return move({ ...p, verdict_path: saved }, "BROKEN", `REAL_BUG: ${oneLine(v.explanation)}`);
  if (v.verdict === "UNSURE") return move(p, "BROKEN", `UNSURE: ${oneLine(v.reason)}`);
  // Only the contract fields of the rewrite; the prover's findings of the old version are dropped.
  const c = v.corrected_property;
  const rewritten: Property = {
    id: p.id,
    target: p.target,
    claim: c.claim,
    strategy: c.strategy,
    check: c.check,
    bins: c.bins.map((b) => ({ name: b.name, predicate: b.predicate })),
    state: p.state,
    round: p.round,
    rewrites: p.rewrites + 1,
    history: p.history,
  };
  return move(rewritten, "PROPOSED", `rewritten by triage: ${oneLine(v.what_was_wrong)}`);
}
