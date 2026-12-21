import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { move, type Property } from "../state/store.js";
import { WorkerTimeoutError, type Spawn } from "../worker.js";
import { openLog } from "../log/log.js";
import { jobDir, retryVacuity, vacuity } from "./vacuity.js";

// Work dirs must be inside the repo; .np-work/ is gitignored.
const np = fileURLToPath(new URL("../../../.np-work/", import.meta.url));
mkdirSync(np, { recursive: true });
const tmp = mkdtempSync(join(np, "test-vacuity-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const workDir = () => `.np-work/${basename(tmp)}/${++n}`;

const target = { yaml: "targets/x.yaml" };
const prop: Property = {
  id: "m.f#stays-flat", target: "m.py::f", claim: "c", strategy: "s", check: "k",
  bins: [{ name: "a", predicate: "x" }],
  state: "HELD", round: 2, rewrites: 0,
  history: [{ state: "HELD", at: "2026-12-18T22:00:00Z", note: "" }],
  examples_run: 4000, bins_hit: { a: 3 }, counterexample: null,
};
const CHECKED = { status: "VACUITY_CHECKED", mutants_killed: 20, mutants_total: 22, reruns_failed: 0, error: null };
const ERROR = { ...CHECKED, status: "ERROR", mutants_killed: 0, mutants_total: 0, error: "Traceback:\n  line 1\nRuntimeError: mutmut died\n" };

// Fake command runner: each call writes the next result, or throws it when it is an Error.
function fake(...results: (object | Error)[]) {
  const jobs: any[] = [];
  const calls: string[][] = [];
  const run: Spawn = async (_cmd, args) => {
    const job = JSON.parse(readFileSync(args[3], "utf8"));
    const r = results[jobs.length];
    jobs.push(job);
    calls.push(args);
    if (r instanceof Error) throw r;
    writeFileSync(args[5], JSON.stringify({ job_id: job.job_id, duration_s: 1, ...r }));
    return 0;
  };
  return { run, jobs, calls };
}
const noLog = () => {};

test("VACUITY_CHECKED: notes the kill count, and the job follows the contract", async () => {
  const f = fake(CHECKED);
  const p = await vacuity(prop, target, noLog, f.run, workDir());
  assert.equal(p.state, "VACUITY_CHECKED");
  assert.equal(p.history.at(-1)?.note, "killed 20 of 22 planted bugs; passed 5 reruns");
  assert.equal(p.bins_hit?.a, 3); // the prover's findings stay on the property

  const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), "utf8"));
  const job = f.jobs[0];
  assert.equal(f.calls[0][1], "workers.vacuity");
  assert.deepEqual(Object.keys(job).sort(), schema("worker-io").$defs.job.required.sort());
  assert.deepEqual(Object.keys(job.property).sort(), schema("property").required.sort());
  assert.equal(job.job_id, "m.f#stays-flat@r2@vacuity");
});

// Reason code, worker result, history note, log line. None of them is retried.
const REASONS: [string, object, string, string][] = [
  [
    "vacuous",
    { ...CHECKED, status: "REJECTED", mutants_killed: 0, error: "vacuous: killed 0 of 22 mutants of f" },
    "vacuous: killed 0 of 22 mutants of f",
    "Rejected: the property noticed none of the bugs planted in its function (killed 0 of 22 mutants of f)",
  ],
  [
    "flaky",
    { ...CHECKED, status: "REJECTED", reruns_failed: 2, error: "flaky: failed 2 of 5 reruns on the unmutated code" },
    "flaky: failed 2 of 5 reruns on the unmutated code",
    "Rejected: the property does not give the same result every time (failed 2 of 5 reruns on the unmutated code)",
  ],
  [
    "vacuity_unsupported",
    { ...ERROR, error: "m.py::f is decorated; mutmut does not mutate decorated functions, so vacuity cannot be checked" },
    "vacuity_unsupported: mutmut cannot plant bugs in m.py::f",
    "Rejected: could not run the vacuity check on a decorated function (mutmut cannot plant bugs in m.py::f)",
  ],
];
for (const [reason, result, note, line] of REASONS) {
  test(`REJECTED with reason ${reason}: in the history, the log line and the event`, async () => {
    const f = fake(result);
    const p = await vacuity(prop, target, (m) => assert.fail(m), f.run, workDir());
    assert.equal(p.state, "REJECTED");
    assert.equal(p.history.at(-1)?.note, note);
    assert.equal(f.jobs.length, 1);

    const logger = openLog(join(tmp, `log-${reason}`));
    logger.change("Vacuity", p);
    assert.ok(readFileSync(join(logger.dir, "run.log"), "utf8").endsWith(`[Vacuity] m.f#stays-flat: ${line}\n`));
    const event = JSON.parse(readFileSync(join(logger.dir, "events.jsonl"), "utf8"));
    assert.equal(event.reason, reason);
    assert.equal(event.note, note);
  });
}

test("ERROR then VACUITY_CHECKED: retried once and logged", async () => {
  const f = fake(ERROR, CHECKED);
  const logged: string[] = [];
  const p = await vacuity(prop, target, (m) => logged.push(m), f.run, workDir());
  assert.equal(p.state, "VACUITY_CHECKED");
  assert.equal(f.jobs.length, 2);
  assert.deepEqual(logged, ["m.f#stays-flat: the vacuity check hit an error, trying once more - RuntimeError: mutmut died"]);
});

test("ERROR twice: REJECTED, never shipped unchecked; a worker timeout counts as an ERROR", async () => {
  const f = fake(new WorkerTimeoutError("timed out"), ERROR);
  const p = await vacuity(prop, target, noLog, f.run, workDir());
  assert.equal(p.state, "REJECTED");
  assert.equal(p.history.at(-1)?.note, "vacuity_error: RuntimeError: mutmut died");
});

test("rerunning the same job loads the result file without running the worker", async () => {
  const f = fake(CHECKED);
  const dir = workDir();
  await vacuity(prop, target, noLog, f.run, dir);
  const second = await vacuity(prop, target, noLog, f.run, dir);
  assert.equal(f.jobs.length, 1);
  assert.equal(second.state, "VACUITY_CHECKED");
});

test("--retry-vacuity: a check that could not run is HELD again and really runs again", async () => {
  for (const result of [REASONS[2][1], ERROR]) {
    const f = fake(result, result);
    const dir = workDir();
    const rejected = await vacuity(prop, target, noLog, f.run, dir);
    assert.equal(rejected.state, "REJECTED");
    const held = retryVacuity(rejected, dir)!;
    assert.equal(held.state, "HELD");
    assert.equal(held.history.at(-1)?.note, "vacuity check retried: the worker was updated");
    assert.equal(held.history.length, rejected.history.length + 1);
    assert.ok(!existsSync(jobDir(held, dir)));

    const again = fake(CHECKED);
    assert.equal((await vacuity(held, target, noLog, again.run, dir)).state, "VACUITY_CHECKED");
    assert.equal(again.jobs.length, 1);
  }
});

test("--retry-vacuity: every other property stays as it is, and keeps its saved result", () => {
  const dir = workDir();
  mkdirSync(jobDir(prop, dir), { recursive: true });
  for (const note of [REASONS[0][2], REASONS[1][2], "sonar gate failed: x", "rewrite limit"]) {
    assert.equal(retryVacuity(move(prop, "REJECTED", note), dir), undefined, note);
  }
  // Only the last note counts, and only on a rejected property.
  assert.equal(retryVacuity(move(move(prop, "REJECTED", "vacuity_error: x"), "REJECTED", "vacuous: x"), dir), undefined);
  assert.equal(retryVacuity(move(prop, "HELD", "vacuity_error: x"), dir), undefined);
  assert.ok(existsSync(jobDir(prop, dir)));
});

test("broken setup and paths outside the repo stop the run", async () => {
  await assert.rejects(vacuity(prop, target, noLog, async () => 1, workDir()), /exited 1/);
  await assert.rejects(vacuity(prop, target, noLog, fake(CHECKED).run, "../elsewhere"), /must be inside/);
});
