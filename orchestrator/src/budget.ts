// The run's time budget: command line options, the deadline, deeper prover rounds while time remains, and pauses
// when the Claude plan limit is reached. The clock and the stages are passed in, so tests can fake both.
import { parseArgs } from "node:util";
import { maxExamples } from "./stages/prover.js";
import { move, type Property } from "./state/store.js";
import { PlanLimitError } from "./tirion.js";

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };
export const realClock: Clock = { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

type Log = (kind: string, message: string, data?: Record<string, unknown>) => void;

const MINUTE = 60_000;
const PAUSE_MS = 30 * MINUTE;

export const USAGE = "usage: pipeline.ts targets/<name>.yaml [--hours <h>] [--reserve-min <m>] [--retry-vacuity]";

export function parseOptions(argv: string[]): { target: string; hours: number; reserveMin: number; retryVacuity: boolean } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      hours: { type: "string", default: "7" },
      "reserve-min": { type: "string", default: "45" },
      "retry-vacuity": { type: "boolean", default: false },
    },
  });
  if (positionals.length !== 1) throw new Error(USAGE);
  const number = (name: "hours" | "reserve-min") => {
    const text = values[name] ?? "";
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`--${name} must be a number of 0 or more, not '${text}'. ${USAGE}`);
    return Number(text);
  };
  return { target: positionals[0], hours: number("hours"), reserveMin: number("reserve-min"), retryVacuity: values["retry-vacuity"] ?? false };
}

// The run's deadline. A run that never finished keeps its saved one, so a crash does not buy extra time.
export function deadlineFor(lastRun: { status: string; deadline?: string } | undefined, start: number, hours: number) {
  const saved = lastRun?.status === "running" ? Date.parse(lastRun.deadline ?? "") : NaN;
  return Number.isNaN(saved) ? { deadline: start + hours * 60 * MINUTE, reused: false } : { deadline: saved, reused: true };
}

// HELD | INCONCLUSIVE -> ATTACKING for one more round, which --bins-first aims at input categories not hit yet.
export function deeperRound(p: Property, cap: number): Property {
  const round = p.round + 1;
  const budget = maxExamples(round, cap).toLocaleString("en-US");
  return move({ ...p, round }, "ATTACKING", `deeper round ${round}: up to ${budget} inputs, aimed at untested inputs`);
}
// Read from the note, so a deeper round that was cut off is still run as one after a resume.
export const isDeeper = (p: Property) => p.state === "ATTACKING" && /^deeper round \d+:/.test(p.history.at(-1)?.note ?? "");

// A deeper round attacks the same property, so a category that an earlier round hit stays covered.
export function addBins(before: Property, after: Property): Property {
  const bins_hit = { ...before.bins_hit };
  for (const [bin, hits] of Object.entries(after.bins_hit ?? {})) bins_hit[bin] = (bins_hit[bin] ?? 0) + hits;
  return { ...after, bins_hit };
}

// Deeper rounds in passes over the waiting properties, fewest inputs first. No round starts at or after stopAt.
export async function deepen(o: {
  stopAt: number; // the deadline minus the time reserved for the vacuity check and the shipper
  clock: Clock;
  cap: number; // most inputs in one round
  waiting: () => Property[]; // HELD and INCONCLUSIVE
  run: (attacking: Property) => Promise<void>; // saves it, runs the prover, and triages it if it broke
  log: Log;
}): Promise<void> {
  let rounds = 0;
  while (o.clock.now() < o.stopAt) {
    // A last round without a single input (the code cannot be imported, say) would only fail again, all night long.
    const pass = o.waiting().filter((p) => p.examples_run !== 0).sort((a, b) => (a.examples_run ?? 0) - (b.examples_run ?? 0));
    if (pass.length === 0) {
      o.log("nothing_to_deepen", `No property is left to deepen (deeper rounds run: ${rounds}); continuing with the vacuity check.`, { rounds });
      return;
    }
    for (const p of pass) {
      if (o.clock.now() >= o.stopAt) break;
      await o.run(deeperRound(p, o.cap));
      rounds++;
    }
  }
  o.log("deepening_over", `The time for deeper rounds is over (deeper rounds run: ${rounds}); continuing with the vacuity check.`, { rounds });
}

// Runs a step that asks Claude. While the plan limit is reached it waits and tries again, the last time at the deadline.
// Still limited then: undefined, and the step is left for the next run. Other errors are thrown on.
export async function withPlanLimit<T>(step: () => Promise<T>, deadline: number, clock: Clock, log: Log): Promise<T | undefined> {
  for (;;) {
    try {
      return await step();
    } catch (e) {
      if (!(e instanceof PlanLimitError)) throw e;
      const left = deadline - clock.now();
      if (left < 1000) { // not 0: a timer can fire a moment early
        log("plan_limit_skip", "Claude plan limit reached and the deadline has passed; leaving this step for the next run");
        return undefined;
      }
      const wait = Math.min(PAUSE_MS, left);
      const minutes = Math.ceil(wait / MINUTE);
      log("plan_limit_pause", `Claude plan limit reached; pausing AI steps for ${minutes} minute${minutes === 1 ? "" : "s"}`, { minutes });
      await clock.sleep(wait);
    }
  }
}
