import { test } from "node:test";
import assert from "node:assert/strict";
import { retryLocked } from "./store.js";

const error = (code: string) => Object.assign(new Error(code), { code });

// Runs a step that throws `e` the first `times` times.
async function run(e: Error, times: number) {
  const waits: number[] = [];
  let calls = 0;
  const step = async () => {
    if (++calls <= times) throw e;
    return "saved";
  };
  const result = await retryLocked(step, async (ms) => waits.push(ms)).catch((thrown: unknown) => thrown);
  return { result, calls, waits };
}

test("a locked file is retried, waiting longer each time", async () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    assert.deepEqual(await run(error(code), 2), { result: "saved", calls: 3, waits: [250, 500] });
  }
});

test("still locked after 8 retries: the error is thrown on", async () => {
  const locked = error("EPERM");
  assert.equal((await run(locked, 8)).result, "saved");
  const { result, calls, waits } = await run(locked, Infinity);
  assert.equal(result, locked);
  assert.equal(calls, 9);
  assert.deepEqual(waits, [250, 500, 750, 1000, 1250, 1500, 1750, 2000]);
});

test("other errors are thrown on at once", async () => {
  for (const other of [error("ENOSPC"), new Error("no code")]) {
    assert.deepEqual(await run(other, 1), { result: other, calls: 1, waits: [] });
  }
});
