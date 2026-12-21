import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addBins, deadlineFor, deepen, deeperRound, isDeeper, parseOptions, withPlanLimit, type Clock } from "./budget.js";
import { move, openState, type Property } from "./state/store.js";
import { PlanLimitError } from "./tirion.js";

const tmp = mkdtempSync(join(tmpdir(), "np-budget-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const MIN = 60_000;
const START = Date.UTC(2026, 11, 20, 17, 30);
const CAP = 16_000;

// Fake clock: time only passes when a fake stage or a pause takes it.
function fakeClock() {
  let time = START;
  const sleeps: number[] = []; // minutes
  const clock: Clock = {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms / MIN);
      time += ms;
    },
  };
  return { clock, sleeps, pass: (minutes: number) => (time += minutes * MIN), minute: () => (time - START) / MIN };
}

function fakeLog() {
  const events: { kind: string; message: string }[] = [];
  return { events, log: (kind: string, message: string) => void events.push({ kind, message }) };
}

const prop = (slug: string, state: string, examples_run: number): Property =>
  move({ id: `m.f#${slug}`, target: "m.py::f", claim: "c", strategy: "s", check: "k", bins: [], state: "", round: 1, rewrites: 0, history: [], examples_run }, state, "");

// Deepens props with a fake prover that takes `minutes` per round; outcome() says how a round ends (default HELD).
async function deepenAll(props: Property[], stopAt: number, minutes: number, outcome: () => Partial<Property> = () => ({})) {
  const t = fakeClock();
  const { events, log } = fakeLog();
  const store = new Map(props.map((p) => [p.id, p]));
  const rounds: { id: string; round: number; at: number }[] = [];
  await deepen({
    stopAt,
    clock: t.clock,
    cap: CAP,
    waiting: () => [...store.values()].filter((p) => ["HELD", "INCONCLUSIVE"].includes(p.state)),
    run: async (p) => {
      assert.equal(p.state, "ATTACKING");
      rounds.push({ id: p.id.split("#")[1], round: p.round, at: t.minute() });
      t.pass(minutes);
      store.set(p.id, { ...p, state: "HELD", examples_run: 1000 * 2 ** p.round, ...outcome() });
    },
    log,
  });
  return { rounds, events, end: t.minute() };
}

test("options: defaults, values, and bad input", () => {
  assert.deepEqual(parseOptions(["targets/x.yaml"]), { target: "targets/x.yaml", hours: 7, reserveMin: 45, retryVacuity: false });
  assert.deepEqual(parseOptions(["--hours", "1.5", "targets/x.yaml", "--reserve-min", "0"]), { target: "targets/x.yaml", hours: 1.5, reserveMin: 0, retryVacuity: false });
  assert.deepEqual(parseOptions(["--retry-vacuity", "targets/x.yaml"]), { target: "targets/x.yaml", hours: 7, reserveMin: 45, retryVacuity: true });
  for (const bad of [[], ["a", "b"], ["a", "--hours", "soon"], ["a", "--hours", ""], ["a", "--hours=-1"], ["a", "--reserve-min"], ["a", "--hour", "1"], ["a", "--retry-vacuity=yes"]]) {
    assert.throws(() => parseOptions(bad), Error, bad.join(" "));
  }
});

test("deadline respected: the clock is checked before each property, not only each pass", async () => {
  const props = [prop("a", "HELD", 2000), prop("b", "HELD", 2000), prop("c", "HELD", 2000)];
  const { rounds, events, end } = await deepenAll(props, START + 50 * MIN, 10);
  // The second pass stops after two of its three properties.
  assert.deepEqual(rounds.map((r) => `${r.id}${r.round}@${r.at}`), ["a2@0", "b2@10", "c2@20", "a3@30", "b3@40"]);
  assert.equal(end, 50);
  assert.deepEqual(events.map((e) => e.kind), ["deepening_over"]);
});

test("no deeper round when the time is already over", async () => {
  const { rounds, events } = await deepenAll([prop("a", "HELD", 2000)], START, 10);
  assert.deepEqual(rounds, []);
  assert.deepEqual(events.map((e) => e.kind), ["deepening_over"]);
});

test("reserve kept for vacuity and shipper: no round starts in it", async () => {
  const { deadline } = deadlineFor(undefined, START, 2);
  assert.equal(deadline, START + 120 * MIN);
  const { rounds, end } = await deepenAll([prop("a", "HELD", 2000)], deadline - 45 * MIN, 10);
  assert.equal(rounds.at(-1)!.at, 70); // the reserve starts at minute 75
  assert.equal(end, 80); // a round that has started is finished
});

test("deadline reused after a resume, and a finished run does not pass its own on", async () => {
  const file = join(tmp, "state.json");
  const state = await openState(file, "t");
  const first = deadlineFor(state.lastRun, START, 7);
  assert.deepEqual(first, { deadline: START + 420 * MIN, reused: false });

  await state.saveRun("running", first.deadline); // and then it is killed
  const resumed = await openState(file, "t");
  assert.deepEqual(deadlineFor(resumed.lastRun, START + 180 * MIN, 7), { deadline: first.deadline, reused: true });

  await new Promise((done) => setTimeout(done, 5)); // run records are ordered by their time
  await resumed.saveRun("finished", first.deadline);
  const next = deadlineFor((await openState(file, "t")).lastRun, START + 1440 * MIN, 7);
  assert.deepEqual(next, { deadline: START + (1440 + 420) * MIN, reused: false });

  // A run saved before there was a deadline.
  assert.equal(deadlineFor({ status: "running" }, START, 7).reused, false);
});

test("fewest inputs first; a property that could not try any input or broke is not deepened again", async () => {
  const props = [prop("many", "HELD", 4000), prop("few", "INCONCLUSIVE", 800), prop("none", "INCONCLUSIVE", 0), prop("shipped", "SHIPPED", 1)];
  const { rounds, events } = await deepenAll(props, START + 1000 * MIN, 10, () => ({ state: "BROKEN" }));
  assert.deepEqual(rounds.map((r) => r.id), ["few", "many"]);
  assert.deepEqual(events.map((e) => e.kind), ["nothing_to_deepen"]);
});

test("a deeper round: next round, its note, and recognised after a restart", () => {
  const p = deeperRound(prop("a", "HELD", 2000), CAP);
  assert.equal(p.round, 2);
  assert.equal(p.history.at(-1)!.note, "deeper round 2: up to 4,000 inputs, aimed at untested inputs");
  assert.ok(isDeeper(JSON.parse(JSON.stringify(p))));
  assert.ok(!isDeeper(move(p, "HELD", "no counterexample")));
  assert.ok(!isDeeper(move(p, "ATTACKING", "Hypothesis is trying to break it with up to 2,000 inputs")));
});

test("bins add up over deeper rounds, also when the round had none", () => {
  const before = { ...prop("a", "ATTACKING", 2000), bins_hit: { x: 3, y: 0 } };
  assert.deepEqual(addBins(before, { ...before, bins_hit: { x: 0, y: 2 } }).bins_hit, { x: 3, y: 2 });
  assert.deepEqual(addBins(before, { ...before, bins_hit: {} }).bins_hit, { x: 3, y: 0 });
});

// A step that hits the plan limit the first `times` times.
function limited(times: number) {
  const step = async () => {
    if (++step.calls <= times) throw new PlanLimitError("limit");
    return "done";
  };
  step.calls = 0;
  return step;
}

test("plan limit: pause for 30 minutes, then retry", async () => {
  const t = fakeClock();
  const { events, log } = fakeLog();
  const step = limited(2);
  assert.equal(await withPlanLimit(step, START + 420 * MIN, t.clock, log), "done");
  assert.equal(step.calls, 3);
  assert.deepEqual(t.sleeps, [30, 30]);
  const pause = { kind: "plan_limit_pause", message: "Claude plan limit reached; pausing AI steps for 30 minutes" };
  assert.deepEqual(events, [pause, pause]);
});

test("plan limit: the pause ends at the deadline, with one last try, and never crashes the run", async () => {
  const t = fakeClock();
  const { events, log } = fakeLog();
  const step = limited(Infinity);
  assert.equal(await withPlanLimit(step, START + 40 * MIN, t.clock, log), undefined);
  assert.deepEqual(t.sleeps, [30, 10]);
  assert.equal(step.calls, 3);
  assert.deepEqual(events.map((e) => e.kind), ["plan_limit_pause", "plan_limit_pause", "plan_limit_skip"]);
  assert.equal(await withPlanLimit(limited(1), START, t.clock, log), undefined); // after the deadline: no waiting
  assert.equal(t.sleeps.length, 2);
});

test("other errors are not retried", async () => {
  const t = fakeClock();
  const boom = async () => assert.fail("boom");
  await assert.rejects(withPlanLimit(boom, START + 40 * MIN, t.clock, () => {}), /boom/);
  assert.deepEqual(t.sleeps, []);
});
