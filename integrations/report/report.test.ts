// npx --prefix orchestrator tsx --test integrations/report/report.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stamp } from "../../orchestrator/src/log/log.js";
import { badNight } from "./fixtures/bad-night.js";
import { parseTargetYaml } from "../sonar/scout.js";
import { at, event, issueUrl, prUrl, runEnd, runStart, TARGET } from "./fixtures/build.js";
import { busyNight } from "./fixtures/busy-night.js";
import { quietNight } from "./fixtures/quiet-night.js";
import { rerunNight } from "./fixtures/rerun-night.js";
import { writeNight } from "./fixtures/write-night.js";
import { buildReport, ghPath, latestEvents, readReviews, type ReportInput, reviewFromIssue, writeReport } from "./report.js";

process.env.TZ = "Asia/Kolkata"; // the same as in fixtures/render.ts

const SECTIONS = [
  "At a glance", "Bugs found", "What we can now vouch for", "Coverage holes", "What we couldn't verify, and why", "Night shift log",
];
// These rows are not outcomes; every other row of the table is, and each rule has exactly one.
const NOT_OUTCOMES = ["Functions checked", "Rules written", "Planted bugs caught", "Inputs tried"];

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
/** The Details cell of a row of "At a glance". */
const details = (md: string, label: string) =>
  section(md, "At a glance").split("\n").find((line) => line.startsWith(`| ${label} | `))?.split(" | ")[2].replace(/ \|$/, "").replace(/^\|$/, "");

function checkNight(input: ReportInput, expected: Record<string, string>): string {
  const before = JSON.stringify(input);
  const md = buildReport(input);
  assert.equal(buildReport(input), md);
  assert.equal(JSON.stringify(input), before, "the input was changed");

  assert.ok(md.startsWith(`# Night Prover · Morning report · ${time(0).slice(0, 10)}\n`));
  const sections = input.knownBugs?.length ? [...SECTIONS.slice(0, 2), "Known bugs (benchmark)", ...SECTIONS.slice(2)] : SECTIONS;
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map((match) => match[1]), sections);

  const rows = glance(md);
  assert.deepEqual(Object.fromEntries(rows), expected);
  const outcomes = [...rows].filter(([label]) => !NOT_OUTCOMES.includes(label));
  assert.equal(outcomes.reduce((sum, [, value]) => sum + Number(value), 0), input.props.length);
  assert.equal(rows.get("Rules written"), String(input.props.length));

  // Every rule is explained once: as a bug (also when a review dismissed it), as vouched for, or as not verified.
  const body = (title: string, pattern: RegExp) => section(md, title).match(pattern)?.length ?? 0;
  const bugs = body("Bugs found", /^\*\*Rule it breaks:\*\* /gm) + body("Bugs found", /^- /gm);
  const vouched = Math.max(0, body("What we can now vouch for", /^\| /gm) - 2);
  const open = body("What we couldn't verify, and why", /^- /gm);
  assert.equal(bugs + vouched + open, input.props.length);
  assert.equal(String(bugs), rows.get("Bugs flagged"));
  return md;
}

const BUSY_ROWS = {
  "Functions checked": "9",
  "Rules written": "15",
  "Shipped as tests": "5",
  "Planted bugs caught": "85 of 90",
  "Bugs flagged": "2",
  "Couldn't verify": "7",
  "Still in progress": "1",
  "Inputs tried": "21,173", // all rounds, also those before a rewrite
};

test("busy night: the bug leads, every outcome is counted once, and the resume is logged", () => {
  const md = checkNight(busyNight, BUSY_ROWS);
  assert.equal(headline(md), "**1 confirmed bug tonight:** `apply_discount`, plus 1 more awaiting review.");
  assert.match(md, /\*\*Duration:\*\* 5h 10m\n- \*\*Status:\*\* finished\n\n> \*\*In one minute\*\*\n/);
  assert.ok(md.includes([
    "> **In one minute**", ">", "> - 15 rules written", "> - 5 tests merged (gate passed)", "> - 85 of 90 planted bugs caught (94%)",
    "> - 1 of 2 flagged bugs confirmed", "> - 1 of 2 known bugs found", "> - 21,173 inputs tried", "> - 5h 8m unattended",
  ].join("\n")));
  assert.equal(details(md, "Shipped as tests"), "PR #21–#25");
  assert.equal(details(md, "Planted bugs caught"), "94%, over 5 shipped rules");
  assert.equal(details(md, "Bugs flagged"), "1 confirmed · 0 not a bug · 1 awaiting review");
  assert.equal(details(md, "Functions checked"), "of 11 found");

  const bugs = section(md, "Bugs found");
  assert.ok(bugs.includes("price = 1\npercent = 101"));
  assert.match(bugs, /Why it matters:\*\* apply_discount promises a price of zero or more, but a discount above 100% gives a negative price\. The last line subtracts without a lower limit\.\n/);
  assert.ok(bugs.includes(`**Report:** [issue #8](${issueUrl(8)}) · confirmed`));
  assert.ok(bugs.includes(`**Report:** [issue #9](${issueUrl(9)}) · awaiting review`));
  assert.deepEqual([...bugs.matchAll(/^### (.+)$/gm)].map((match) => match[1]), ["`apply_discount` (shop/pricing.py)", "`reserve` (shop/stock.py)"]);

  const known = section(md, "Known bugs (benchmark)");
  assert.ok(known.includes("Found 1 of 2 known bugs without being shown them."));
  assert.ok(known.includes(`| a discount above 100% gives a negative price | \`apply_discount\` (shop/pricing.py) | found: [issue #8](${issueUrl(8)}) |`));
  assert.ok(known.includes("| a retry sends the mail twice | `shop/mail.py` | missed |"));

  const vouched = section(md, "What we can now vouch for");
  assert.equal(vouched.match(/proven/g)?.length, 1);
  assert.ok(vouched.includes("| proven (CrossHair, every path checked) · caught 17 of 18 planted bugs |"));
  assert.ok(vouched.includes(`no counterexample in 4,000 inputs · caught 17 of 18 planted bugs | [PR #23](${prUrl(23)}), gate passed`));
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
  assert.equal(lastLine(md), "☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 2 bugs flagged. Good morning.");

  const log = section(md, "Night shift log");
  assert.ok(log.includes(`**Crashes recovered:** 1\n  - killed, last sign of life ${time(110)}; resumed ${time(112.1)} in the Prover step, at rule 10 of 15\n`));
  assert.ok(log.includes("**Hours unattended:** 5h 8m ("));
  assert.ok(log.includes("**AI calls:** 9 by the Spec Writer, 6 by Triage, 9 by the Shipper\n"));
  assert.ok(log.includes(
    "**Estimated AI cost:** $1.35 for the Spec Writer, $0.60 for Triage, $1.90 for the Shipper, $3.85 in all (covered by the plan, billed $0); cost not recorded for 1 of 8 rules\n",
  ));
  assert.ok(log.includes("**Deeper rounds:** 0\n"));
  assert.ok(log.includes("**Plan-limit pauses:** 0"));
});

test("quiet night: nothing broke, and empty sections say so", () => {
  const md = checkNight(quietNight, {
    "Functions checked": "3",
    "Rules written": "4",
    "Shipped as tests": "4",
    "Planted bugs caught": "16 of 16",
    "Bugs flagged": "0",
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
    "Planted bugs caught": "none",
    "Bugs flagged": "0",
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

const discountBug = busyNight.props.find((p) => p.issue_url === issueUrl(8))!;
/** The apply_discount bug again, on another function and with its own issue. */
const bugOn = (target: string, issue: number) => ({ ...discountBug, id: `${discountBug.id}-${issue}`, target, issue_url: issueUrl(issue) });
const confirmed = { status: "confirmed" } as const;

test("bug headline: only confirmed bugs count, by function, most first, then those awaiting review", () => {
  const props = [
    bugOn("m.py::intcomma", 1), bugOn("m.py::intcomma", 2), bugOn("m.py::metric", 3), bugOn("m.py::intcomma", 4),
    bugOn("m.py::metric", 5), bugOn("m.py::a", 6), bugOn("m.py::b", 7), bugOn("m.py::c", 8), bugOn("m.py::d", 9),
  ];
  const reviews = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, confirmed]));
  assert.equal(
    headline(buildReport({ ...busyNight, props, reviews })),
    "**8 confirmed bugs tonight:** `intcomma` ×3, `metric` ×2, `a`, `b`, 1 other function, plus 1 more awaiting review.",
  );
  assert.equal(headline(buildReport({ ...busyNight, reviews: {} })), "**No confirmed bug yet, 2 awaiting review:** `apply_discount`, `reserve`.");

  const bugs = busyNight.props.filter((p) => p.issue_url);
  const dismissed = { status: "not a bug", reason: "intended" } as const;
  assert.equal(headline(buildReport({ ...busyNight, props: bugs, reviews: { 8: dismissed, 9: dismissed } })), "2 flagged bugs turned out not to be bugs after review; no confirmed bug tonight.");
});

test("a bug a review dismissed is listed apart with the reason, and no longer finds a known bug", () => {
  const reason = 'Discounts above 100% are refunds (see "Refunds" in the docs).';
  const input = { ...busyNight, reviews: { 8: { status: "not a bug", reason } } } satisfies ReportInput;
  const md = checkNight(input, BUSY_ROWS);
  const bugs = section(md, "Bugs found");
  assert.ok(bugs.endsWith(`**Dismissed after review (1)**\n\n- \`apply_discount\` (shop/pricing.py), "A discounted price is never below zero": ${reason}\n`));
  assert.ok(!bugs.includes("### `apply_discount`"));
  assert.equal(details(md, "Bugs flagged"), "0 confirmed · 1 not a bug · 1 awaiting review");
  assert.equal(headline(md), "**No confirmed bug yet, 1 awaiting review:** `reserve`.");
  assert.ok(section(md, "Known bugs (benchmark)").includes("Found 0 of 2 known bugs without being shown them."));
  assert.ok(md.includes("> - 0 of 2 flagged bugs confirmed\n> - 0 of 2 known bugs found\n"));
});

test("known bugs: a function, a method of a class, or any function of a file", () => {
  const props = [bugOn("shop/broker.py::Broker.submit", 1), bugOn("shop/stock.py::reserve", 2)];
  const knownBugs = [
    { function: "shop/broker.py::Broker", description: "by class" },
    { function: "shop/stock.py", description: "by file" },
    { function: "shop/stock.py::reserve", description: "by function" },
    { function: "shop/stock.py::res", description: "not a prefix" },
  ];
  const known = section(buildReport({ ...busyNight, props, knownBugs, reviews: {} }), "Known bugs (benchmark)");
  assert.ok(known.startsWith("## Known bugs (benchmark)\n\nFound 3 of 4 known bugs without being shown them.\n"));
  assert.deepEqual([...known.matchAll(/^\| (by|not)[^|]*\|[^|]*\| (found|missed)/gm)].map((match) => match[2]), ["found", "found", "found", "missed"]);
});

test("known_bugs in the target yaml: read and checked, including the quant-assistant fork's list", () => {
  const fork = readFileSync(new URL("../../targets/quant-assistant.yaml", import.meta.url), "utf8");
  assert.deepEqual(parseTargetYaml(fork).knownBugs, [
    { function: "strategy/risk.py::apply_stop_loss", description: "stop-loss re-arms the next day" },
    { function: "paper_trading/simulator.py::run_paper_trading", description: "paper trader uses tomorrow's price (lookahead)" },
    { function: "rag/ingest.py::chunk_text", description: "loops forever when overlap >= size" },
  ]);
  const base = "repo: https://github.com/o/r\nsonar_organization: o\nsonar_project_key: k\n";
  assert.equal(parseTargetYaml(base).knownBugs, undefined);
  assert.deepEqual(parseTargetYaml(`${base}known_bugs:\n  - { description: 'a, b', function: a/b.py }\n`).knownBugs, [{ function: "a/b.py", description: "a, b" }]);
  const bad: [item: string, error: RegExp][] = [["{ function: a.txt, description: x }", /function like/], ["{ function: a.py::f }", /description/], ["a.py::f", /must look like/]];
  for (const [item, error] of bad) {
    assert.throws(() => parseTargetYaml(`${base}known_bugs:\n  - ${item}\n`), error, item);
  }
});

test("reviews: the label confirmed, closed as not planned with the last comment as the reason, else awaiting", () => {
  assert.deepEqual(reviewFromIssue({ state: "CLOSED", stateReason: "COMPLETED", labels: [{ name: "Confirmed" }] }), confirmed);
  const comments = [{ body: "Looking." }, { body: "Intended: it rounds (by design).\n\nSee \"Rounding\"." }];
  assert.deepEqual(reviewFromIssue({ state: "CLOSED", stateReason: "NOT_PLANNED", labels: [], comments }), {
    status: "not a bug", reason: 'Intended: it rounds (by design). See "Rounding".',
  });
  assert.deepEqual(reviewFromIssue({ state: "CLOSED", stateReason: "NOT_PLANNED", comments: [] }), { status: "not a bug", reason: "closed as not planned, without a comment" });
  for (const issue of [{ state: "OPEN", labels: [{ name: "bug" }] }, { state: "CLOSED", stateReason: "COMPLETED" }, {}]) {
    assert.equal(reviewFromIssue(issue), undefined, JSON.stringify(issue));
  }

  const asked: string[][] = [];
  const gh = (args: string[]) => {
    asked.push(args);
    return JSON.stringify(args[2] === "8" ? { state: "OPEN", labels: [{ name: "confirmed" }] } : { state: "OPEN" });
  };
  assert.deepEqual(readReviews("https://github.com/o/fork.git", [8, 9], gh), { 8: confirmed, 9: undefined });
  assert.deepEqual(asked[0], ["issue", "view", "8", "--repo", "o/fork", "--json", "state,stateReason,labels,comments"]);
  const failing = (args: string[]) => (args[2] === "9" ? "not json" : JSON.stringify({ labels: [{ name: "confirmed" }] }));
  assert.deepEqual(readReviews("https://github.com/o/fork", [8, 9], failing), {}); // gh failed: all awaiting review
});

test("gh path: GH_BIN if absolute, else the first gh in an absolute PATH folder, never a relative one", () => {
  const file = process.platform === "win32" ? "gh.exe" : "gh";
  const root = process.platform === "win32" ? "C:\\tools" : "/tools";
  const there = new Set([join(".", file), join(root, "b", file), join(root, "c", file)]);
  const exists = (path: string) => there.has(path);
  const PATH = [".", "bin", join(root, "a"), join(root, "b"), join(root, "c")].join(delimiter);
  assert.equal(ghPath({ PATH }, exists), join(root, "b", file));
  assert.equal(ghPath({ GH_BIN: join(root, "gh"), PATH }, exists), join(root, "gh"));
  assert.throws(() => ghPath({ GH_BIN: "gh", PATH }, exists), /GH_BIN must be the absolute path/);
  assert.throws(() => ghPath({ PATH: [".", "bin"].join(delimiter) }, exists), /gh was not found/);
});

test("why it matters: whole sentences up to 300 characters, never stopping inside a quote or parenthesis", () => {
  const why = (explanation: string) => {
    const verdicts = { ...busyNight.verdicts, [discountBug.id]: { ...busyNight.verdicts[discountBug.id], explanation } };
    return /\*\*Why it matters:\*\* (.*)\n/.exec(buildReport({ ...busyNight, verdicts }))?.[1];
  };
  const first = 'It promises "a price. Never below zero" for any input (see the docstring. Line 3).';
  assert.equal(why(`${first} ${"A".repeat(250)}.`), first);
  assert.equal(why(`${first} Short second one.`), `${first} Short second one.`);
  assert.equal(why(`The user's total isn't kept. ${"B".repeat(290)}.`), "The user's total isn't kept.");
  assert.equal(why(`It fails (${"word ".repeat(70)}end) and then more.`), "It fails...");
  assert.equal(why(`It fails "${"x".repeat(320)}" here.`), "It fails...");
  assert.equal(why(`It fails, ; : (${"word ".repeat(70)}end) and then more.`), "It fails..."); // trailing , ; : and spaces go
});

test("shipped PRs as a range: gaps and a single PR", () => {
  const ranged = (numbers: number[]) => {
    const ships = quietNight.ships.map((ship, index) => ({ ...ship, pr: { number: numbers[index], url: prUrl(numbers[index]) } }));
    return details(buildReport({ ...quietNight, ships }), "Shipped as tests");
  };
  assert.equal(ranged([31, 32, 33, 34]), "PR #31–#34");
  assert.equal(ranged([41, 31, 32, 40]), "PR #31–#41 (4 of them)");
  assert.equal(details(buildReport({ ...quietNight, props: quietNight.props.slice(0, 1) }), "Shipped as tests"), `[PR #31](${prUrl(31)})`);
});

test("functions checked: without a functions_found event, no count of those found is claimed", () => {
  const md = buildReport({ ...quietNight, events: quietNight.events.filter(({ event }) => event !== "functions_found") });
  assert.equal(details(md, "Functions checked"), "");
  assert.equal(glance(md).get("Functions checked"), "3");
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
  assert.match(md, /Why it matters:\*\* reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock\. The comparison uses <= where it needs <\.\n/);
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

test("night log: AI calls of the Spec Writer and Triage come from the ai_call events", () => {
  const events = [runStart(0, 0), event(1, "SpecWriter", "ai_call", "", { cost_usd: 0.5 }), event(2, "Triage", "ai_call", ""), runEnd(3, 0)];
  const log = section(buildReport({ ...quietNight, ships: [], events }), "Night shift log");
  assert.ok(log.includes("**AI calls:** 1 by the Spec Writer, 1 by Triage; Shipper not recorded\n"));
  assert.ok(log.includes("**Estimated AI cost:** $0.50 for the Spec Writer (covered by the plan, billed $0); cost not recorded for 1 Triage call\n"));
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
  const asked: string[] = [];
  const gh = (args: string[]) => {
    asked.push(`${args[2]} ${args[4]}`);
    return JSON.stringify({ state: "OPEN", labels: args[2] === "8" ? [{ name: "confirmed" }] : [], comments: [] }); // as busyNight.reviews
  };
  const path = await writeReport(`targets/${TARGET.name}.yaml`, root, gh);
  assert.equal(path, join(root, "reports", `2026-12-19-${TARGET.name}.md`));
  assert.deepEqual(asked.sort(), ["8 example/demo-shop", "9 example/demo-shop"]);
  assert.equal(readFileSync(path, "utf8"), buildReport(busyNight)); // known_bugs come from the target yaml
  assert.deepEqual(stateFiles(), before);

  await writeReport(`targets/${TARGET.name}.yaml`, root, () => {
    throw new Error("gh: not logged in");
  });
  assert.equal(readFileSync(path, "utf8"), buildReport({ ...busyNight, reviews: {} }));

  rmSync(stateDir, { recursive: true });
  await assert.rejects(writeReport(`targets/${TARGET.name}.yaml`, root), /no saved state for demo-shop: .*state\.json does not exist/);
  assert.ok(!existsSync(stateDir));
});

test("text from the target cannot break the tables or add links", () => {
  const [first, ...rest] = quietNight.props;
  const md = buildReport({ ...quietNight, props: [{ ...first, claim: "a | b\n<img src=x> [x](http://evil)" }, ...rest] });
  assert.ok(md.includes("| a \\| b \\<img src=x> [x]\\(http://evil) |"));
});
