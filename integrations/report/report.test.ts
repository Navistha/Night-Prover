// npx --prefix orchestrator tsx --test integrations/report/report.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stamp } from "../../orchestrator/src/log/log.js";
import { reporter } from "../../orchestrator/src/stages/reporter.js";
import { parseTargetYaml } from "../sonar/scout.js";
import { badNight } from "./fixtures/bad-night.js";
import { at, event, issueUrl, prUrl, runEnd, runStart, TARGET } from "./fixtures/build.js";
import { busyNight } from "./fixtures/busy-night.js";
import { quietNight } from "./fixtures/quiet-night.js";
import { rerunNight } from "./fixtures/rerun-night.js";
import { writeNight } from "./fixtures/write-night.js";
import { buildHtml, buildReport, eventsSince, ghPath, latestEvents, readReviews, type ReportInput, reviewFromIssue, writeReport } from "./report.js";

process.env.TZ = "Asia/Kolkata"; // the same as in fixtures/render.ts

const SECTIONS = [
  "What each agent did", "Bugs found", "What we can now vouch for", "Rules we threw away", "What we couldn't verify, and why", "Coverage holes", "Night shift log",
];
const FIXTURES = { "bad-night": badNight, "busy-night": busyNight, "quiet-night": quietNight, "rerun-night": rerunNight };

/** The headline at the top of "In one minute", without the bold marks if all of it is bold. */
const headline = (md: string) => /^> \*\*In one minute\*\*\n>\n> (.+)$/m.exec(md)?.[1].replace(/^\*\*(.+)\*\*$/, "$1");
const time = (minute: number) => stamp(new Date(at(minute))).slice(0, 16);
/** The numbers of "In one minute", one per line. */
const minute = (md: string) => [...md.matchAll(/^> - (.+)$/gm)].map((match) => match[1]);

function section(md: string, title: string): string {
  const start = md.indexOf(`## ${title}\n`);
  assert.ok(start >= 0, `no section ${title}`);
  const end = md.indexOf("\n## ", start);
  return md.slice(start, end < 0 ? undefined : end);
}

/** The Output cell of an agent's row. */
const agent = (md: string, name: string) =>
  section(md, "What each agent did").split("\n").find((line) => line.startsWith(`| ${name} | `))?.split(" | ")[2].replace(/ \|$/, "");
/** A row of the per-function vouch table, above the details block. */
const vouchRow = (md: string, fn: string) =>
  section(md, "What we can now vouch for").split("<details>")[0].split("\n").find((line) => line.startsWith(`| ${fn} | `));
const lastLine = (md: string) => md.trimEnd().split("\n").at(-1);
const matches = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const inDetails = (text: string) => text.split("<details>")[1] ?? "";

function checkNight(input: ReportInput): string {
  const before = JSON.stringify(input);
  const md = buildReport(input);
  assert.equal(buildReport(input), md);
  assert.equal(JSON.stringify(input), before, "the input was changed");

  assert.ok(md.startsWith(`# Night Prover · Morning report · ${time(0).slice(0, 10)}\n`));
  const sections = input.knownBugs?.length ? [SECTIONS[0], "Known bugs (benchmark)", ...SECTIONS.slice(1)] : SECTIONS;
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map((match) => match[1]), sections);
  assert.ok(md.indexOf("> **In one minute**") < md.indexOf("## What each agent did"));
  assert.match(md, /^- \*\*Status:\*\* .+\n\n☀️ Good morning\. While you slept: .+\.\n\n> \*\*In one minute\*\*\n/m, "the greeting comes first");
  assert.match(lastLine(md) ?? "", /^☕ .*Have a good day\.$/);

  // Every rule is explained once: as a bug (also when a review dismissed it), vouched for, thrown away, or not verified.
  const bugs = section(md, "Bugs found");
  const flagged = matches(bugs, /^### /gm) + matches(bugs, /^- `/gm);
  const vouched = matches(inDetails(section(md, "What we can now vouch for")), /^\| `/gm);
  const thrown = matches(section(md, "Rules we threw away"), /^- `/gm);
  const open = matches(inDetails(section(md, "What we couldn't verify, and why")), /^- `/gm);
  assert.equal(flagged + vouched + thrown + open, input.props.length);
  const flaggedLine = flagged === 0 ? "no bugs flagged" : `of ${flagged} flagged bug${flagged === 1 ? "" : "s"} confirmed`;
  assert.ok(minute(md).some((line) => line.endsWith(flaggedLine)), flaggedLine);

  // Outside the details blocks, no table cell is longer than about 120 characters (links count as their label).
  const closed = md.replace(/<details>[\s\S]*?<\/details>/g, "");
  for (const line of closed.split("\n").filter((row) => row.startsWith("| "))) {
    for (const cell of line.split(" | ")) assert.ok(cell.replace(/\]\(https:[^)]+\)/g, "]").length <= 125, cell);
  }
  return md;
}

test("busy night: every outcome is counted once, agents, bug cards and the per-function vouch table", () => {
  const md = checkNight(busyNight);
  assert.equal(headline(md), "**1 confirmed bug tonight:** `apply_discount`, plus 1 more awaiting review.");
  assert.ok(md.includes([
    "- **Duration:** 5h 10m", "- **Status:** finished", "",
    "☀️ Good morning. While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review).", "",
    "> **In one minute**",
  ].join("\n")));
  assert.deepEqual(minute(md), [
    "15 rules written", "5 tests merged (gate passed)", "153 of 162 planted bugs caught (94%)",
    "1 of 2 flagged bugs confirmed", "1 of 2 known bugs found", "21,173 inputs tried", "5h 8m unattended",
  ]);

  assert.equal(agent(md, "Scout"), "9 functions picked (of 11 found), top: `total`, `add_item`, `apply_discount`");
  assert.equal(agent(md, "Spec Writer"), "15 rules for 9 functions");
  assert.equal(agent(md, "Prover"), "18 rounds (0 deeper), 21,173 inputs tried; 9 held · 4 broken · 2 inconclusive; 1 proven by CrossHair");
  assert.equal(agent(md, "Triage"), "2 real bugs · 3 bad rules (rewritten) · 1 unsure");
  assert.equal(agent(md, "Vacuity"), "11 rules checked: 9 passed · 1 vacuous (thrown away) · 1 flaky; 153 of 162 planted bugs caught (94%)");
  assert.equal(agent(md, "Shipper"), "7 test PRs opened · 5 merged (gate passed) · 1 gate failed; 2 issues filed");
  assert.equal(agent(md, "Reporter"), "this report");

  const known = section(md, "Known bugs (benchmark)");
  assert.ok(known.includes("Found 1 of 2 known bugs without being shown them."));
  assert.ok(known.includes(`| a discount above 100% gives a negative price | \`apply_discount\` (shop/pricing.py) | found: [issue #8](${issueUrl(8)}) |`));
  assert.ok(known.includes("| a retry sends the mail twice | `shop/mail.py` | missed |"));

  const bugs = section(md, "Bugs found");
  assert.ok(bugs.includes([
    "### `apply_discount` (shop/pricing.py) · confirmed", "",
    "- **Rule:** A discounted price is never below zero",
    "- **Failing input:** `price=1, percent=101`",
    "- **What goes wrong:** apply_discount promises a price of zero or more, but a discount above 100% gives a negative price. The last line subtracts without a lower limit.",
    `- **Issue:** [issue #8](${issueUrl(8)})`,
  ].join("\n")));
  assert.ok(bugs.includes("### `reserve` (shop/stock.py) · awaiting review"));

  const vouched = section(md, "What we can now vouch for");
  assert.equal(vouchRow(md, "`slugify` (shop/text.py)"), "| `slugify` (shop/text.py) | 2 (1 proven) | 4,000 | 34 of 36 (94%) | PR #24–#25 |");
  assert.equal(vouchRow(md, "`vat` (shop/tax.py)"), "| `vat` (shop/tax.py) | 1 | 2,000 | 17 of 18 (94%) | not shipped yet |");
  assert.ok(vouched.includes("<details><summary>All 6 rules, one per line</summary>"));
  assert.equal(matches(vouched, /proven \(CrossHair/g), 1);
  assert.ok(vouched.includes(`no counterexample in 4,000 inputs · caught 17 of 18 planted bugs | [PR #23](${prUrl(23)}), gate passed`));
  assert.ok(vouched.includes("| VAT is never negative | no counterexample in 2,000 inputs · caught 17 of 18 planted bugs | — |"));
  assert.ok(!vouched.includes("PR not opened"));

  assert.equal(section(md, "Rules we threw away"), [
    "## Rules we threw away", "",
    "- `release` (shop/stock.py), \"Releasing stock never makes it negative\": caught 0 of 6 planted bugs", "",
    "A rule that can't fail proves nothing, so it isn't shipped.", "",
  ].join("\n"));

  const open = section(md, "What we couldn't verify, and why");
  assert.deepEqual(open.split("<details>")[0].split("\n").filter((line) => line.startsWith("- ")), [
    "- The Prover ran out of time after 300 seconds (1 rule, `vat`)",
    "- **Missing module `emoji`** in the test environment (1 rule, `truncate`). Not a bug in the code or the rule. " +
      "Fix: install emoji in the run's Python environment (.np-work/venv: pip install emoji) and remove it from the target's stubs if it's stubbed. These rules can then be checked for real.",
    "- Its test gave different results on reruns of unchanged code (1 rule, `truncate`)",
    "- Sonar's quality gate failed: test coverage on new code was 61% (Sonar needs 80%) (1 rule, `reserve`)",
    "- Triage couldn't tell whether the code or the rule is wrong (1 rule, `total`)",
    "- The rule was still wrong after Triage's rewrites (1 rule, `apply_discount`)",
  ]);
  for (const reason of [
    "ran out of time after 300 seconds; no counterexample in 812 inputs", "no gate result yet",
    "couldn't run: the target needs the 'emoji' package", "failed 2 of 5 reruns",
    `test coverage on new code was 61% (Sonar needs 80%) ([PR #26](${prUrl(26)}), closed)`,
    "tiny rounding differences", "still broken after 2 rewrites", "the rule itself was wrong: 2 ",
  ]) {
    assert.ok(open.includes(reason), reason);
  }
  for (const raw of ["exit 1", "new_coverage", "ImportError", "mutants"]) assert.ok(!md.includes(raw), raw);

  assert.match(section(md, "Coverage holes"), /`slugify` \(shop\/text\.py\): never tried "non latin letters"\n\nThe rules passed, but never on these kinds of input, so treat those cases as untested\.\n$/);
  assert.ok(!md.includes("Tomorrow night"));
  assert.equal(lastLine(md), "☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review). Have a good day.");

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
  const md = checkNight(quietNight);
  assert.equal(lastLine(md), "☕ While you slept: 8,000 inputs tried, 4 rules turned into tests. Have a good day.");
  assert.ok(md.includes("☀️ Good morning. While you slept: 8,000 inputs tried, 4 rules turned into tests, 0 bugs confirmed (0 awaiting review).\n"));
  assert.equal(headline(md), "All quiet: nothing broke tonight.");
  assert.ok(minute(md).includes("16 of 16 planted bugs caught (100%)"));
  assert.equal(agent(md, "Triage"), "no rule broke, so there was nothing to decide");
  assert.ok(section(md, "Bugs found").includes("None."));
  assert.ok(section(md, "Rules we threw away").includes("None."));
  assert.ok(section(md, "Coverage holes").includes("None: every kind of input"));
  assert.ok(!md.includes("Tomorrow night"));
  assert.ok(section(md, "What we couldn't verify, and why").includes("Nothing: every rule we wrote got a clear answer."));
  assert.ok(md.includes("**Crashes recovered:** 0"));
});

test("bad night: the headline does not call an unfinished run quiet", () => {
  const md = checkNight(badNight);
  assert.equal(lastLine(md), "☕ While you slept: 4,000 inputs tried. Have a good day.");
  assert.equal(headline(md), "Nothing broke, but the work is not finished: 6 of 6 rules still need checking.");
  assert.ok(minute(md).includes("planted bugs caught: none, no rule passed the vacuity check"));
  assert.equal(agent(md, "Vacuity"), "—");
  assert.equal(agent(md, "Shipper"), "—");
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
    ["REJECTED", "vacuous: killed 0 of 0 mutants of total", "no bug could be planted in its function"],
    ["REJECTED", "its pytest test failed: RAW; no PR was opened", "the pytest test written for it failed; no PR was opened"],
    ["REJECTED", "RAW", "unexpected reason, see run.log"],
  ];
  for (const [state, note, words] of cases) {
    const md = reportOn(state, note);
    const where = note.startsWith("vacuous") ? "Rules we threw away" : "What we couldn't verify, and why";
    assert.ok(section(md, where).includes(words), note);
    assert.ok(!/RAW|Error:|fails if/.test(md), note);
  }
  const crash = { at: at(400), stage: "Pipeline", event: "crash", message: "", error: "RAW" };
  assert.match(buildReport({ ...quietNight, events: [...quietNight.events, crash].filter(({ event }) => event !== "run_end") }), /crashed \(unexpected error, see run\.log\)/);
});

test("a missing Python module is one group per module, named from the error, with the fix", () => {
  const [first] = busyNight.props;
  const failed = (target: string, index: number, state: string, note: string) => ({
    ...first, id: `${first.id}-${index}`, target, state, examples_run: 0, history: [{ state, at: at(5), note }],
  });
  const prover = "the prover failed twice: ModuleNotFoundError: No module named 'matplotlib'";
  const props = [
    failed("p.py::plot_equity_curve", 1, "INCONCLUSIVE", prover),
    failed("p.py::plot_equity_curve", 2, "INCONCLUSIVE", prover),
    failed("p.py::plot_equity_curve", 3, "REJECTED", "vacuity_error: ModuleNotFoundError: No module named 'matplotlib.pyplot'"),
    failed("p.py::plot_returns", 4, "INCONCLUSIVE", "the prover failed twice: ModuleNotFoundError: No module named 'scipy'"),
    failed("p.py::other", 5, "INCONCLUSIVE", "timed out after 300s; no counterexample in 9 inputs"),
  ];
  const open = section(buildReport({ ...busyNight, ships: [], props }), "What we couldn't verify, and why");
  const groups = open.split("<details>")[0].split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(groups, [
    "- **Missing module `matplotlib`** in the test environment (3 rules, all `plot_equity_curve`). Not a bug in the code or the rule. " +
      "Fix: install matplotlib in the run's Python environment (.np-work/venv: pip install matplotlib) and remove it from the target's stubs if it's stubbed. These rules can then be checked for real.",
    "- **Missing module `scipy`** in the test environment (1 rule, `plot_returns`). Not a bug in the code or the rule. " +
      "Fix: install scipy in the run's Python environment (.np-work/venv: pip install scipy) and remove it from the target's stubs if it's stubbed. These rules can then be checked for real.",
    "- The Prover ran out of time after 300 seconds (1 rule, `other`)",
  ]);
  const html = buildHtml({ ...busyNight, ships: [], props });
  assert.ok(html.includes("<strong>Missing module <code>matplotlib</code></strong> in the test environment"));
});

test("rules that couldn't be verified for another shared reason share one line naming their functions", () => {
  const [first] = busyNight.props;
  const missing = (target: string, index: number) => ({
    ...first, id: `${first.id}-${index}`, target, state: "INCONCLUSIVE", examples_run: 0,
    history: [{ state: "INCONCLUSIVE", at: at(5), note: "timed out after 300s; no counterexample in 9 inputs" }],
  });
  const props = [missing("p.py::plot_equity_curve", 1), missing("p.py::plot_equity_curve", 2), missing("p.py::plot_equity_curve", 3), missing("p.py::plot_returns", 4)];
  const open = section(buildReport({ ...busyNight, ships: [], props }), "What we couldn't verify, and why");
  assert.ok(open.includes("- The Prover ran out of time after 300 seconds (4 rules, `plot_equity_curve`, `plot_returns`)\n"));
  const one = section(buildReport({ ...busyNight, ships: [], props: props.slice(0, 3) }), "What we couldn't verify, and why");
  assert.ok(one.includes("(3 rules, all `plot_equity_curve`)"));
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
  const md = checkNight(input);
  const bugs = section(md, "Bugs found");
  assert.ok(bugs.endsWith(`**Dismissed after review (1)**\n\n- \`apply_discount\` (shop/pricing.py), "A discounted price is never below zero": ${reason}\n`));
  assert.ok(!bugs.includes("### `apply_discount`"));
  assert.equal(headline(md), "**No confirmed bug yet, 1 awaiting review:** `reserve`.");
  assert.ok(section(md, "Known bugs (benchmark)").includes("Found 0 of 2 known bugs without being shown them."));
  assert.ok(md.includes("> - 0 of 2 flagged bugs confirmed\n> - 0 of 2 known bugs found\n"));
  assert.ok(buildHtml(input).includes('<span class="pill off">dismissed</span>'));
});

test("known bugs: a function, a method of a class, or any function of a file; long descriptions are shortened", () => {
  const props = [bugOn("shop/broker.py::Broker.submit", 1), bugOn("shop/stock.py::reserve", 2)];
  const knownBugs = [
    { function: "shop/broker.py::Broker", description: "by class" },
    { function: "shop/stock.py", description: "by file" },
    { function: "shop/stock.py::reserve", description: "by function" },
    { function: "shop/stock.py::res", description: `not a prefix ${"x".repeat(200)}` },
  ];
  const known = section(buildReport({ ...busyNight, props, knownBugs, reviews: {} }), "Known bugs (benchmark)");
  assert.ok(known.startsWith("## Known bugs (benchmark)\n\nFound 3 of 4 known bugs without being shown them.\n"));
  assert.deepEqual([...known.matchAll(/^\| (by|not)[^|]*\|[^|]*\| (found|missed)/gm)].map((match) => match[2]), ["found", "found", "found", "missed"]);
  assert.match(known, /\| not a prefix x+… \|/);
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

/** The bug card of the apply_discount bug with another explanation or failing input. */
function discountCard(change: { explanation?: string; failing_input?: Record<string, unknown> }): string {
  const verdicts = { ...busyNight.verdicts, [discountBug.id]: { ...busyNight.verdicts[discountBug.id], ...change } };
  return section(buildReport({ ...busyNight, verdicts }), "Bugs found").split("### `reserve`")[0];
}

test("what goes wrong: 1 or 2 whole sentences up to 280 characters, never stopping inside a quote or parenthesis", () => {
  const wrong = (explanation: string) => /\*\*What goes wrong:\*\* (.*)\n/.exec(discountCard({ explanation }))?.[1];
  const first = 'It returns "a price. Never below zero" for any input (see the docstring. Line 3).';
  assert.equal(wrong(`${first} ${"A".repeat(250)}.`), first);
  assert.equal(wrong(`${first} Short second one.`), `${first} Short second one.`);
  assert.equal(wrong(`${first} Two. Three.`), `${first} Two.`);
  assert.equal(wrong("apply_discount promises a price of zero or more. It returns -1 for 101%."), "It returns -1 for 101%.");
  assert.equal(wrong(`The user's total isn't kept. ${"B".repeat(270)}.`), "The user's total isn't kept.");
  assert.equal(wrong(`It fails (${"word ".repeat(70)}end) and then more.`), "It fails...");
  assert.equal(wrong(`It fails "${"x".repeat(320)}" here.`), "It fails...");
  assert.equal(wrong(`It fails, ; : (${"word ".repeat(70)}end) and then more.`), "It fails..."); // trailing , ; : and spaces go
});

test("what goes wrong: hangs, loops and lost data come before a docstring-style sentence", () => {
  const wrong = (explanation: string) => /\*\*What goes wrong:\*\* (.*)\n/.exec(discountCard({ explanation }))?.[1];
  const docs = "The docstring says apply_discount returns a price of zero or more.";
  for (const fault of [
    "It never returns.", "It loops forever.", "It hangs.", "The loop is infinite.", "It drops the cents.",
    "The cents are dropped.", "The cents are lost.", "The stop-loss re-enters the next day.",
  ]) {
    assert.equal(wrong(`${docs} Prices matter. ${fault}`), fault, fault);
  }
  assert.equal(wrong(`${docs} Prices matter.`), `${docs} Prices matter.`); // nothing better: the docstring sentence still counts
});

test("closing line: the same bug wording as the greeting", () => {
  const md = buildReport({ ...busyNight, reviews: {} });
  assert.ok(md.includes("☀️ Good morning. While you slept: 21,173 inputs tried, 5 rules turned into tests, 0 bugs confirmed (2 awaiting review).\n"));
  assert.equal(lastLine(md), "☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 0 bugs confirmed (2 awaiting review). Have a good day.");
  assert.ok(!md.includes("flagged. Have"));
});

test("what goes wrong: the sentence that says what the function does, then one naming the input, then the first", () => {
  const wrong = (explanation: string) => /\*\*What goes wrong:\*\* (.*)\n/.exec(discountCard({ explanation }))?.[1];
  const promise = "The docstring promises a price of zero or more.";
  for (const fault of ["It returns -0.01.", "It raises nothing.", "It subtracts instead of clamping.", "Yes, but the function subtracts.", "So 1 -> -0.01 here."]) {
    assert.equal(wrong(`${promise} Prices matter. ${fault} Trailing words.`), `${fault} Trailing words.`, fault);
  }
  // price=1, percent=101: "101" names the input, "1010" does not.
  assert.equal(wrong(`${promise} Prices matter here. A discount of 1010 is rare. A discount of 101% goes below zero.`), "A discount of 101% goes below zero.");
  assert.equal(wrong(`${promise} Prices matter.`), `${promise} Prices matter.`);

  // Never a fragment: not inside a quote, not after an abbreviation, not starting with a lowercase word or a quote mark.
  assert.equal(wrong('The docs say "never. It returns a price" for all. Fine.'), 'The docs say "never. It returns a price" for all. Fine.');
  assert.equal(wrong("Prices, e.g. this one, are fine. Zero is the floor."), "Prices, e.g. this one, are fine. Zero is the floor.");
  assert.equal(wrong("apply_discount subtracts. percent is not checked. It returns -0.01."), "It returns -0.01.");
  assert.equal(wrong('"Quoted" opening. Plain second.'), "Plain second.");
});

test("failing input: one line, or a code block when the line is over 120 characters", () => {
  assert.ok(discountCard({}).includes("- **Failing input:** `price=1, percent=101`\n"));
  const long = discountCard({ failing_input: { text: "y".repeat(120), width: 3 } });
  assert.ok(long.includes(`- **Failing input:**\n\n  \`\`\`text\n  text="${"y".repeat(120)}"\n  width=3\n  \`\`\`\n`));
});

test("tests as a PR range per function: gaps and a single PR", () => {
  const vat = quietNight.props.map((p) => ({ ...p, target: "shop/tax.py::vat" }));
  const ranged = (numbers: number[]) => {
    const ships = quietNight.ships.map((ship, index) => ({ ...ship, pr: { number: numbers[index], url: prUrl(numbers[index]) } }));
    return vouchRow(buildReport({ ...quietNight, props: vat, ships }), "`vat` (shop/tax.py)")?.split(" | ")[4];
  };
  assert.equal(ranged([31, 32, 33, 34]), "PR #31–#34 |");
  assert.equal(ranged([41, 31, 32, 40]), "PR #31–#41 (4 of them) |");
  assert.equal(vouchRow(buildReport(quietNight), "`total` (shop/cart.py)"), `| \`total\` (shop/cart.py) | 1 | 2,000 | 4 of 4 (100%) | [PR #31](${prUrl(31)}) |`);
});

test("agents: a number that is not in the data is left out, not guessed", () => {
  const withoutFound = buildReport({ ...quietNight, events: quietNight.events.filter(({ event }) => event !== "functions_found") });
  assert.equal(agent(withoutFound, "Scout"), "3 functions picked");
  assert.equal(agent(buildReport(quietNight), "Scout"), "3 functions picked (of 3 found), top: `total`, `add_item`, `vat`");
  const skip = event(0.5, "Scout", "skip", "", { functions: ["shop/cart.py::total", "a.py::b"] });
  const resumed = buildReport({ ...quietNight, events: [...quietNight.events.filter(({ event }) => event !== "functions_found"), skip] });
  assert.equal(agent(resumed, "Scout"), "3 functions picked (of 2 found), top: `total`, `b`");

  const old = quietNight.props.map((p) => ({ ...p, history: [{ ...p.history[0], at: at(-600) }, ...p.history.slice(1)] }));
  assert.equal(agent(buildReport({ ...quietNight, props: old }), "Spec Writer"), "4 rules for 3 functions (4 reused from earlier runs)");

  const none = section(buildReport({ target: TARGET, props: [], events: [], ships: [], verdicts: {} }), "What each agent did");
  assert.ok(!none.includes("not recorded"));
});

test("the rendered fixtures are up to date (if not, run fixtures/render.ts)", () => {
  for (const [name, night] of Object.entries(FIXTURES)) {
    const saved = (ext: string) => readFileSync(new URL(`./fixtures/${name}.${ext}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
    assert.equal(saved("md"), buildReport(night), name);
    assert.equal(saved("html"), buildHtml(night), name);
  }
});

test("HTML: one self-contained page with every section, and no links but GitHub and SonarCloud", () => {
  for (const [name, night] of Object.entries(FIXTURES)) {
    const html = buildHtml(night);
    assert.equal(buildHtml(night), html, name);
    assert.ok(html.startsWith("<!doctype html>\n"), name);
    assert.ok(html.includes("<style>") && html.includes('name="viewport"'), name);
    for (const banned of ["<script", "<link", "@import", "url(", "<img", "@font-face"]) assert.ok(!html.includes(banned), `${name}: ${banned}`);
    for (const [url] of html.matchAll(/https?:\/\/[^\s"'<>)]+/g)) {
      assert.match(url, /^https:\/\/(?:github\.com|sonarcloud\.io)\//, `${name}: ${url}`);
    }
    assert.ok(!/[A-Za-z]:\\|\/Users\/|\/home\/|sess_/.test(html), `${name}: a local path or session id`);
    const titles = ["In one minute", ...SECTIONS, ...(night.knownBugs?.length ? ["Known bugs (benchmark)"] : [])];
    for (const title of titles) assert.ok(html.includes(`<h2>${title}</h2>`), `${name}: ${title}`);
    assert.equal(matches(html.split('<ol class="pipeline">')[1].split("</ol>")[0], /<li>/g), 7, name);
  }
  const html = buildHtml(busyNight);
  assert.ok(html.includes('<div class="fig"><b>94%</b><span>planted bugs caught (153 of 162)</span></div>'));
  assert.ok(html.includes('<div class="fig"><b>1 of 2</b><span>known bugs found</span></div>'));
  assert.ok(html.includes('<span class="pill ok">confirmed</span>'));
  assert.ok(html.includes('<span class="pill wait">awaiting review</span>'));
  assert.ok(html.includes("<details><summary>All 6 rules, one per line</summary>"));
  assert.ok(html.includes(`<a href="${issueUrl(8)}">issue #8</a>`));
  assert.ok(html.includes('</header>\n<p class="greeting">☀️ Good morning. While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review).</p>\n<section class="summary">'));
  assert.ok(html.includes("<footer><p>☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review). Have a good day.</p></footer>"));
});

test("HTML print CSS: page margins, details stay collapsed, cards do not break across pages", () => {
  const print = /@media print\{(.*)\}\n/.exec(buildHtml(busyNight))?.[1] ?? "";
  assert.ok(print, "no @media print block");
  assert.match(print, /@page\{margin:\d+mm \d+mm\}/);
  assert.match(print, /details>:not\(summary\)\{display:none!important\}/);
  assert.match(print, /details::details-content\{display:none!important\}/);
  assert.match(print, /\.card[^{]*\{break-inside:avoid/);
  assert.ok(!print.includes("content-visibility:visible"));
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
  assert.equal(lastLine(md), "☕ Have a good day.");
  assert.ok(md.includes("☀️ Good morning. While you slept: 0 inputs tried, 0 rules turned into tests, 0 bugs confirmed (0 awaiting review)."));
  for (const label of ["Run", "Duration", "Status", "Hours unattended", "Crashes recovered", "Deeper rounds", "AI calls", "Estimated AI cost", "Plan-limit pauses"]) {
    assert.ok(md.includes(`**${label}:** not recorded`), label);
  }
});

test("a count that was never saved is not guessed", () => {
  const [first, ...rest] = quietNight.props;
  const unknown = { ...first, examples_run: undefined, history: first.history.map((entry) => ({ ...entry, note: "" })) };
  assert.ok(minute(buildReport({ ...quietNight, props: [unknown, ...rest] })).includes("at least 6,000 inputs tried"));
  assert.ok(minute(buildReport({ ...quietNight, props: [unknown] })).includes("inputs tried: not recorded"));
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
  assert.match(md, /What goes wrong:\*\* reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock\. The comparison uses <= where it needs <\.\n/);
  assert.ok(md.includes(`[PR #21](${prUrl(21)}), gate passed`));
  assert.ok(md.includes("**Failing input:** not recorded")); // the second bug has no counterexample saved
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

/** busyNight written to a folder laid out like the repo root. */
async function busyRoot(t: { after: (fn: () => void) => void }): Promise<string> {
  const tmp = fileURLToPath(new URL("../../.np-work/tmp/", import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, "report-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await writeNight(root, busyNight);
  return root;
}
/** gh as it answers for busyNight.reviews: #8 is confirmed. */
const busyGh = (args: string[]) => JSON.stringify({ state: "OPEN", labels: args[2] === "8" ? [{ name: "confirmed" }] : [], comments: [] });

test("writeReport: reads a run across midnight from the files, writes the HTML too, and leaves the state as it was", async (t) => {
  const root = await busyRoot(t);
  assert.deepEqual(readdirSync(join(root, "runs")).sort(), ["2026-12-19", "2026-12-20", TARGET.name]);
  appendFileSync(join(root, "runs", "2026-12-20", "events.jsonl"), '{"at":"2026-'); // cut short by a kill

  const stateDir = join(root, "runs", TARGET.name);
  const stateFiles = () => readdirSync(stateDir).sort().map((name) => [name, readFileSync(join(stateDir, name), "utf8")]);
  const before = stateFiles();
  const asked: string[] = [];
  const gh = (args: string[]) => {
    asked.push(`${args[2]} ${args[4]}`);
    return busyGh(args);
  };
  const path = await writeReport(`targets/${TARGET.name}.yaml`, root, gh, { html: true });
  assert.equal(path, join(root, "reports", `2026-12-19-${TARGET.name}.md`));
  assert.deepEqual(asked.sort(), ["8 example/demo-shop", "9 example/demo-shop"]);
  assert.equal(readFileSync(path, "utf8"), buildReport(busyNight)); // known_bugs come from the target yaml
  assert.equal(readFileSync(path.replace(/\.md$/, ".html"), "utf8"), buildHtml(busyNight));
  assert.deepEqual(stateFiles(), before);

  rmSync(path.replace(/\.md$/, ".html"));
  await writeReport(`targets/${TARGET.name}.yaml`, root, () => {
    throw new Error("gh: not logged in");
  });
  assert.equal(readFileSync(path, "utf8"), buildReport({ ...busyNight, reviews: {} }));
  assert.ok(!existsSync(path.replace(/\.md$/, ".html"))); // only with --html

  rmSync(stateDir, { recursive: true });
  await assert.rejects(writeReport(`targets/${TARGET.name}.yaml`, root), /no saved state for demo-shop: .*state\.json does not exist/);
  assert.ok(!existsSync(stateDir));
});

test("since: every run that started on or after the date, summed, with the dates in the header", () => {
  const deeper = (minute: number) => event(minute, "Prover", "state_change", "", { state: "ATTACKING", note: "deeper round 2: up to 4,000 inputs" });
  const events = [
    runStart(-2 * DAY, 0), runEnd(-2 * DAY + 60, 4), // 2026-12-17: before --since
    runStart(-DAY, 4), deeper(-DAY + 10), event(-DAY + 20, "Pipeline", "crash", "", { error: "boom" }), // 2026-12-18
    runStart(-DAY + 30, 4), event(-DAY + 30.1, "Pipeline", "resume", "", { step: "Prover", at_property: 2, total: 4 }),
    deeper(-DAY + 40), runEnd(-DAY + 90, 4),
    runStart(0, 4), runEnd(45, 4), // 2026-12-19
  ];
  assert.deepEqual(eventsSince(events, TARGET.name, "2026-12-18"), events.slice(2));
  const md = buildReport({ ...quietNight, events, since: "2026-12-18" });
  assert.ok(md.startsWith("# Night Prover · Morning report · 2026-12-18 → 2026-12-19\n"));
  assert.ok(md.includes(`- **Runs:** 3 runs, 2026-12-18 → 2026-12-19\n- **Run:** ${time(-DAY)} → ${time(45)}\n`));
  const log = section(md, "Night shift log");
  assert.ok(log.includes("**Hours unattended:** 2h 5m (time the pipeline was running, in 3 runs)")); // 20m + 60m + 45m
  assert.ok(log.includes(`**Crashes recovered:** 1\n  - crashed ${time(-DAY + 20)}; resumed ${time(-DAY + 30.1)} in the Prover step, at rule 2 of 4\n`));
  assert.ok(log.includes("**Deeper rounds:** 2\n"));
  assert.ok(md.includes("> - 2h 5m unattended"));
  assert.ok(buildHtml({ ...quietNight, events, since: "2026-12-18" }).includes("<h1>2026-12-18 → 2026-12-19</h1>"));

  // Without --since nothing changes: no Runs line, one date.
  const night = buildReport(quietNight);
  assert.ok(!night.includes("**Runs:**"));
  assert.ok(night.startsWith(`# Night Prover · Morning report · ${time(0).slice(0, 10)}\n`));
});

test("run logs: committed copies in runs/<date>-<name>/ are read too, and a run in two folders counts once", async (t) => {
  const root = await busyRoot(t);
  const yaml = `targets/${TARGET.name}.yaml`;
  const copy = (from: string, to: string) => {
    mkdirSync(join(root, "runs", to), { recursive: true });
    const text = readFileSync(join(root, "runs", from, "events.jsonl"), "utf8");
    writeFileSync(join(root, "runs", to, "events.jsonl"), text.replaceAll("\n", "\r\n")); // as a Windows checkout has it
  };
  copy("2026-12-19", `2026-12-19-${TARGET.name}`); // the first run, also in runs/2026-12-19/
  copy("2026-12-20", `2026-12-20-${TARGET.name}-run2`); // the resumed run, also in runs/2026-12-20/
  mkdirSync(join(root, "runs", "notes"));
  writeFileSync(join(root, "runs", "notes", "events.jsonl"), "not a run log\n"); // not a dated folder: not read

  const path = await writeReport(yaml, root, busyGh, { since: "2026-12-19" });
  assert.equal(readFileSync(path, "utf8"), buildReport({ ...busyNight, since: "2026-12-19" }));
  assert.ok(readFileSync(path, "utf8").includes("- **Runs:** 2 runs, 2026-12-19 → 2026-12-20\n"));
  assert.equal(readFileSync(await writeReport(yaml, root, busyGh), "utf8"), buildReport(busyNight));

  // Only in the committed copy: still found.
  rmSync(join(root, "runs", "2026-12-19"), { recursive: true });
  rmSync(join(root, "runs", "2026-12-20"), { recursive: true });
  assert.equal(readFileSync(await writeReport(yaml, root, busyGh, { since: "2026-12-19" }), "utf8"), buildReport({ ...busyNight, since: "2026-12-19" }));
});

test("since: writeReport names the file after the first and last date, and refuses a bad date", async (t) => {
  const root = await busyRoot(t);
  const yaml = `targets/${TARGET.name}.yaml`;
  const path = await writeReport(yaml, root, busyGh, { since: "2026-12-19", html: true });
  assert.equal(path, join(root, "reports", `2026-12-19-to-2026-12-20-${TARGET.name}.md`));
  assert.equal(readFileSync(path, "utf8"), buildReport({ ...busyNight, since: "2026-12-19" }));
  assert.equal(readFileSync(path.replace(/\.md$/, ".html"), "utf8"), buildHtml({ ...busyNight, since: "2026-12-19" }));
  assert.ok(readFileSync(path, "utf8").includes("- **Runs:** 2 runs, 2026-12-19 → 2026-12-20\n"));

  const later = await writeReport(yaml, root, busyGh, { since: "2026-12-20" });
  assert.equal(later, join(root, "reports", `2026-12-20-to-2026-12-20-${TARGET.name}.md`));
  assert.ok(readFileSync(later, "utf8").includes("- **Runs:** 1 run, 2026-12-20 → 2026-12-20\n"));

  await assert.rejects(writeReport(yaml, root, busyGh, { since: "2026-12-21" }), /no run of demo-shop that started on or after 2026-12-21/);
  await assert.rejects(writeReport(yaml, root, busyGh, { since: "2026-13-01" }), /--since needs a date written YYYY-MM-DD/);
});

test("the pipeline's Reporter stage writes the same report as the CLI", async (t) => {
  const root = await busyRoot(t);
  const runDir = join(root, "runs", TARGET.name);
  const path = await reporter({ yaml: `targets/${TARGET.name}.yaml`, runDir }, root, busyGh);
  assert.equal(path, join(runDir, "report.md"));
  const cli = await writeReport(`targets/${TARGET.name}.yaml`, root, busyGh);
  assert.equal(readFileSync(path, "utf8"), readFileSync(cli, "utf8"));
  assert.equal(readFileSync(path, "utf8"), buildReport(busyNight));
});

test("text from the target cannot break the tables or add links, in Markdown or HTML", () => {
  const [first, ...rest] = quietNight.props;
  const input = { ...quietNight, props: [{ ...first, claim: "a | b\n<img src=x> [x](http://evil)" }, ...rest] };
  assert.ok(buildReport(input).includes("| a \\| b \\<img src=x> [x]\\(http://evil) |"));
  const html = buildHtml(input);
  assert.ok(html.includes("a | b &lt;img src=x&gt; [x](http://evil)"));
  assert.ok(!html.includes("<img") && !html.includes('href="http://evil'));
});
