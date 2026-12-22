import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Verdict } from "../../../agents/triage/run.js";
import type { Property } from "../state/store.js";
import { PlanLimitError } from "../tirion.js";
import { triage, triaged, type Ask } from "./triage.js";

// Work dirs must be inside the repo; .np-work/ is gitignored.
const np = fileURLToPath(new URL("../../../.np-work/", import.meta.url));
mkdirSync(np, { recursive: true });
const tmp = mkdtempSync(join(np, "test-triage-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const workDir = () => `.np-work/${basename(tmp)}/${++n}`;
const root = fileURLToPath(new URL("../../../", import.meta.url));

const prop: Property = {
  id: "m.f#stays-flat", target: "m.py::f", claim: "c", strategy: "s", check: "k",
  bins: [{ name: "a", predicate: "x" }],
  state: "BROKEN", round: 2, rewrites: 0,
  history: [{ state: "BROKEN", at: "2026-12-18T22:00:00Z", note: "fails on x=1" }],
  examples_run: 10, bins_hit: { a: 1 }, counterexample: { input: { x: 1 }, error: "AssertionError", repr: "x=1" },
};
const BUG: Verdict = { verdict: "REAL_BUG", explanation: "f returns\n x + 1", failing_input: { x: 1 } };
const UNSURE: Verdict = { verdict: "UNSURE", reason: "can't tell" };
const WRONG: Verdict = {
  verdict: "WRONG_PROPERTY", what_was_wrong: "x may be 0",
  corrected_property: { ...prop, claim: "c2", strategy: "s2", check: "k2", state: "proposed", rewrites: 1, history: [] },
};

// Fake agent: each call returns the next verdict, or throws it when it is an Error.
function fake(...replies: (Verdict | Error)[]) {
  const calls: { source: string; cwd: string }[] = [];
  const ask: Ask = async (_p, source, cwd) => {
    const r = replies[calls.length];
    calls.push({ source, cwd });
    if (r instanceof Error) throw r;
    return r;
  };
  return { ask, calls };
}
const noLog = () => {};

test("REAL_BUG: stays BROKEN, verdict.json saved for the shipper", async () => {
  const f = fake(BUG);
  const p = await triage(prop, "def f(x): ...", "/checkout", noLog, f.ask, workDir());
  assert.deepEqual(f.calls, [{ source: "def f(x): ...", cwd: "/checkout" }]);
  assert.equal(p.state, "BROKEN");
  assert.equal(p.history.at(-1)?.note, "REAL_BUG: f returns x + 1");
  assert.ok(triaged(p));
  assert.deepEqual(JSON.parse(readFileSync(join(root, p.verdict_path!), "utf8")), { ...BUG, input_repr: "x=1" });
});

test("REAL_BUG: the verdict keeps the repr of a 10**309 counterexample, which the prover saved as digits", async () => {
  const huge = `1${"0".repeat(309)}`;
  const counterexample = { input: { x: huge }, error: "AssertionError", repr: `{'x': ${huge}}` };
  const p = await triage({ ...prop, counterexample }, "", "/c", noLog, fake({ ...BUG, failing_input: { x: huge } }).ask, workDir());
  const saved = JSON.parse(readFileSync(join(root, p.verdict_path!), "utf8"));
  assert.deepEqual(saved.failing_input, { x: huge });
  assert.equal(saved.input_repr, `{'x': ${huge}}`);
});

test("UNSURE: stays BROKEN, no verdict_path, so it is not filed", async () => {
  const p = await triage(prop, "", "/c", noLog, fake(UNSURE).ask, workDir());
  assert.equal(p.state, "BROKEN");
  assert.equal(p.history.at(-1)?.note, "UNSURE: can't tell");
  assert.equal(p.verdict_path, undefined);
  assert.ok(triaged(p));
});

test("WRONG_PROPERTY: rewrite goes back to PROPOSED with only contract fields", async () => {
  const p = await triage(prop, "", "/c", noLog, fake(WRONG).ask, workDir());
  assert.equal(p.state, "PROPOSED");
  assert.equal(p.claim, "c2");
  assert.equal(p.rewrites, 1);
  assert.equal(p.round, 2);
  assert.equal(p.counterexample, undefined);
  assert.deepEqual(p.history.map((h) => h.note), ["fails on x=1", "rewritten by triage: x may be 0"]);
  assert.ok(!triaged(p));
});

test("rewrite limit: REJECTED without asking", async () => {
  const f = fake(BUG);
  const p = await triage({ ...prop, rewrites: 2 }, "", "/c", noLog, f.ask, workDir());
  assert.equal(p.state, "REJECTED");
  assert.equal(f.calls.length, 0);
});

test("error then verdict: retried once and logged; an incomplete rewrite counts as an error", async () => {
  const bad: Verdict = { ...WRONG, corrected_property: { ...WRONG.corrected_property, check: "" } };
  const f = fake(bad, BUG);
  const logged: string[] = [];
  const p = await triage(prop, "", "/c", (m) => logged.push(m), f.ask, workDir());
  assert.equal(f.calls.length, 2);
  assert.equal(p.history.at(-1)?.note, "REAL_BUG: f returns x + 1");
  assert.deepEqual(logged, ["m.f#stays-flat: triage hit an error, trying once more - triage: the corrected property is incomplete"]);
});

test("error twice: UNSURE, never filed as a bug", async () => {
  const p = await triage(prop, "", "/c", noLog, fake(new Error("a"), new Error("tirion timed out")).ask, workDir());
  assert.equal(p.state, "BROKEN");
  assert.equal(p.history.at(-1)?.note, "UNSURE: triage could not decide: tirion timed out");
  assert.equal(p.verdict_path, undefined);
});

test("a plan limit stops the run without a retry", async () => {
  const f = fake(new PlanLimitError("limit"));
  await assert.rejects(triage(prop, "", "/c", noLog, f.ask, workDir()), PlanLimitError);
  assert.equal(f.calls.length, 1);
});

test("rerunning loads the saved verdict without asking Tirion; a new round asks again", async () => {
  const dir = workDir();
  const f = fake(BUG, UNSURE);
  await triage(prop, "", "/c", noLog, f.ask, dir);
  const again = await triage(prop, "", "/c", noLog, f.ask, dir);
  assert.equal(f.calls.length, 1);
  assert.equal(again.history.at(-1)?.note, "REAL_BUG: f returns x + 1");
  const next = await triage({ ...prop, round: 3 }, "", "/c", noLog, f.ask, dir);
  assert.equal(f.calls.length, 2);
  assert.equal(next.history.at(-1)?.note, "UNSURE: can't tell");
});

test("the real agent needs a counterexample: without one it ends UNSURE", async () => {
  const p = await triage({ ...prop, counterexample: null }, "", "/c", noLog, undefined, workDir());
  assert.equal(p.history.at(-1)?.note, "UNSURE: triage could not decide: no counterexample saved");
});
