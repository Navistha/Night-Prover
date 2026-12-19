// Helpers for the fixtures. Notes and events have the wording the real stages write.
import { WORDS } from "../../../orchestrator/src/log/log.js";
import type { Property } from "../../../orchestrator/src/state/store.js";
import type { RunEvent, ShipRecord } from "../report.js";

export const TARGET = { name: "demo-shop", repo: "https://github.com/example/demo-shop" }; // made up

const START = Date.UTC(2026, 11, 19, 17, 30);
/** The time so many minutes into the night. */
export const at = (minute: number) => new Date(START + minute * 60_000).toISOString();

export type Step = [minute: number, state: string, note: string];

/** A property whose state is that of its last step. */
export function rule(target: string, slug: string, claim: string, steps: Step[], extra: Partial<Property> = {}): Property {
  const module = target.replace(".py::", ".").replaceAll("/", ".");
  return {
    id: `${module}#${slug}`,
    target,
    claim,
    strategy: "strategies = {}",
    check: "def check(): ...",
    bins: Object.keys(extra.bins_hit ?? {}).map((name) => ({ name, predicate: "True" })),
    state: steps[steps.length - 1][1],
    round: 1,
    rewrites: 0,
    history: steps.map(([minute, state, note]) => ({ state, at: at(minute), note })),
    ...extra,
  };
}

/** The steps of the first prover round for the rule at this position in the queue: ten minutes each. */
export function firstRound(index: number, state: string, note: string): Step[] {
  return [
    [2 + index / 2, "PROPOSED", "written by spec_writer"],
    [20 + 10 * index, "ATTACKING", "Hypothesis is trying to break it with up to 2,000 inputs"],
    [28 + 10 * index, state, note],
  ];
}

export const heldNote = (inputs: string) => `no counterexample in ${inputs} inputs; covered 2 of 2 input categories`;

export const event = (minute: number, stage: string, kind: string, message: string, data: object = {}): RunEvent => ({
  at: at(minute), stage, event: kind, message, ...data,
});

export const runStart = (minute: number, saved: number) =>
  event(minute, "Pipeline", "run_start", `Run started on target ${TARGET.name} (${TARGET.repo}). ${saved} properties saved from earlier runs.`, {
    target: TARGET.name, repo: TARGET.repo, saved,
  });

export const functionsFound = (minute: number, functions: string[]) =>
  event(minute, "Scout", "functions_found", `Found ${functions.length} functions to check: ${functions.join(", ")}`, { functions });

export const runEnd = (minute: number, total: number) =>
  event(minute, "Pipeline", "run_end", `Run finished: ${total} properties.`, { total });

/** The other events plus one state_change per history entry, as log.change() writes them, in order. */
export function withChanges(props: Property[], others: RunEvent[]): RunEvent[] {
  const changes = props.flatMap((p) =>
    p.history.map(({ state, at: time, note }) => ({
      at: time, stage: "Pipeline", event: "state_change", message: `${p.id}: ${WORDS[state] ?? state} - ${note}`, property: p.id, state, note,
    })),
  );
  return [...others, ...changes].sort((a, b) => a.at.localeCompare(b.at));
}

export const prUrl = (number: number) => `${TARGET.repo}/pull/${number}`;
export const issueUrl = (number: number) => `${TARGET.repo}/issues/${number}`;

export const merged = (number: number) => `quality gate passed, PR merged: ${prUrl(number)}`;

export function shipRecord(p: Property, minute: number, extra: Partial<ShipRecord>): ShipRecord {
  return { property: p.id, status: "tested", sessionIds: [`sess_${p.id.split("#")[1]}`], at: at(minute), ...extra };
}

export const shippedRecord = (p: Property, minute: number, pr: number, costUsd: number) =>
  shipRecord(p, minute, { status: "SHIPPED", pr: { number: pr, url: prUrl(pr) }, gate: { status: "OK", failedConditions: [] }, costUsd });
