import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Property } from "../state/store.js";
import { WorkerTimeoutError, type Spawn } from "../worker.js";
import { maxExamples, prover } from "./prover.js";

// Work dirs must be inside the repo; .np-work/ is gitignored.
const np = fileURLToPath(new URL("../../../.np-work/", import.meta.url));
mkdirSync(np, { recursive: true });
const tmp = mkdtempSync(join(np, "test-prover-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const workDir = () => `.np-work/${basename(tmp)}/${++n}`;

const target = { yaml: "targets/x.yaml", proverTimeoutS: 60, proverMaxExamples: 16000 };
const prop: Property = {
  id: "m.f#stays-flat", target: "m.py::f", claim: "c", strategy: "s", check: "k",
  bins: [{ name: "a", predicate: "x" }, { name: "b", predicate: "y" }],
  state: "ATTACKING", round: 2, rewrites: 0,
  history: [{ state: "ATTACKING", at: "2026-12-18T22:00:00Z", note: "" }],
};
const HELD = { status: "HELD", examples_run: 4000, counterexample: null, bins_hit: { a: 7, b: 0 }, error: null };
const ERROR = { ...HELD, status: "ERROR", examples_run: 0, error: "Traceback:\n  line 1\nImportError: no module x\n" };

// Fake command runner: each call writes the next result, or throws it when it is an Error.
function fake(...results: (object | Error)[]) {
  const jobs: any[] = [];
  const flags: string[][] = []; // what follows --job and --out
  const run: Spawn = async (_cmd, args) => {
    flags.push(args.slice(6));
    const job = JSON.parse(readFileSync(args[3], "utf8"));
    const r = results[jobs.length];
    jobs.push(job);
    if (r instanceof Error) throw r;
    writeFileSync(args[5], JSON.stringify({ job_id: job.job_id, duration_s: 1, ...r }));
    return 0;
  };
  return { run, jobs, flags };
}
const noLog = () => {};

test("budget doubles every round up to the cap", () => {
  assert.deepEqual([1, 2, 3, 10].map((r) => maxExamples(r, 16000)), [2000, 4000, 8000, 16000]);
});

test("HELD: saves examples and bins, and the job follows the contract", async () => {
  const f = fake(HELD);
  // Extras from an earlier round must not reach the worker.
  const p = await prover({ ...prop, examples_run: 1, bins_hit: {}, counterexample: null }, target, noLog, f.run, workDir());
  assert.equal(p.state, "HELD");
  assert.equal(p.examples_run, 4000);
  assert.deepEqual(p.bins_hit, { a: 7, b: 0 });
  assert.equal(p.history.at(-1)?.note, "no counterexample in 4,000 inputs; covered 1 of 2 input categories (never hit: b)");

  const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), "utf8"));
  const job = f.jobs[0];
  assert.deepEqual(Object.keys(job).sort(), schema("worker-io").$defs.job.required.sort());
  assert.deepEqual(Object.keys(job.property).sort(), schema("property").required.sort());
  assert.equal(job.job_id, "m.f#stays-flat@r2");
  assert.deepEqual(job.budget, { max_examples: 4000, timeout_s: 60 });
});

test("BROKEN: saves the counterexample", async () => {
  const counterexample = { input: { x: 0 }, error: "AssertionError: boom", repr: "{'x': 0}" };
  const f = fake({ ...HELD, status: "BROKEN", examples_run: 57, counterexample });
  const p = await prover(prop, target, noLog, f.run, workDir());
  assert.equal(p.state, "BROKEN");
  assert.deepEqual(p.counterexample, counterexample);
  assert.equal(p.history.at(-1)?.note, "after 57 inputs, fails on {'x': 0} with AssertionError: boom");
});

test("INCONCLUSIVE: keeps the reason and is not retried", async () => {
  const f = fake({ ...HELD, status: "INCONCLUSIVE", error: "timed out after 60s" });
  const p = await prover(prop, target, noLog, f.run, workDir());
  assert.equal(p.state, "INCONCLUSIVE");
  assert.match(p.history.at(-1)!.note, /^timed out after 60s; no counterexample in 4,000 inputs/);
  assert.equal(f.jobs.length, 1);
});

test("ERROR then HELD: retried once and logged", async () => {
  const f = fake(ERROR, HELD);
  const logged: string[] = [];
  const p = await prover(prop, target, (m) => logged.push(m), f.run, workDir());
  assert.equal(p.state, "HELD");
  assert.equal(f.jobs.length, 2);
  assert.deepEqual(logged, ["m.f#stays-flat round 2: the prover hit an error, trying once more - ImportError: no module x"]);
});

test("ERROR twice: INCONCLUSIVE with the error in history; a worker timeout counts as an ERROR", async () => {
  const f = fake(new WorkerTimeoutError("timed out"), ERROR);
  const p = await prover(prop, target, noLog, f.run, workDir());
  assert.equal(p.state, "INCONCLUSIVE");
  assert.equal(f.jobs.length, 2);
  assert.equal(p.history.at(-1)?.note, "the prover failed twice: ImportError: no module x");
});

test("rerunning the same job loads the result file without running the worker", async () => {
  const f = fake(HELD);
  const dir = workDir();
  const first = await prover(prop, target, noLog, f.run, dir);
  const second = await prover(prop, target, noLog, f.run, dir);
  assert.equal(f.jobs.length, 1);
  assert.equal(second.state, first.state);
  assert.deepEqual(second.bins_hit, first.bins_hit);
});

test("--bins-first only when asked for, also on the retry, and the job itself stays the same", async () => {
  const usual = fake(HELD);
  await prover(prop, target, noLog, usual.run, workDir());
  assert.deepEqual(usual.flags, [[]]);
  const deeper = fake(ERROR, HELD);
  await prover(prop, target, noLog, deeper.run, workDir(), true);
  assert.deepEqual(deeper.flags, [["--bins-first"], ["--bins-first"]]);
  assert.deepEqual(Object.keys(deeper.jobs[0]), Object.keys(usual.jobs[0]));
});

test("broken setup and paths outside the repo stop the run", async () => {
  await assert.rejects(prover(prop, target, noLog, async () => 1, workDir()), /exited 1/);
  await assert.rejects(prover(prop, target, noLog, fake(HELD).run, "../elsewhere"), /must be inside/);
});
