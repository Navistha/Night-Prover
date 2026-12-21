import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { move, openState, type Property } from "../state/store.js";
import { PlanLimitError } from "../tirion.js";
import { insideRepo, WorkerTimeoutError, type Spawn } from "../worker.js";
import { shipper } from "./shipper.js";
import { triage, triaged } from "./triage.js";

// Work dirs must be inside the repo; .np-work/ is gitignored. Every test uses a fake runner: ship.ts never runs.
mkdirSync(insideRepo(".np-work"), { recursive: true });
const tmp = mkdtempSync(insideRepo(".np-work/test-shipper-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const workDir = () => `.np-work/${basename(tmp)}/${++n}`;
process.env.SONAR_TOKEN = "fake";

const target = { yaml: "targets/x.yaml" };
const PR = { number: 7, url: "https://github.com/o/r/pull/7" };
const ISSUE = { number: 8, url: "https://github.com/o/r/issues/8" };
const VERDICT = { verdict: "REAL_BUG" as const, explanation: "f returns 2\nfor 0.", failing_input: { x: 0 } };
const base: Property = {
  id: "pkg.m.f#stays-flat", target: "pkg/m.py::f", claim: "c", strategy: "s", check: "k", bins: [],
  state: "PROPOSED", round: 1, rewrites: 0, history: [], examples_run: 5, bins_hit: {}, counterexample: null,
};
const checked = move(base, "VACUITY_CHECKED", "mutants killed 3/4");
const broken = move(base, "BROKEN", "after 5 inputs, fails");

// Fake command runner: writes the ship record (if any) and returns the exit code, or throws.
function fake(dir: string, record: object | undefined, code: number | Error = 0) {
  const calls: string[][] = [];
  const run: Spawn = async (_cmd, args) => {
    calls.push(args.slice(2)); // after `--import tsx`
    if (record) {
      mkdirSync(insideRepo(`${dir}/ship`), { recursive: true });
      writeFileSync(insideRepo(`${dir}/ship/pkg-m-f-stays-flat.json`), JSON.stringify({ property: base.id, ...record }));
    }
    if (code instanceof Error) throw code;
    return code;
  };
  return { run, calls };
}
const last = (p: Property) => p.history.at(-1)!.note;
const noLog = (m: string) => assert.fail(`unexpected log: ${m}`);

test("PR merged: SHIPPED with the link, and ship.ts gets a contract-shaped property", async () => {
  const dir = workDir();
  const f = fake(dir, { status: "SHIPPED", pr: PR });
  const p = await shipper(checked, target, noLog, f.run, dir);
  assert.equal(p.state, "SHIPPED");
  assert.equal(last(p), `quality gate passed, PR merged: ${PR.url}`);
  const path = `${dir}/properties/${base.id}.json`;
  assert.deepEqual(f.calls, [["integrations/github/ship.ts", path, "targets/x.yaml"]]);
  const schema = JSON.parse(readFileSync(insideRepo("contracts/property.schema.json"), "utf8"));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(insideRepo(path), "utf8"))).sort(), schema.required.sort());
});

test("gate failed: REJECTED with the failing condition", async () => {
  const dir = workDir();
  const gate = { status: "ERROR", failedConditions: ["new_coverage: 10 (fails if < 80)"] };
  const p = await shipper(checked, target, noLog, fake(dir, { status: "REJECTED", pr: PR, gate }).run, dir);
  assert.equal(p.state, "REJECTED");
  assert.equal(last(p), `sonar gate failed: new_coverage: 10 (fails if < 80); PR closed: ${PR.url}`);
});

test("refused before a PR: REJECTED with the real reason", async () => {
  const cases: [object, number, RegExp][] = [
    [{ status: "rejected: touched source", reason: "changed m.py" }, 1, /^touched source \(changed m.py\)/],
    [{ status: "tested", pytest: { result: "failed", summary: "1 failed" } }, 0, /^its pytest test failed: 1 failed/],
  ];
  for (const [record, code, note] of cases) {
    const dir = workDir();
    const p = await shipper(checked, target, noLog, fake(dir, record, code).run, dir);
    assert.equal(p.state, "REJECTED");
    assert.match(last(p), note);
  }
});

test("no final outcome: the property is unchanged, the reason is logged, and only a failure that published nothing is retried", async () => {
  const cases: [object | undefined, number | Error, RegExp, number][] = [
    [{ status: "INCONCLUSIVE", reason: "no gate result", pr: PR }, 1, /INCONCLUSIVE, no gate result.*pull\/7/, 1],
    [{ status: "failed", reason: "Tirion: exit 1" }, 1, /failed, Tirion: exit 1.*tried again on the next run/, 2],
    [{ status: "tested", pytest: { result: "error", summary: "" } }, 1, /pytest error.*tried again on the next run/, 2],
    [undefined, 1, /without a result \(exit code 1\)/, 2], // nothing was saved, so the next run tries again
    [undefined, new WorkerTimeoutError("t"), /timed out after 75 minutes/, 2],
  ];
  for (const [record, code, message, calls] of cases) {
    const dir = workDir();
    const f = fake(dir, record, code);
    const logged: string[] = [];
    for (let i = 0; i < 2; i++) assert.equal(await shipper(checked, target, (m) => logged.push(m), f.run, dir), checked);
    assert.match(logged[0], message);
    assert.equal(logged.length, 2);
    assert.equal(f.calls.length, calls);
  }
});

const PYTEST_ERROR = { status: "tested", pytest: { result: "error", summary: "1 error" } };
for (const [name, record] of Object.entries({ failure: { status: "failed", reason: "Tirion: exit 1" }, "pytest error": PYTEST_ERROR })) test(`a saved ${name} without a PR is deleted and retried once in the same call`, async () => {
  const dir = workDir();
  const path = insideRepo(`${dir}/ship/pkg-m-f-stays-flat.json`);
  const failed = fake(dir, record, 1);
  await shipper(checked, target, () => {}, failed.run, dir);
  assert.equal(failed.calls.length, 1); // a new failure is not retried in its own call

  // Without a token nothing can be shipped, so the old record is kept.
  delete process.env.SONAR_TOKEN;
  await shipper(checked, target, () => {}, failed.run, dir);
  process.env.SONAR_TOKEN = "fake";
  assert.equal(failed.calls.length, 1);
  assert.ok(existsSync(path));

  const f = fake(dir, { status: "SHIPPED", pr: PR });
  const run: Spawn = (...args) => {
    assert.ok(!existsSync(path), "the old record is gone before ship.ts runs");
    return f.run(...args);
  };
  assert.equal((await shipper(checked, target, noLog, run, dir)).state, "SHIPPED");
  assert.equal(f.calls.length, 1);
});

test("a saved failure or pytest error with a PR or an issue is not retried", async () => {
  const failed = { status: "failed", reason: "boom" };
  for (const record of [failed, PYTEST_ERROR].flatMap((r) => [{ ...r, pr: PR }, { ...r, issue: ISSUE }])) {
    const dir = workDir();
    const f = fake(dir, record, 1);
    const logged: string[] = [];
    for (let i = 0; i < 2; i++) assert.equal(await shipper(checked, target, (m) => logged.push(m), f.run, dir), checked);
    assert.equal(f.calls.length, 1);
    assert.match(logged[1], /not retried automatically/);
  }
});

test("a saved test that ran and failed is not retried", async () => {
  const dir = workDir();
  const f = fake(dir, { status: "tested", pytest: { result: "failed", summary: "1 failed" } });
  for (let i = 0; i < 2; i++) assert.equal((await shipper(checked, target, noLog, f.run, dir)).state, "REJECTED");
  assert.equal(f.calls.length, 1);
});

test("a plan limit in the ship record is thrown on, and the next call starts over", async () => {
  const dir = workDir();
  const limited = fake(dir, { status: "failed", reason: "Tirion: exit 1, error, usage limit reached, try again later" }, 1);
  await assert.rejects(shipper(checked, target, noLog, limited.run, dir), PlanLimitError);
  const f = fake(dir, { status: "SHIPPED", pr: PR });
  assert.equal((await shipper(checked, target, noLog, f.run, dir)).state, "SHIPPED");
  assert.equal(f.calls.length, 1);
});

test("REAL_BUG: verdict is saved, survives a restart, and the issue is filed once", async () => {
  const dir = workDir();
  const bug = await triage(broken, "", "/checkout", noLog, async () => VERDICT, dir);
  assert.equal(bug.verdict_path, `${dir}/verdicts/${base.id}_r${broken.round}.json`);
  assert.deepEqual(JSON.parse(readFileSync(insideRepo(bug.verdict_path!), "utf8")), VERDICT);

  const file = join(tmp, "state.json");
  await (await openState(file, "t")).save(bug);
  const resumed = (await openState(file, "t")).props.get(base.id)!;
  assert.equal(resumed.verdict_path, bug.verdict_path);

  delete process.env.SONAR_TOKEN; // filing an issue does not need it
  const f = fake(dir, { status: "REAL_BUG", issue: ISSUE });
  const filed = await shipper(resumed, target, noLog, f.run, dir);
  process.env.SONAR_TOKEN = "fake";
  assert.equal(f.calls[0][3], bug.verdict_path);
  assert.equal(filed.state, "BROKEN");
  assert.equal(filed.issue_url, ISSUE.url);
  assert.equal(last(filed), `REAL_BUG: f returns 2 for 0.; issue filed: ${ISSUE.url}`);
  assert.ok(triaged(filed));

  assert.equal(await shipper(filed, target, noLog, f.run, dir), filed);
  assert.equal(f.calls.length, 1);
});

test("rerun: an existing record is used without calling ship.ts; SHIPPED is left alone", async () => {
  const dir = workDir();
  const f = fake(dir, { status: "SHIPPED", pr: PR });
  const first = await shipper(checked, target, noLog, f.run, dir);
  const again = await shipper(checked, target, noLog, f.run, dir); // crashed before the state was saved
  assert.equal(again.state, "SHIPPED");
  assert.equal(await shipper(first, target, noLog, f.run, dir), first);
  assert.equal(f.calls.length, 1);
});

test("no SONAR_TOKEN: ship.ts is not called", async () => {
  const dir = workDir();
  const f = fake(dir, undefined);
  const logged: string[] = [];
  delete process.env.SONAR_TOKEN;
  assert.equal(await shipper(checked, target, (m) => logged.push(m), f.run, dir), checked);
  process.env.SONAR_TOKEN = "fake";
  assert.equal(f.calls.length, 0);
  assert.match(logged[0], /SONAR_TOKEN is not set/);
});

test("UNSURE stays BROKEN without a verdict file, so nothing is filed", async () => {
  const p = await triage(broken, "", "/checkout", noLog, async () => ({ verdict: "UNSURE", reason: "can't tell" }), workDir());
  assert.equal(p.state, "BROKEN");
  assert.equal(p.verdict_path, undefined);
  assert.ok(triaged(p));
});
