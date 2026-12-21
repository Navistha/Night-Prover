import { rmSync } from "node:fs";
import { join } from "node:path";
import { contractProperty, move, type Property, type Target } from "../state/store.js";
import { insideRepo, runWorker, WorkerTimeoutError, type Spawn } from "../worker.js";

// contracts/worker-io.schema.json, $defs.vacuity_result
type Result = {
  job_id: string;
  status: "VACUITY_CHECKED" | "REJECTED" | "ERROR";
  mutants_killed: number;
  mutants_total: number;
  reruns_failed: number;
  duration_s: number;
  error: string | null;
};

const EXAMPLES = 100; // inputs per mutant and per rerun; ~40 s for a 20-40 mutant function
const TIMEOUT_S = 1800;
const SETUP_S = 300; // extra time for the worker to clone the target and make a worktree

// A worker ERROR can be a Python traceback; its last line is the error itself.
const lastLine = (s: string | null) => {
  const line = (s?.trim().split(/\r?\n/).pop() || "unknown error").replace(/\s+/g, " ");
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
};

// The worker used to refuse a decorated function with this message; a result saved back then can still have it.
const isUnsupported = (r: Result) => r.status === "ERROR" && /is decorated; mutmut does not mutate/.test(r.error ?? "");

const jobId = (p: Property) => `${p.id}@r${p.round}@vacuity`;
export const jobDir = (p: Property, workDir: string) => insideRepo(join(workDir, "vacuity", jobId(p).replace(/[^A-Za-z0-9_.-]/g, "_")));

// --retry-vacuity: a property rejected only because its check could not run goes back to HELD, without its saved result.
// Any other property, a vacuous or flaky one included, gives undefined and stays as it is.
export function retryVacuity(p: Property, workDir = ".np-work"): Property | undefined {
  if (p.state !== "REJECTED" || !/^vacuity_(unsupported|error):/.test(p.history.at(-1)?.note ?? "")) return undefined;
  rmSync(jobDir(p, workDir), { recursive: true, force: true, maxRetries: 3 });
  return move(p, "HELD", "vacuity check retried: the worker was updated");
}

// Runs workers.vacuity (mutmut on the target function, then 5 reruns). HELD | INCONCLUSIVE -> VACUITY_CHECKED | REJECTED.
// A finished job is loaded from its result file instead of run again; an ERROR is retried once, then the property
// is REJECTED, since a property whose vacuity could not be checked must not be shipped.
// The note of a rejection starts with its reason code: vacuous, flaky, vacuity_unsupported or vacuity_error.
export async function vacuity(
  p: Property,
  target: Pick<Target, "yaml">,
  log: (message: string) => void,
  run?: Spawn,
  workDir = ".np-work",
): Promise<Property> {
  const job = {
    job_id: jobId(p),
    property: contractProperty(p),
    round: p.round,
    budget: { max_examples: EXAMPLES, timeout_s: TIMEOUT_S },
    target: target.yaml,
    work_dir: workDir,
  };
  const dir = jobDir(p, workDir);

  // A worker that exits non-zero is a broken setup (no Python, bad path): that stops the run instead.
  const attempt = async (): Promise<Result> => {
    try {
      return await runWorker<Result>("vacuity", job, dir, TIMEOUT_S + SETUP_S, run);
    } catch (e) {
      if (!(e instanceof WorkerTimeoutError)) throw e;
      return { job_id: job.job_id, status: "ERROR", mutants_killed: 0, mutants_total: 0, reruns_failed: 0, duration_s: 0, error: e.message };
    }
  };

  let r = await attempt();
  if (r.status === "ERROR" && !isUnsupported(r)) {
    log(`${p.id}: the vacuity check hit an error, trying once more - ${lastLine(r.error)}`);
    rmSync(join(dir, "result.json"), { force: true }); // or the helper would load the ERROR again
    r = await attempt();
  }
  const killed = `killed ${r.mutants_killed} of ${r.mutants_total} planted bugs`;
  if (r.status === "VACUITY_CHECKED") return move(p, "VACUITY_CHECKED", `${killed}; passed 5 reruns`);
  if (r.status === "REJECTED") return move(p, "REJECTED", lastLine(r.error));
  if (isUnsupported(r)) return move(p, "REJECTED", `vacuity_unsupported: mutmut cannot plant bugs in ${p.target}`);
  return move(p, "REJECTED", `vacuity_error: ${lastLine(r.error)}`);
}
