import type { Verdict } from "../../../agents/triage/run.js";
import { move, type Property } from "../state/store.js";
import { saveJson } from "../worker.js";

export const MAX_REWRITES = 2;

// A BROKEN property is triaged once; these verdicts keep it BROKEN with this note prefix.
export const triaged = (p: Property) => /^(REAL_BUG|UNSURE):/.test(p.history.at(-1)?.note ?? "");

// FAKE: will call agents/triage. It says UNSURE, never REAL_BUG, because the shipper files real GitHub issues.
const fakeVerdict = async (_p: Property): Promise<Verdict> => ({ verdict: "UNSURE", reason: "triage is not connected yet (fake)" });

// BROKEN -> REAL_BUG (stays BROKEN, verdict saved for the shipper), UNSURE (stays BROKEN), PROPOSED (rewrite) or REJECTED.
export async function triage(p: Property, ask = fakeVerdict, workDir = ".np-work"): Promise<Property> {
  if (p.rewrites >= MAX_REWRITES) return move(p, "REJECTED", "rewrite limit");
  const v = await ask(p);
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  if (v.verdict === "REAL_BUG") {
    const verdict_path = saveJson(workDir, "verdicts", p.id, v);
    return move({ ...p, verdict_path }, "BROKEN", `REAL_BUG: ${oneLine(v.explanation)}`);
  }
  if (v.verdict === "UNSURE") return move(p, "BROKEN", `UNSURE: ${oneLine(v.reason)}`);
  return move({ ...v.corrected_property, history: p.history }, "PROPOSED", `rewritten by triage: ${oneLine(v.what_was_wrong)}`);
}
