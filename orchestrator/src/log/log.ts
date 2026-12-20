// Run log for humans and machines: every event goes to runs/<date>/run.log as one plain-English
// line and to runs/<date>/events.jsonl as JSON. Lines are appended synchronously so a kill loses nothing.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Property } from "../state/store.js";

const pad = (n: number) => String(n).padStart(2, "0");
// Local time, "2026-12-20 02:14:03".
export const stamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// What each state means, in words (contracts/states.md).
export const WORDS: Record<string, string> = {
  PROPOSED: "proposed",
  ATTACKING: "attack started",
  HELD: "held",
  BROKEN: "broken (counterexample found)",
  INCONCLUSIVE: "inconclusive",
  VACUITY_CHECKED: "passed the vacuity check",
  SHIPPED: "shipped as a pytest test",
  REJECTED: "rejected",
};
// Reason codes of a vacuity rejection, the "<code>: <detail>" at the start of its history note (contracts/states.md).
const REJECTED_BECAUSE: Record<string, string> = {
  vacuous: "the property noticed none of the bugs planted in its function",
  flaky: "the property does not give the same result every time",
  vacuity_unsupported: "could not run the vacuity check on a decorated function",
  vacuity_error: "the vacuity check itself failed, so the property stays unchecked",
};
const WITH_ROUND = ["ATTACKING", "HELD", "BROKEN", "INCONCLUSIVE"];

export type Logger = ReturnType<typeof openLog>;

export function openLog(runsRoot: string, start = new Date()) {
  const dir = join(runsRoot, stamp(start).slice(0, 10));
  mkdirSync(dir, { recursive: true });

  const event = (stage: string, kind: string, message: string, data: Record<string, unknown> = {}) => {
    const now = new Date();
    const line = `${stamp(now)} [${stage}] ${message}`;
    appendFileSync(join(dir, "run.log"), line + "\n");
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: now.toISOString(), stage, event: kind, message, ...data }) + "\n");
    console.log(line);
  };

  return {
    dir,
    event,
    // One line per property state change, e.g. "[Prover] risk.stop#flat round 3: held - no counterexample in 5,000 inputs".
    change(stage: string, p: Property) {
      const note = p.history.at(-1)?.note ?? "";
      const round = WITH_ROUND.includes(p.state) ? ` round ${p.round}` : "";
      let what = `${WORDS[p.state] ?? p.state} - ${note}`;
      if (p.state === "PROPOSED") what = `proposed${p.rewrites ? ` again (rewrite ${p.rewrites})` : ""}: "${p.claim}"`;
      const [, code, detail] = (p.state === "REJECTED" && /^(\w+): (.*)$/.exec(note)) || [];
      const reason = code && Object.hasOwn(REJECTED_BECAUSE, code) ? code : undefined;
      if (reason) what = `Rejected: ${REJECTED_BECAUSE[reason]} (${detail})`;
      event(stage, "state_change", `${p.id}${round}: ${what}`, {
        property: p.id, state: p.state, round: p.round, rewrites: p.rewrites, note, reason,
      });
    },
  };
}
