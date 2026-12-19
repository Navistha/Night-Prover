import { proverFinished } from "../stages/prover.js";
import { triaged } from "../stages/triage.js";
import type { Property } from "../state/store.js";
import { stamp, WORDS } from "./log.js";

// Describes where a killed run stopped. Stages handle all properties before the next stage starts,
// so the run stopped in the first step that still has a property waiting for it.
export function resumeInfo(props: Property[], provenAlready: (p: Property) => boolean = proverFinished) {
  if (props.length === 0) return { message: "Resumed after crash before any property was written.", data: { total: 0 } };

  const lastAt = (p: Property) => p.history.at(-1)?.at ?? "";
  const last = props.reduce((a, p) => (lastAt(p) > lastAt(a) ? p : a), props[0]);
  const saved = `(last saved: ${last.id} ${WORDS[last.state] ?? last.state} at ${stamp(new Date(lastAt(last)))}). Finished work is kept and will not be redone.`;
  const total = props.length;
  const data = { total, last_property: last.id, last_state: last.state };

  if (props.every((p) => !p.history.some((h) => h.state === "ATTACKING"))) {
    return { message: `Resumed after crash before the Prover step: ${total} properties were already written ${saved}`, data: { step: "SpecWriter", ...data } };
  }
  const steps: [string, (p: Property) => boolean][] = [
    ["Prover", (p) => !provenAlready(p)],
    ["Triage", (p) => p.state === "BROKEN" && !triaged(p)],
    ["Vacuity", (p) => ["ATTACKING", "HELD", "INCONCLUSIVE"].includes(p.state)],
    ["Shipper", (p) => p.state === "VACUITY_CHECKED" || (p.state === "BROKEN" && p.verdict_path !== undefined && !p.issue_url)],
  ];
  const current = steps.find(([, waiting]) => props.some(waiting));
  if (!current) return { message: `Resumed after crash during the Reporter step: all ${total} properties were already finished ${saved}`, data: { step: "Reporter", ...data } };

  const [step, waiting] = current;
  const finished = props.filter((p) => !waiting(p)).length;
  return {
    message: `Resumed after crash during the ${step} step, at property ${finished + 1} of ${total}: ${finished} of ${total} had already finished that step ${saved}`,
    data: { step, at_property: finished + 1, finished, ...data },
  };
}
