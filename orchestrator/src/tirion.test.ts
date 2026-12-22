import { test } from "node:test";
import assert from "node:assert/strict";
import { type AiCall, askTirion, onAiCall, PlanLimitError, TirionTimeoutError, type RunResult } from "./tirion.js";

// Trimmed from a real `tirion --format result-json` run.
const OK = JSON.stringify({
  schema_version: 1,
  session_id: "sess_c7233552074696f7",
  outcome: { status: "completed" },
  exit_code: 0,
  final_text: "pong",
  usage: { session: { input_tokens: 15573, output_tokens: 4 } },
  effective_model: "claude-opus-5-5",
});
const opts = { prompt: "hi", files: ["a.py"], cwd: "/repo", mode: "ask", timeoutS: 60 };

function fake(...results: RunResult[]) {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return results[calls.length - 1];
  };
  return { run, calls };
}

test("success parses final_text, session_id and estimates cost", async () => {
  const f = fake({ code: 0, stdout: OK, stderr: "" });
  const r = await askTirion(opts, f.run);
  assert.equal(r.final_text, "pong");
  assert.equal(r.session_id, "sess_c7233552074696f7");
  assert.equal(r.estimated_cost, (15573 * 4 + 4 * 20) / 1e6);
  assert.deepEqual(f.calls[0], [
    "-p", "hi", "-p", "@a.py",
    "--prompt-permission-mode", "fail-on-ask", "--format", "result-json",
    "--timeout", "60", "--cd", "/repo", "--mode", "ask",
  ]);
});

test("each answered call is passed on with its stage, and Tirion's own cost when the JSON has one", async (t) => {
  const calls: AiCall[] = [];
  onAiCall((call) => calls.push(call));
  t.after(() => onAiCall(undefined));
  const priced = JSON.stringify({ ...JSON.parse(OK), cost: { estimated_usd_micros: 123_400 } });
  await askTirion({ ...opts, stage: "Triage" }, fake({ code: 0, stdout: priced, stderr: "" }).run);
  await askTirion(opts, fake({ code: 0, stdout: OK, stderr: "" }).run);
  await assert.rejects(askTirion(opts, fake({ code: 143, stdout: "", stderr: "" }).run), TirionTimeoutError);
  assert.deepEqual(calls, [
    { stage: "Triage", cost_usd: 0.1234, session_id: "sess_c7233552074696f7" },
    { stage: "unknown", cost_usd: (15573 * 4 + 4 * 20) / 1e6, session_id: "sess_c7233552074696f7" },
  ]);
});

test("exit 75 retries once", async () => {
  const f = fake({ code: 75, stdout: "", stderr: "connection lost" }, { code: 0, stdout: OK, stderr: "" });
  const r = await askTirion(opts, f.run);
  assert.equal(r.final_text, "pong");
  assert.equal(f.calls.length, 2);
});

test("exit 143 throws TirionTimeoutError", async () => {
  const f = fake({ code: 143, stdout: "", stderr: "" });
  await assert.rejects(askTirion(opts, f.run), TirionTimeoutError);
});

test("plan usage limit throws PlanLimitError", async () => {
  const f = fake({ code: 1, stdout: "", stderr: "Claude plan usage limit reached; resets at 3am" });
  await assert.rejects(askTirion(opts, f.run), PlanLimitError);
});
