// npx --prefix orchestrator tsx --test integrations/report/report.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stamp } from "../../orchestrator/src/log/log.js";
import { badNight } from "./fixtures/bad-night.js";
import { at, event, issueUrl, prUrl, runEnd, runStart, TARGET } from "./fixtures/build.js";
import { busyNight } from "./fixtures/busy-night.js";
import { quietNight } from "./fixtures/quiet-night.js";
import { rerunNight } from "./fixtures/rerun-night.js";
import { writeNight } from "./fixtures/write-night.js";
import { buildReport, latestEvents, type ReportInput, writeReport } from "./report.js";

process.env.TZ = "Asia/Kolkata"; // the same as in fixtures/render.ts

const SECTIONS = [
  "At a glance", "Bugs found", "What we can now vouch for", "Coverage holes", "What we couldn't verify, and why", "Night shift log",
];
// These rows are not outcomes; every other row of the table is, and each rule has exactly one.
const NOT_OUTCOMES = ["Functions checked", "Rules written", "Inputs tried"];

/** The headline, without the bold marks if all of it is bold. */
const headline = (md: string) => /^\*\*.+$/m.exec(md)?.[0].replace(/^\*\*(.+)\*\*$/, "$1");
const time = (minute: number) => stamp(new Date(at(minute))).slice(0, 16);

function section(md: string, title: string): string {
  const start = md.indexOf(`## ${title}\n`);
  assert.ok(start >= 0, `no section ${title}`);
  const end = md.indexOf("\n## ", start);
  return md.slice(start, end < 0 ? undefined : end);
}

function glance(md: string): Map<string, string> {
  const rows = section(md, "At a glance").split("\n").filter((line) => line.startsWith("| ")).slice(2);
  return new Map(rows.map((line) => line.split(" | ")).map(([label, value]) => [label.slice(2), value]));
}

const lastLine = (md: string) => md.trimEnd().split("\n").at(-1);

function checkNight(input: ReportInput, expected: Record<string, string>): string {
  const before = JSON.stringify(input);
  const md = buildReport(input);
  assert.equal(buildReport(input), md);
  assert.equal(JSON.stringify(input), before, "the input was changed");

  assert.ok(md.startsWith(`# Night Prover · Morning report · ${time(0).slice(0, 10)}\n`));
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map((match) => match[1]), SECTIONS);

  const rows = glance(md);
  assert.deepEqual(Object.fromEntries(rows), expected);
  const outcomes = [...rows].filter(([label]) => !NOT_OUTCOMES.includes(label));
  assert.equal(outcomes.reduce((sum, [, value]) => sum + Number(value), 0), input.props.length);
  assert.equal(rows.get("Rules written"), String(input.props.length));

  // Every rule is explained once: as a bug, as vouched for, or as not verified.
  const body = (title: string, pattern: RegExp) => section(md, title).match(pattern)?.length ?? 0;
  const bugs = body("Bugs found", /^### /gm);
  const vouched = Math.max(0, body("What we can now vouch for", /^\| /gm) - 2);
  const open = body("What we couldn't verify, and why", /^- /gm);
  assert.equal(bugs + vouched + open, input.props.length);
  assert.equal(String(bugs), rows.get("Real bugs"));
  return md;
}

test("busy night: the bug leads, every outcome is counted once, and the resume is logged", () => {
  const md = checkNight(busyNight, {
    "Functions checked": "9",
    "Rules written": "15",
    "Shipped as tests": "5",
    "Real bugs": "2",
    "Couldn't verify": "7",
    "Still in progress": "1",
    "Inputs tried": "21,173", // all rounds, also those before a rewrite
  });
  assert.equal(
    headline(md),
    `**2 real bugs tonight:** \`apply_discount\` lets a discounted price be below zero ([#8](${issueUrl(8)})), and \`reserve\` hands out more than is in stock ([#9](${issueUrl(9)})).`,
  );
  assert.match(md, /\*\*Duration:\*\* 5h 10m\n- \*\*Status:\*\* finished\n/);

  const bugs = section(md, "Bugs found");
  assert.ok(bugs.includes("price = 1\npercent = 101"));
  assert.match(bugs, /Why it matters:\*\* apply_discount promises a price of zero or more, but a discount above 100% gives a negative price\.\n/);
  assert.ok(bugs.includes(`[issue #9](${issueUrl(9)})`));

  const vouched = section(md, "What we can now vouch for");
  assert.equal(vouched.match(/proven/g)?.length, 1);
  assert.ok(vouched.includes(`no counterexample in 4,000 inputs | [PR #23](${prUrl(23)}), gate passed`));
  assert.ok(vouched.includes("PR not opened: Tirion failed; it is tried again on the next run"));

  assert.match(section(md, "Coverage holes"), /`slugify` \(shop\/text\.py\): never tried "non latin letters"\n\nThe rules passed, but never on these kinds of input, so treat those cases as untested\.\n$/);
  assert.ok(!md.includes("Tomorrow night"));

  const open = section(md, "What we couldn't verify, and why");
  assert.deepEqual([...open.matchAll(/^\*\*(.+)\*\*$/gm)].map((match) => match[1]), [
    "Inconclusive (2)", "Vacuous (1)", "Flaky (1)", "Rejected by Sonar gate (1)", "Triage unsure (1)", "Rewrite limit (1)",
  ]);
  for (const reason of [
    "ran out of time after 300 seconds; no counterexample in 812 inputs", "no gate result yet",
    "couldn't run: the target needs the 'emoji' package", "none of the 6 bugs we planted", "failed 2 of 5 reruns",
    `test coverage on new code was 61% (Sonar needs 80%) ([PR #26](${prUrl(26)}), closed)`,
    "tiny rounding differences", "still broken after 2 rewrites", "the rule itself was wrong: 2 ",
  ]) {
    assert.ok(open.includes(reason), reason);
  }
  for (const raw of ["exit 1", "new_coverage", "ImportError", "mutants"]) assert.ok(!md.includes(raw), raw);
  assert.equal(lastLine(md), "☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 2 bugs found. Good morning.");

  const log = section(md, "Night shift log");
  assert.ok(log.includes(`**Crashes recovered:** 1\n  - killed, last sign of life ${time(110)}; resumed ${time(112.1)} in the Prover step, at rule 10 of 15\n`));
  assert.ok(log.includes("**Hours unattended:** 5h 8m ("));
  assert.ok(log.includes("**AI calls:** 9 by the Shipper; Spec Writer and Triage not recorded"));
  assert.ok(log.includes("$1.90 for the Shipper (covered by the plan, billed $0); cost not recorded for 1 of 8 rules"));
  assert.ok(log.includes("**Deeper rounds:** 0\n"));
  assert.ok(log.includes("**Plan-limit pauses:** 0"));
});

test("quiet night: nothing broke, and empty sections say so", () => {
  const md = checkNight(quietNight, {
    "Functions checked": "3",
    "Rules written": "4",
    "Shipped as tests": "4",
    "Real bugs": "0",
    "Couldn't verify": "0",
    "Inputs tried": "8,000",
  });
  assert.equal(lastLine(md), "☕ While you slept: 8,000 inputs tried, 4 rules turned into tests. Good morning.");
  assert.equal(headline(md), "All quiet: nothing broke tonight.");
  assert.ok(section(md, "Bugs found").includes("None."));
  assert.ok(section(md, "Coverage holes").includes("None: every kind of input"));
  assert.ok(!md.includes("Tomorrow night"));
  assert.ok(section(md, "What we couldn't verify, and why").includes("Nothing: every rule we wrote got a clear answer."));
  assert.ok(md.includes("**Crashes recovered:** 0"));
});

test("bad night: the headline does not call an unfinished run quiet", () => {
  const md = checkNight(badNight, {
    "Functions checked": "1",
    "Rules written": "6",
    "Shipped as tests": "0",
    "Real bugs": "0",
    "Couldn't verify": "0",
    "Still in progress": "6",
    "Inputs tried": "4,000",
  });
  assert.equal(lastLine(md), "☕ While you slept: 4,000 inputs tried. Good morning.");
  assert.equal(headline(md), "Nothing broke, but the work is not finished: 6 of 6 rules still need checking.");
  assert.ok(md.includes("**Status:** stopped early (stopped by hand with Ctrl+C)"));
  assert.ok(section(md, "What we can now vouch for").includes("Nothing yet."));
  assert.ok(section(md, "Coverage holes").includes("None found, but input coverage is not recorded for 4 of 6 rules."));
  const log = section(md, "Night shift log");
  assert.ok(log.includes(`crashed ${time(8)}; resumed ${time(90.1)} after the SpecWriter step`));
  assert.ok(log.includes(`**Plan-limit pauses:** 1\n  - hit ${time(8)}, back to work ${time(90)} (1h 22m)`));
  assert.ok(log.includes("**AI calls:** not recorded"));
  assert.ok(log.includes("**Hours unattended:** 43m "));

  const crashed = buildReport({ ...badNight, events: badNight.events.filter((event) => event.at <= at(8)) });
  assert.match(crashed, /\*\*Status:\*\* crashed \(Claude's plan usage limit was reached\)/);
  assert.match(crashed, /Plan-limit pauses:\*\* 1\n {2}- hit .+, not resumed/);
});

test("with bins-first on, the coverage holes are what the Prover aims at next", () => {
  const holes = section(buildReport({ ...busyNight, binsFirst: true }), "Coverage holes");
  assert.match(holes, /\n\nTomorrow night the Prover aims at these first\.\n$/);
  assert.ok(!holes.includes("untested"));
});

test("coverage holes of a rule that did not pass do not say it passed", () => {
  const props = busyNight.props.map((p) => (p.state === "BROKEN" ? { ...p, bins_hit: { empty: 0 } } : p));
  const holes = section(buildReport({ ...busyNight, props }), "Coverage holes");
  assert.ok(!holes.includes("The rules passed"));
  assert.ok(holes.includes("treat those cases as untested"));
});

test("raw errors are put in plain words, and unknown ones are not copied", () => {
  const [first] = busyNight.props;
  const reportOn = (state: string, note: string) =>
    buildReport({ ...busyNight, ships: [], props: [{ ...first, state, examples_run: 0, history: [{ state, at: at(5), note }] }] });
  const cases: [state: string, note: string, words: string][] = [
    ["INCONCLUSIVE", "the prover failed twice: ModuleNotFoundError: No module named 'yaml'", "couldn't run: the target needs the 'yaml' package"],
    ["INCONCLUSIVE", "the prover failed twice: RAW: boom", "couldn't run: the Prover hit an unexpected error"],
    ["INCONCLUSIVE", "Unsatisfiable: RAW; no counterexample in 0 inputs; covered 0 of 2 input categories", "could not generate any input that fits the rule"],
    ["REJECTED", `sonar gate failed: new_reliability_rating: 3 (fails if > 1); PR closed: ${prUrl(5)}`, "reliability rating on new code was C (Sonar needs A)"],
    ["REJECTED", `sonar gate failed: new_duplicated_lines_density: 4.27 (fails if > 3); PR closed: ${prUrl(5)}`, "duplicated lines in new code was 4.3% (Sonar allows at most 3%)"],
    ["REJECTED", `sonar gate failed: new_coverage: 79.96 (fails if < 80); PR closed: ${prUrl(5)}`, "was 79.96% (Sonar needs 80%)"],
    ["REJECTED", `sonar gate failed: RAW; PR closed: ${prUrl(5)}`, "Sonar's quality gate failed ([PR #5]"],
    ["REJECTED", "vacuous: killed 0 of 0 mutants of total", "no way to plant a bug"],
    ["REJECTED", "its pytest test failed: RAW; no PR was opened", "the pytest test written for it failed; no PR was opened"],
    ["REJECTED", "RAW", "unexpected reason, see run.log"],
  ];
  for (const [state, note, words] of cases) {
    const md = reportOn(state, note);
    assert.ok(section(md, "What we couldn't verify, and why").includes(words), note);
    assert.ok(!/RAW|Error:|fails if/.test(md), note);
  }
  const crash = { at: at(400), stage: "Pipeline", event: "crash", message: "", error: "RAW" };
  assert.match(buildReport({ ...quietNight, events: [...quietNight.events, crash].filter(({ event }) => event !== "run_end") }), /crashed \(unexpected error, see run\.log\)/);
});

test("bug headline: simple claims say what goes wrong, others are quoted", () => {
  const bug = busyNight.props.find((p) => p.history.at(-1)!.note.startsWith("REAL_BUG"))!;
  const worst = (claim: string) => headline(buildReport({ ...busyNight, props: [{ ...bug, claim }] }));
  const expected = (text: string) => `**1 real bug tonight:** \`apply_discount\` ${text} ([#8](${issueUrl(8)})).`;
  assert.equal(worst("VAT is never negative."), expected("lets VAT be negative"));
  assert.equal(worst("Prices are never below zero"), expected("lets prices be below zero"));
  for (const claim of [
    "Reserving never takes more than is in stock",
    "The price is never negative for any discount",
    "Once sold, an item is never in stock",
    "apply_discount is never negative",
  ]) {
    assert.equal(worst(claim), expected(`breaks the rule "${claim}"`));
  }
  const four = headline(buildReport({ ...busyNight, props: [bug, bug, bug, bug] }));
  const named = `\`apply_discount\` lets a discounted price be below zero ([#8](${issueUrl(8)}))`;
  assert.equal(four, `**4 real bugs tonight:** ${named}, ${named}, and 2 more.`);
});

test("the rendered fixtures are up to date (if not, run fixtures/render.ts)", () => {
  for (const [name, night] of Object.entries({ "bad-night": badNight, "busy-night": busyNight, "quiet-night": quietNight, "rerun-night": rerunNight })) {
    const saved = readFileSync(new URL(`./fixtures/${name}.md`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
    assert.equal(saved, buildReport(night), name);
  }
});

test("headline priority: bug, then coverage hole, then unsure, then quiet", () => {
  const without = (...outcomes: RegExp[]) => {
    const props = busyNight.props.filter((p) => !outcomes.some((outcome) => outcome.test(p.history.at(-1)!.note)));
    return headline(buildReport({ ...busyNight, props }));
  };
  assert.equal(without(/^REAL_BUG/), 'No real bug was found, but 1 kind of input was never tried, starting with "non latin letters" for `slugify` (shop/text.py).');
  assert.equal(without(/^REAL_BUG/, /pull\/25$/), "1 rule broke, but Triage could not tell whether the code or the rule is wrong.");
  assert.equal(without(/^REAL_BUG/, /pull\/25$/, /^UNSURE/), "All quiet: nothing broke tonight.");
});

test("no input at all: nothing is made up", () => {
  const md = buildReport({ target: TARGET, props: [], events: [], ships: [], verdicts: {} });
  assert.equal(headline(md), "No rules were checked tonight.");
  assert.equal(lastLine(md), "☕ Good morning.");
  for (const label of ["Run", "Duration", "Status", "Hours unattended", "Crashes recovered", "Deeper rounds", "AI calls", "Estimated AI cost", "Plan-limit pauses"]) {
    assert.ok(md.includes(`**${label}:** not recorded`), label);
  }
});

test("a count that was never saved is not guessed", () => {
  const [first, ...rest] = quietNight.props;
  const unknown = { ...first, examples_run: undefined, history: first.history.map((entry) => ({ ...entry, note: "" })) };
  assert.equal(glance(buildReport({ ...quietNight, props: [unknown, ...rest] })).get("Inputs tried"), "at least 6,000");
  assert.equal(glance(buildReport({ ...quietNight, props: [unknown] })).get("Inputs tried"), "not recorded");
});

test("runs on other targets and ship records from earlier nights are left out", () => {
  const other = { at: at(500), stage: "Pipeline", event: "run_start", message: "", target: "other" };
  const crash = { at: at(501), stage: "Pipeline", event: "crash", message: "", error: "boom" };
  const oldShip = { ...quietNight.ships[0], at: at(-600) };
  const md = buildReport({ ...quietNight, events: [...quietNight.events, other, crash], ships: [oldShip, ...quietNight.ships.slice(1)] });
  assert.match(md, /\*\*Status:\*\* finished/);
  assert.ok(md.includes("**AI calls:** 3 by the Shipper"));
});

test("without a verdict file or ship records, the property's own notes are used", () => {
  const md = buildReport({ ...busyNight, ships: [], verdicts: {} });
  assert.match(md, /Why it matters:\*\* reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock\.\n/);
  assert.ok(md.includes(`[PR #21](${prUrl(21)}), gate passed`));
  assert.ok(md.includes("Smallest failing input: not recorded")); // the second bug has no counterexample saved
});

test("night log: plan-limit pauses and deeper rounds are counted from the events", () => {
  const pause = (minute: number, minutes: number) => event(minute, "Triage", "plan_limit_pause", "", { minutes });
  const attack = (minute: number, note: string) => event(minute, "Prover", "state_change", "", { state: "ATTACKING", note });
  const events = [
    runStart(0, 0),
    attack(1, "Hypothesis is trying to break it with up to 2,000 inputs"),
    pause(10, 30), pause(40, 12),
    attack(60, "deeper round 2: up to 4,000 inputs, aimed at untested inputs"),
    attack(70, "deeper round 3: up to 8,000 inputs, aimed at untested inputs"),
    runEnd(80, 4),
  ];
  const log = section(buildReport({ ...quietNight, events }), "Night shift log");
  assert.ok(log.includes(`**Plan-limit pauses:** 2\n  - hit ${time(10)}, paused for 30m\n  - hit ${time(40)}, paused for 12m\n`));
  assert.ok(log.includes("**Deeper rounds:** 2\n"));
});

const DAY = 24 * 60; // minutes
const cleanRun = (minute: number) => [runStart(minute, 0), runEnd(minute + 5, 1)];
const crashedRun = (minute: number) => [runStart(minute, 0), event(minute + 5, "Pipeline", "crash", "", { error: "boom" })];

test("latest events: two crashes in one night are both included, the night before is not", () => {
  const before = cleanRun(-DAY);
  const crashes = [...crashedRun(0), ...crashedRun(10)];
  const resumed = cleanRun(20);
  assert.deepEqual(latestEvents([...before, ...crashes, ...resumed], TARGET.name), [...crashes, ...resumed]);
  assert.deepEqual(latestEvents([...before, ...crashes], TARGET.name), crashes); // not resumed yet
});

test("latest events: an old crash is left out once a clean run has followed it", () => {
  const old = [...crashedRun(-2 * DAY), ...cleanRun(-2 * DAY + 10)];
  assert.deepEqual(latestEvents(old, TARGET.name), old); // the same night: the clean run resumed the crashed one
  assert.deepEqual(latestEvents([...old, ...cleanRun(0)], TARGET.name), cleanRun(0));
  assert.deepEqual(latestEvents([...old, ...crashedRun(0)], TARGET.name), crashedRun(0));
});

test("latest events: a rerun soon after a clean run belongs to the same night", () => {
  const md = buildReport({ ...rerunNight, events: latestEvents([...cleanRun(-DAY), ...rerunNight.events], TARGET.name) });
  assert.deepEqual(latestEvents([...cleanRun(-DAY), ...rerunNight.events], TARGET.name), rerunNight.events);
  assert.match(md, /\*\*Duration:\*\* 5h 15m\n/);
  const log = section(md, "Night shift log");
  assert.ok(log.includes("**Hours unattended:** 5h 6m (time the pipeline was running, in 2 runs)"));
  assert.ok(log.includes("**Deeper rounds:** 2\n"));

  // Up to 3 hours apart is one night; more is the next one.
  assert.deepEqual(latestEvents([...cleanRun(0), ...cleanRun(5 + 180)], TARGET.name), [...cleanRun(0), ...cleanRun(5 + 180)]);
  assert.deepEqual(latestEvents([...cleanRun(0), ...cleanRun(5 + 181)], TARGET.name), cleanRun(5 + 181));
  assert.deepEqual(latestEvents([...cleanRun(0), ...crashedRun(5 + 181), ...cleanRun(5 + 200)], TARGET.name), [...crashedRun(5 + 181), ...cleanRun(5 + 200)]);
});

test("latest events: runs on other targets do not count", () => {
  const other = [{ ...runStart(10, 0), target: "other" }, runEnd(15, 1)];
  assert.deepEqual(latestEvents([...crashedRun(0), ...other, ...cleanRun(20)], TARGET.name), [...crashedRun(0), ...cleanRun(20)]);
  assert.deepEqual(latestEvents(other, TARGET.name), []);
});

test("writeReport: reads a run across midnight from the files and leaves the state as it was", async (t) => {
  const tmp = fileURLToPath(new URL("../../.np-work/tmp/", import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, "report-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await writeNight(root, busyNight);
  assert.deepEqual(readdirSync(join(root, "runs")).sort(), ["2026-12-19", "2026-12-20", TARGET.name]);
  appendFileSync(join(root, "runs", "2026-12-20", "events.jsonl"), '{"at":"2026-'); // cut short by a kill

  const stateDir = join(root, "runs", TARGET.name);
  const stateFiles = () => readdirSync(stateDir).sort().map((name) => [name, readFileSync(join(stateDir, name), "utf8")]);
  const before = stateFiles();
  const path = await writeReport(`targets/${TARGET.name}.yaml`, root);
  assert.equal(path, join(root, "reports", `2026-12-19-${TARGET.name}.md`));
  assert.equal(readFileSync(path, "utf8"), buildReport(busyNight));
  assert.deepEqual(stateFiles(), before);

  rmSync(stateDir, { recursive: true });
  await assert.rejects(writeReport(`targets/${TARGET.name}.yaml`, root), /no saved state for demo-shop: .*state\.json does not exist/);
  assert.ok(!existsSync(stateDir));
});

test("text from the target cannot break the tables or add links", () => {
  const [first, ...rest] = quietNight.props;
  const md = buildReport({ ...quietNight, props: [{ ...first, claim: "a | b\n<img src=x> [x](http://evil)" }, ...rest] });
  assert.ok(md.includes("| a \\| b \\<img src=x> [x]\\(http://evil) |"));
});
