import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, runCommand, runWorker, type Spawn } from "./worker.js";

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

test("secrets never reach the worker process, but other commands still inherit them", async (t) => {
  const names = ["SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "SOME_OTHER_SECRET"];
  const before = { ...process.env };
  t.after(() => {
    for (const n of names) {
      if (before[n] === undefined) delete process.env[n];
      else process.env[n] = before[n];
    }
  });
  for (const n of names) process.env[n] = "fake-secret";

  // A real child process, started the way the worker is, that writes out the environment it received.
  const dump = (out: string) => ["-e", "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))", out];
  const run: Spawn = (_cmd, args, cwd, timeoutMs, env) => runCommand(process.execPath, dump(args[5]), cwd, timeoutMs, env);
  const dir = mkdtempSync(join(tmpdir(), "wk-"));
  const seen = await runWorker<Record<string, string>>("prover", {}, dir, 30, run);
  for (const n of names) assert.equal(seen[n], undefined, n);
  assert.ok(!JSON.stringify(seen).includes("fake-secret"));
  assert.ok(Object.keys(seen).some((k) => k.toUpperCase() === "PATH"));

  // ship.ts is started with runCommand directly and needs its tokens.
  const out = join(dir, "inherited.json");
  await runCommand(process.execPath, dump(out), ROOT, 30_000);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).SONAR_TOKEN, "fake-secret");
});

test("non-zero exit throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wk-"));
  await assert.rejects(runWorker("prover", {}, dir, 5, async () => 1), /exited 1/);
});
