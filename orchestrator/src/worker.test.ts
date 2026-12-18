import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorker, type Spawn } from "./worker.js";

// Fake python: echoes the job back as the result.
function fake() {
  const calls: string[][] = [];
  const run: Spawn = async (_cmd, args) => {
    calls.push(args);
    const job = JSON.parse(readFileSync(args[3], "utf8"));
    writeFileSync(args[5], JSON.stringify({ echo: job }));
    return 0;
  };
  return { run, calls };
}

test("writes job, runs the worker module, reads result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wk-"));
  const f = fake();
  const r = await runWorker("prover", { x: 1 }, dir, 5, f.run);
  assert.deepEqual(r, { echo: { x: 1 } });
  assert.deepEqual(f.calls[0].slice(0, 2), ["-m", "workers.prover"]);
});

test("same job twice runs once; a changed job runs again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wk-"));
  const f = fake();
  await runWorker("prover", { x: 1 }, dir, 5, f.run);
  await runWorker("prover", { x: 1 }, dir, 5, f.run);
  assert.equal(f.calls.length, 1);
  await runWorker("prover", { x: 2 }, dir, 5, f.run);
  assert.equal(f.calls.length, 2);
});

test("non-zero exit throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wk-"));
  await assert.rejects(runWorker("prover", {}, dir, 5, async () => 1), /exited 1/);
});
