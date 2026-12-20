import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contractProperty, move, type Counterexample, type Property, type Target } from "../state/store.js";
import { insideRepo, runWorker, WorkerTimeoutError, type Spawn } from "../worker.js";

// contracts/worker-io.schema.json, $defs.result
type Result = {
  job_id: string;
  status: "HELD" | "BROKEN" | "INCONCLUSIVE" | "ERROR";
  examples_run: number;
  counterexample: Counterexample | null;
  bins_hit: Record<string, number>;
  duration_s: number;
  error: string | null;
};

const SETUP_S = 300; // extra time for the worker to clone the target and make a worktree

export const maxExamples = (round: number, cap: number) => Math.min(1000 * 2 ** round, cap);

const inputs = (n: number) => `${n.toLocaleString("en-US")} inputs`;
const short = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
};
// A worker ERROR is a Python traceback; its last line is the error itself.
const lastLine = (s: string | null) => short(s?.trim().split(/\r?\n/).pop() || "unknown error");

function describe(r: Result): string {
  if (r.status === "ERROR") return `the prover failed twice: ${lastLine(r.error)}`;
  if (r.status === "BROKEN") {
    return `after ${inputs(r.examples_run)}, fails on ${short(r.counterexample?.repr ?? "?")} with ${short(r.counterexample?.error ?? "?")}`;
  }
  const names = Object.keys(r.bins_hit);
  const missed = names.filter((n) => r.bins_hit[n] === 0);
  const bins = `covered ${names.length - missed.length} of ${names.length} input categories${missed.length ? ` (never hit: ${missed.join(", ")})` : ""}`;
  const found = `no counterexample in ${inputs(r.examples_run)}; ${bins}`;
  return r.status === "HELD" ? found : `${short(r.error ?? "unknown reason")}; ${found}`;
}

const jobId = (p: Property) => `${p.id}@r${p.round}`;
export const jobDir = (p: Property, workDir: string) => insideRepo(join(workDir, "prover", jobId(p).replace(/[^A-Za-z0-9_.-]/g, "_")));

// Whether the prover is done with the property's current round, even if the run died before saving the new state.
export function proverFinished(p: Property, workDir = ".np-work"): boolean {
  if (p.state !== "ATTACKING") return p.state !== "PROPOSED";
  const path = join(jobDir(p, workDir), "result.json");
  if (!existsSync(path)) return false;
  try {
    return JSON.parse(readFileSync(path, "utf8")).status !== "ERROR";
  } catch {
    return false;
  }
}

// Runs workers.prover for one round. ATTACKING -> HELD | BROKEN | INCONCLUSIVE.
// A finished job is loaded from its result file instead of run again; an ERROR is retried once.
// binsFirst is for deeper rounds (budget.ts): aim at input categories no earlier round hit.
export async function prover(
  p: Property,
  target: Pick<Target, "yaml" | "proverTimeoutS" | "proverMaxExamples">,
  log: (message: string) => void,
  run?: Spawn,
  workDir = ".np-work",
  binsFirst = false,
): Promise<Property> {
  const job = {
    job_id: jobId(p),
    property: contractProperty(p),
    round: p.round,
    budget: { max_examples: maxExamples(p.round, target.proverMaxExamples), timeout_s: target.proverTimeoutS },
    target: target.yaml,
    work_dir: workDir,
  };
  const dir = jobDir(p, workDir);

  // A worker that exits non-zero is a broken setup (no Python, bad path): that stops the run instead.
  const attempt = async (): Promise<Result> => {
    try {
      return await runWorker<Result>("prover", job, dir, target.proverTimeoutS + SETUP_S, run, binsFirst);
    } catch (e) {
      if (!(e instanceof WorkerTimeoutError)) throw e;
      return { job_id: job.job_id, status: "ERROR", examples_run: 0, counterexample: null, bins_hit: {}, duration_s: 0, error: e.message };
    }
  };

  let r = await attempt();
  if (r.status === "ERROR") {
    log(`${p.id} round ${p.round}: the prover hit an error, trying once more - ${lastLine(r.error)}`);
    rmSync(join(dir, "result.json"), { force: true }); // or the helper would load the ERROR again
    r = await attempt();
  }
  const found = { ...p, examples_run: r.examples_run, bins_hit: r.bins_hit, counterexample: r.counterexample };
  return move(found, r.status === "ERROR" ? "INCONCLUSIVE" : r.status, describe(r));
}
