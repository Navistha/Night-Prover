// Builds the morning report and writes it to reports/<date the night's first run started>-<name>.md.
//
//   npx tsx integrations/report/report.ts targets/<name>.yaml
//
// Run it from the repo root, after the pipeline has exited, or the report says the run stopped early.
// It only reads the saved state, the run logs, the ship records, Triage's verdicts, the target yaml (known_bugs)
// and, with `gh issue view`, how each bug's issue was reviewed.
//
// buildReport itself is pure: its caller reads the files and passes their contents in.
// Numbers come only from the input. What the input does not say is shown as "not recorded".

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import type { Verdict } from "../../agents/triage/run.js";
import { stamp } from "../../orchestrator/src/log/log.js";
import type { Property, Target } from "../../orchestrator/src/state/store.js";
import { clean, inside, type KnownBug, parseTargetYaml } from "../sonar/scout.js";

/** One line of runs/<date>/events.jsonl, as orchestrator/src/log/log.ts writes it. */
export type RunEvent = { at: string; stage: string; event: string; message: string; [key: string]: unknown };

/** The fields used here of the records integrations/github/ship.ts saves in .np-work/ship/. */
export type ShipRecord = {
  property: string;
  status: string;
  reason?: string;
  sessionIds: string[];
  costUsd?: number;
  pr?: { number: number; url: string };
  gate?: { status: "OK" | "ERROR" | "NO_RESULT"; failedConditions: string[] };
  issue?: { number: number; url: string };
  at: string;
};

export type BugVerdict = Extract<Verdict, { verdict: "REAL_BUG" }>;

/** A maintainer's review of a bug's issue (readReviews). A bug without one is awaiting review. */
export type Review = { status: "confirmed" } | { status: "not a bug"; reason: string };
export type { KnownBug };

export type ReportInput = {
  target: Pick<Target, "name" | "repo">;
  props: Property[];
  events: RunEvent[];
  ships: ShipRecord[];
  verdicts: Record<string, BugVerdict>; // by property id
  binsFirst?: boolean; // whether the next run's Prover aims at untried bins first (--bins-first); default false
  reviews?: Record<number, Review | undefined>; // by issue number
  knownBugs?: KnownBug[]; // known_bugs in the target yaml, for the benchmark section
};

const MISSING = "not recorded";
const MAX_VALUE = 160; // characters shown of one failing argument
const MAX_SENTENCES = 300; // characters of whole sentences shown from an explanation or a review comment

// --- Text ------------------------------------------------------------------

/** Outside text on one line, unable to break a table or turn into HTML or a link. */
function plain(text: string): string {
  return text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|").replace(/<(?=[a-z/!?])/gi, "\\<").replaceAll("](", "]\\(");
}

const num = (value: number) => value.toLocaleString("en-US");
const count = (value: number, noun: string) => `${num(value)} ${noun}${value === 1 ? "" : "s"}`;
const when = (at: string) => stamp(new Date(at)).slice(0, 16);
const ms = (at: string) => new Date(at).getTime();

function duration(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function link(label: string, url: string | undefined): string | undefined {
  if (!url) return undefined;
  const number = /\/(\d+)$/.exec(url)?.[1];
  return /^https:\/\/[^\s()<>|]+$/.test(url) ? `[${label}${number ? ` #${number}` : ""}](${url})` : plain(url);
}

function functionName(target: string): string {
  const [file, name] = target.split("::");
  return `\`${name}\` (${file})`;
}

const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");

/** Whether `text` leaves no parenthesis or quote open. An apostrophe, as in "it's" or "users'", is not a quote. */
function isClosed(text: string): boolean {
  let parens = 0;
  let curly = 0;
  let single = 0;
  let double = false;
  let backtick = false;
  [...text].forEach((char, index, chars) => {
    const before = chars[index - 1] ?? " ";
    const after = chars[index + 1] ?? " ";
    if (char === "(") parens++;
    else if (char === ")") parens = Math.max(0, parens - 1);
    else if (char === '"') double = !double;
    else if (char === "`") backtick = !backtick;
    else if (char === "\u201C") curly++;
    else if (char === "\u201D") curly = Math.max(0, curly - 1);
    else if (char === "'" || char === "\u2018" || char === "\u2019") {
      if (/[\s([]/.test(before) && /\S/.test(after)) single++;
      else if (single > 0 && /\S/.test(before) && !/\w/.test(after)) single--;
    }
  });
  return parens === 0 && curly === 0 && single === 0 && !double && !backtick;
}

/**
 * The first whole sentences of `text`, at most MAX_SENTENCES characters, never stopping inside a quote or parenthesis.
 * If even the first sentence is longer, its start up to a word boundary with nothing left open, and "...".
 */
function sentences(text: string): string {
  let taken = "";
  let kept = "";
  for (const { segment } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
    taken += segment;
    if (taken.trim().length > MAX_SENTENCES) break;
    if (isClosed(taken)) kept = taken;
  }
  if (kept.trim()) return kept.trim();
  let words = "";
  let start = "";
  for (const word of text.split(" ")) {
    const next = words ? `${words} ${word}` : word;
    if (next.length > MAX_SENTENCES - 3) break;
    words = next;
    if (isClosed(words)) start = words;
  }
  return start ? `${trimEndPunctuation(start)}...` : "";
}

/** `text` without trailing whitespace and , ; : . characters. A loop, not a regex, so no backtracking is possible. */
function trimEndPunctuation(text: string): string {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1];
    if (!",;:.".includes(char) && char.trim() !== "") break; // trim() removes exactly what \s matches
    end -= 1;
  }
  return text.slice(0, end);
}

// --- Properties ------------------------------------------------------------

const stateOf = (p: Property) => p.state.toUpperCase();
const lastNote = (p: Property) => p.history.at(-1)?.note ?? "";

type Attack = { state: string; note: string; inputs?: number };

/** Every finished prover round. The count is in the note, and for the last round also in examples_run. */
function attacksOf(p: Property): Attack[] {
  const attacks = p.history.flatMap(({ state, note }): Attack[] => {
    const result = state.toUpperCase();
    // Triage writes BROKEN entries too, with its verdict as the note.
    const isResult = result === "BROKEN" ? !/^(?:REAL_BUG|UNSURE):/.test(note) : result === "HELD" || result === "INCONCLUSIVE";
    if (!isResult) return [];
    const inputs = /(?:^after|no counterexample in) ([\d,]+) inputs/.exec(note)?.[1];
    return [{ state: result, note, inputs: inputs === undefined ? undefined : Number(inputs.replaceAll(",", "")) }];
  });
  const last = attacks.at(-1);
  if (last && p.examples_run !== undefined) last.inputs = p.examples_run;
  return attacks;
}

function inputsTried(props: Property[]): { total: number; text: string } {
  const attacks = props.flatMap(attacksOf);
  const counted = attacks.filter((attack) => attack.inputs !== undefined);
  if (attacks.length > 0 && counted.length === 0) return { total: 0, text: MISSING };
  const total = counted.reduce((sum, attack) => sum + (attack.inputs ?? 0), 0);
  return { total, text: counted.length < attacks.length ? `at least ${num(total)}` : num(total) };
}

/** The outcomes counted as "Couldn't verify", with their group labels in that section. */
const NOT_VERIFIED = {
  inconclusive: "Inconclusive",
  vacuous: "Vacuous",
  flaky: "Flaky",
  gate: "Rejected by Sonar gate",
  unsure: "Triage unsure",
  rewriteLimit: "Rewrite limit",
  otherRejected: "Rejected for another reason",
};
/** Every rule has exactly one outcome, so the counts add up. */
type Outcome = "shipped" | "bug" | "held" | "unfinished" | keyof typeof NOT_VERIFIED;

function rejection(note: string): Outcome {
  if (note.startsWith("vacuous")) return "vacuous";
  if (note.startsWith("flaky")) return "flaky";
  if (note.startsWith("sonar gate failed")) return "gate";
  return note.startsWith("rewrite limit") ? "rewriteLimit" : "otherRejected";
}

function outcomeOf(p: Property): Outcome {
  switch (stateOf(p)) {
    case "SHIPPED":
      return "shipped";
    case "REJECTED":
      return rejection(lastNote(p));
    case "BROKEN":
      if (p.verdict_path !== undefined || lastNote(p).startsWith("REAL_BUG:")) return "bug";
      return lastNote(p).startsWith("UNSURE:") ? "unsure" : "unfinished";
    case "INCONCLUSIVE":
      return "inconclusive";
    case "HELD":
      return "held";
    case "VACUITY_CHECKED": // inconclusive rules get the vacuity check too
      return attacksOf(p).at(-1)?.state === "INCONCLUSIVE" ? "inconclusive" : "held";
    default:
      return "unfinished";
  }
}

/** Whether the rule still waits for a step that every rule gets. */
const isPending = (p: Property) => outcomeOf(p) === "unfinished" || stateOf(p) === "HELD";
/** Held is not enough: a rule that has not passed the vacuity check may be unable to fail. */
const isVouchedFor = (p: Property) => outcomeOf(p) === "shipped" || (outcomeOf(p) === "held" && !isPending(p));

type Planted = { killed: number; total: number };

/** The bugs the vacuity check planted and the rule caught, from its note "killed 17 of 18 planted bugs; ..." (orchestrator/src/stages/vacuity.ts). */
function plantedOf(p: Property): Planted | undefined {
  const note = p.history.findLast(({ state }) => state.toUpperCase() === "VACUITY_CHECKED")?.note ?? "";
  const [, killed, total] = /^killed (\d+) of (\d+) planted bugs/.exec(note) ?? [];
  return killed === undefined ? undefined : { killed: Number(killed), total: Number(total) };
}

/** Planted bugs caught, summed over the shipped rules; `rules` counts those that have the numbers. */
function plantedIn(shipped: Property[]): Planted & { rules: number; percent?: string } {
  const known = shipped.map(plantedOf).filter((planted) => planted !== undefined);
  const killed = known.reduce((sum, planted) => sum + planted.killed, 0);
  const total = known.reduce((sum, planted) => sum + planted.total, 0);
  // Rounded down, so a rule set that missed one planted bug never shows 100%.
  return { killed, total, rules: known.length, percent: total > 0 ? `${Math.floor((killed * 100) / total)}%` : undefined };
}

// --- Raw errors in plain words ---------------------------------------------
// The raw text stays in the PR or issue, the ship record and the run log. Unknown errors are not copied here either.

function crashInWords(error: string): string {
  if (/plan usage limit/i.test(error)) return "Claude's plan usage limit was reached";
  if (/^tirion timed out/i.test(error)) return "Tirion ran out of time";
  if (/^tirion exited/i.test(error)) return "Tirion failed";
  const worker = /^worker (\w+) exited/.exec(error)?.[1];
  return worker ? `the ${worker} worker failed to run` : "unexpected error, see run.log";
}

/** Why a prover round was inconclusive, from the notes orchestrator/src/stages/prover.ts writes. */
function inconclusiveInWords({ note, inputs }: Attack): string {
  const failed = /^the prover failed twice: (.*)$/.exec(note)?.[1];
  if (failed !== undefined) {
    const missing = /No module named '?([\w.]+)/i.exec(failed)?.[1];
    if (missing) return `couldn't run: the target needs the '${missing}' package`;
    if (/^(?:ImportError|ModuleNotFoundError)\b/.test(failed)) return "couldn't run: the target's code could not be imported";
    return /timed out/.test(failed) ? "couldn't run: the Prover got stuck and ran out of time" : "couldn't run: the Prover hit an unexpected error";
  }
  const seconds = /^timed out after (\d+)s/.exec(note)?.[1];
  let reason = "the Prover stopped without a clear answer";
  if (seconds) reason = `ran out of time after ${seconds} seconds`;
  else if (note.startsWith("Unsatisfiable")) reason = "the Prover could not generate any input that fits the rule";
  else if (note.startsWith("Flaky")) reason = "the same input gave different results";
  else if (note.startsWith("FailedHealthCheck")) reason = "generating fitting inputs was too slow";
  return inputs ? `${reason}; no counterexample in ${num(inputs)} inputs` : reason;
}

const METRICS: Record<string, string> = {
  new_coverage: "test coverage on new code",
  new_duplicated_lines_density: "duplicated lines in new code",
  new_security_hotspots_reviewed: "share of new security hotspots reviewed",
  new_violations: "number of new issues",
};

/** One failed condition as readGate() in integrations/github/ship.ts writes it: "new_coverage: 61 (fails if < 80)". */
function conditionInWords(condition: string): string | undefined {
  const [, metric, actual, sign, limit] = /^(\w+): ([\d.]+) \(fails if ([<>]) ([\d.]+)\)$/.exec(condition.trim()) ?? [];
  if (!metric) return undefined;
  const rounded = Number(Number(actual).toFixed(1));
  const value = rounded === Number(limit) ? Number(actual) : rounded; // 79.96 must not read as "80, needs 80"
  const isRating = metric.endsWith("_rating");
  const percent = /coverage|density|reviewed/.test(metric) ? "%" : "";
  const show = (n: number) => (isRating ? ("ABCDE"[n - 1] ?? String(n)) : `${n}${percent}`);
  const words = METRICS[metric] ?? metric.replace(/^new_(.+)$/, "$1 on new code").replaceAll("_", " ");
  return `${words} was ${show(value)} (Sonar ${sign === "<" || isRating ? "needs" : "allows at most"} ${show(Number(limit))})`;
}

function gateInWords(conditions: string[]): string {
  const known = conditions.map(conditionInWords).filter((words) => words !== undefined);
  const unknown = conditions.length - known.length;
  if (known.length === 0) return "Sonar's quality gate failed";
  return [...known, ...(unknown > 0 ? [`${count(unknown, "other check")} failed`] : [])].join("; ");
}

function vacuousInWords(p: Property): string {
  const total = /killed 0 of (\d+) mutants/.exec(lastNote(p))?.[1];
  if (total === "0") return "we found no way to plant a bug, so we can't tell whether the rule can fail";
  return `the rule noticed none of the ${total ? `${count(Number(total), "bug")} ` : "bugs "}we planted to test it`;
}

/** Rejections by integrations/github/ship.ts before it opened a PR. */
function otherRejectionInWords(note: string): string {
  if (note.startsWith("check doesn't call target")) return "its check never calls the function; no PR was opened";
  if (note.startsWith("touched source")) return "Tirion changed files it must not touch, so its work was thrown away; no PR was opened";
  if (note.startsWith("its pytest test failed")) return "the pytest test written for it failed; no PR was opened";
  return "unexpected reason, see run.log";
}

// --- Run log ---------------------------------------------------------------

type Run = RunEvent[]; // from one run_start to the next
type Night = { runs: Run[]; start?: string; end?: string };

/** The target's runs, oldest first. One day's log can also hold runs on other targets. */
function runsOf(events: RunEvent[], target: string): Run[] {
  const runs: Run[] = [];
  for (const event of [...events].sort((a, b) => ms(a.at) - ms(b.at))) {
    if (event.event === "run_start" || runs.length === 0) runs.push([]);
    runs[runs.length - 1].push(event);
  }
  return runs.filter(([first]) => first.event !== "run_start" || first.target === target);
}

/** Runs this close together belong to one night, also when the earlier one finished cleanly (say, a ship-only rerun). */
const SAME_NIGHT_MS = 3 * 60 * 60_000;

/**
 * The events of the target's latest night: its most recent run, and going back from it, each earlier run that
 * crashed or was stopped, or that ended at most 3 hours before the next run started.
 */
export function latestEvents(events: RunEvent[], target: string): RunEvent[] {
  const runs = runsOf(events, target).filter(([first]) => first.event === "run_start");
  let first = runs.length - 1;
  while (first > 0) {
    const before = runs[first - 1];
    const finished = before.some(({ event }) => event === "run_end");
    if (finished && ms(runs[first][0].at) - ms(before[before.length - 1].at) > SAME_NIGHT_MS) break;
    first--;
  }
  return runs.slice(Math.max(first, 0)).flat();
}

function readNight(events: RunEvent[], target: string): Night {
  const own = runsOf(events, target);
  return { runs: own, start: own.at(0)?.at(0)?.at, end: own.at(-1)?.at(-1)?.at };
}

type Status = { kind: "finished" | "stopped early" | "crashed" | typeof MISSING; why?: string };

function statusOf(run: Run | undefined): Status {
  if (!run) return { kind: MISSING };
  const ending = run.findLast(({ event }) => ["run_end", "crash", "interrupted"].includes(event));
  if (ending?.event === "run_end") return { kind: "finished" };
  if (ending?.event === "crash") return { kind: "crashed", why: crashInWords(String(ending.error ?? ending.message)) };
  return { kind: "stopped early", why: ending ? "stopped by hand with Ctrl+C" : "the log ends without a reason" };
}

// --- Sections --------------------------------------------------------------

type Context = ReportInput & {
  night: Night;
  status: Status;
  holes: Hole[];
  inputs: ReturnType<typeof inputsTried>;
  bugs: Record<"flagged" | "confirmed" | "dismissed" | "awaiting" | "open", Property[]>; // open: confirmed or awaiting
};
type Hole = { property: Property; bin: string };

const shipOf = (c: Pick<ReportInput, "ships">, p: Property) => c.ships.find((ship) => ship.property === p.id);
const withOutcome = (c: Pick<ReportInput, "props">, outcome: Outcome) => c.props.filter((p) => outcomeOf(p) === outcome);
const issueUrl = (c: Pick<ReportInput, "ships">, p: Property) => p.issue_url ?? shipOf(c, p)?.issue?.url;
const issueLink = (c: Context, p: Property) => link("issue", issueUrl(c, p)) ?? "issue not filed yet";
// After shipping, the PR's URL is also at the end of the property's last note.
const prUrl = (c: Context, p: Property) => shipOf(c, p)?.pr?.url ?? /PR (?:merged|closed): (https:\S+)$/.exec(lastNote(p))?.[1];
const prLink = (c: Context, p: Property) => link("PR", prUrl(c, p));

const issueNumber = (url: string | undefined) => Number(/\/issues\/(\d+)$/.exec(url ?? "")?.[1]) || undefined;
const reviewOf = (c: Pick<ReportInput, "ships" | "reviews">, p: Property) => {
  const number = issueNumber(issueUrl(c, p));
  return number === undefined ? undefined : c.reviews?.[number];
};
const reviewWords = (c: Context, p: Property) => reviewOf(c, p)?.status ?? "awaiting review";

function sortBugs(input: ReportInput): Context["bugs"] {
  const flagged = withOutcome(input, "bug");
  const is = (status: string | undefined) => flagged.filter((p) => reviewOf(input, p)?.status === status);
  return { flagged, confirmed: is("confirmed"), dismissed: is("not a bug"), awaiting: is(undefined), open: flagged.filter((p) => reviewOf(input, p)?.status !== "not a bug") };
}

/** The rules grouped by their function, in the order the functions first come up. */
function byFunction(props: Property[]): Map<string, Property[]> {
  const groups = new Map<string, Property[]>();
  for (const p of props) groups.set(p.target, [...(groups.get(p.target) ?? []), p]);
  return groups;
}

function findHoles(props: Property[]): Hole[] {
  return props.flatMap((property) =>
    Object.entries(property.bins_hit ?? {}).flatMap(([bin, hits]) => (hits === 0 ? [{ property, bin }] : [])),
  );
}
const binWords = (bin: string) => `"${plain(bin.replace(/[-_]+/g, " "))}"`;

function header({ target, night, status }: Context): string {
  const { start, end } = night;
  return [
    `# Night Prover · Morning report · ${start ? stamp(new Date(start)).slice(0, 10) : `date ${MISSING}`}`,
    "",
    `- **Target:** ${plain(target.repo)}`,
    `- **Run:** ${start && end ? `${when(start)} → ${when(end)}` : MISSING}`,
    `- **Duration:** ${start && end ? duration(ms(end) - ms(start)) : MISSING}`,
    `- **Status:** ${status.kind}${status.why ? ` (${status.why})` : ""}`,
  ].join("\n");
}

const MAX_FUNCTIONS = 4; // named in the headline

/** "`intcomma` ×4, `metric` ×2, `naturalsize`": the bugs per function, most first. */
function perFunction(bugs: Property[]): string {
  const named = [...byFunction(bugs)]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([target, rules]) => `\`${target.split("::")[1] ?? target}\`${rules.length > 1 ? ` ×${rules.length}` : ""}`);
  const others = named.length - MAX_FUNCTIONS;
  return [...named.slice(0, MAX_FUNCTIONS), ...(others > 0 ? [count(others, "other function")] : [])].join(", ");
}

/** Only confirmed bugs count as bugs here; the bug headline is bold only up to the count, the others as a whole. */
function headline(c: Context): string {
  const { confirmed, awaiting } = c.bugs;
  if (confirmed.length > 0) {
    const more = awaiting.length > 0 ? `, plus ${num(awaiting.length)} more awaiting review` : "";
    return `**${count(confirmed.length, "confirmed bug")} tonight:** ${perFunction(confirmed)}${more}.`;
  }
  if (awaiting.length > 0) return `**No confirmed bug yet, ${num(awaiting.length)} awaiting review:** ${perFunction(awaiting)}.`;
  return `**${headlineWithoutBugs(c)}**`;
}

function headlineWithoutBugs(c: Context): string {
  if (c.holes.length > 0) {
    const [{ property, bin }] = c.holes;
    const kinds = c.holes.length === 1 ? "1 kind of input was" : `${c.holes.length} kinds of input were`;
    return `No real bug was found, but ${kinds} never tried, starting with ${binWords(bin)} for ${functionName(property.target)}.`;
  }
  const unsure = withOutcome(c, "unsure").length;
  if (unsure > 0) return `${count(unsure, "rule")} broke, but Triage could not tell whether the code or the rule is wrong.`;
  const dismissed = c.bugs.dismissed.length;
  if (dismissed > 0) return `${count(dismissed, "flagged bug")} turned out not to be ${dismissed === 1 ? "a bug" : "bugs"} after review; no confirmed bug tonight.`;
  if (c.props.length === 0) return "No rules were checked tonight.";
  const pending = c.props.filter(isPending).length;
  if (pending > 0) return `Nothing broke, but the work is not finished: ${pending} of ${count(c.props.length, "rule")} still need checking.`;
  if (c.status.kind === "crashed" || c.status.kind === "stopped early") return "Nothing broke, but the run did not finish.";
  return "All quiet: nothing broke tonight.";
}

function atAGlance(c: Context): string {
  const { props, night } = c;
  const checked = new Set(props.filter((p) => attacksOf(p).length > 0).map((p) => p.target)).size;
  const found = night.runs.flat().findLast(({ event }) => event === "functions_found")?.functions;
  const shipped = withOutcome(c, "shipped");
  const { flagged, confirmed, dismissed, awaiting } = c.bugs;
  const notVerified = props.filter((p) => outcomeOf(p) in NOT_VERIFIED).length;
  const inProgress = props.length - shipped.length - flagged.length - notVerified;
  const planted = plantedIn(shipped);
  const unplanted = shipped.length - planted.rules;
  const plantedRow = planted.percent
    ? [`${num(planted.killed)} of ${num(planted.total)}`, `${planted.percent}, over ${count(planted.rules, "shipped rule")}${unplanted > 0 ? `; ${MISSING} for ${unplanted}` : ""}`]
    : [shipped.length === 0 ? "none" : MISSING, shipped.length === 0 ? "no rule was shipped" : ""];

  const { start } = night;
  const old = start ? props.filter((p) => p.history.every((entry) => ms(entry.at) < ms(start))).length : 0;
  return [
    table(
      ["", "Count", "Details"],
      [
        ["Functions checked", num(checked), Array.isArray(found) ? `of ${num(found.length)} found` : ""],
        ["Rules written", num(props.length), ""],
        ["Shipped as tests", num(shipped.length), prRange(c, shipped)],
        ["Planted bugs caught", ...plantedRow],
        ["Bugs flagged", num(flagged.length), flagged.length > 0 ? `${num(confirmed.length)} confirmed · ${num(dismissed.length)} not a bug · ${num(awaiting.length)} awaiting review` : ""],
        ["Couldn't verify", num(notVerified), notVerified > 0 ? "details below" : ""],
        ...(inProgress > 0 ? [["Still in progress", num(inProgress), ""]] : []),
        ["Inputs tried", c.inputs.text, ""],
      ],
    ),
    ...(old > 0 ? ["", `${count(old, "rule")} did not change in this run; the results are from an earlier one.`] : []),
  ].join("\n");
}

/** "PR #21–#25", or "PR #15–#60 (40 of them)" when other PRs lie between. Each is linked in the vouch table. */
function prRange(c: Context, shipped: Property[]): string {
  const numbers = [...new Set(shipped.map((p) => Number(/\/pull\/(\d+)$/.exec(prUrl(c, p) ?? "")?.[1])).filter((n) => n > 0))].sort((a, b) => a - b);
  const unknown = shipped.length - shipped.filter((p) => /\/pull\/\d+$/.test(prUrl(c, p) ?? "")).length;
  const [low, high] = [numbers[0], numbers.at(-1)];
  let range = "";
  if (numbers.length === 1) range = prLink(c, shipped.find((p) => prUrl(c, p)?.endsWith(`/pull/${low}`))!) ?? `PR #${low}`;
  else if (high !== undefined) range = `PR #${low}–#${high}${high - low + 1 > numbers.length ? ` (${num(numbers.length)} of them)` : ""}`;
  return [range, ...(unknown > 0 ? [`PR ${MISSING} for ${unknown}`] : [])].filter(Boolean).join("; ");
}

function failingInput(p: Property, verdict: BugVerdict | undefined): string {
  const input = verdict?.failing_input ?? p.counterexample?.input;
  if (!input) return `Smallest failing input: ${MISSING}`;
  const lines = Object.entries(input).map(([name, value]) => {
    const text = (JSON.stringify(value) ?? String(value)).replaceAll("`", "'");
    return `${name} = ${text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}... (shortened)` : text}`;
  });
  return ["Smallest failing input:", "", "```text", ...lines, "```"].join("\n");
}

/** Triage's explanation, which is also in the note if the verdict file is gone. */
function explanationOf(p: Property, verdict: BugVerdict | undefined): string {
  const note = lastNote(p).startsWith("REAL_BUG:") ? lastNote(p).slice("REAL_BUG:".length).split("; issue filed: ")[0] : "";
  return plain(verdict?.explanation ?? note);
}

/** The first whole sentences of Triage's explanation. */
function whyItMatters(p: Property, verdict: BugVerdict | undefined): string {
  return sentences(explanationOf(p, verdict)) || MISSING;
}

/** One heading per function, each of its bugs under it. Bugs a review dismissed are only listed at the end. */
function bugsFound(c: Context): string {
  const rule = (p: Property) => {
    const verdict = c.verdicts[p.id];
    return [
      `**Rule it breaks:** ${plain(p.claim)}`,
      "",
      failingInput(p, verdict),
      "",
      `**Why it matters:** ${whyItMatters(p, verdict)}`,
      "",
      `**Report:** ${issueLink(c, p)} · ${reviewWords(c, p)}`,
    ].join("\n");
  };
  const groups = [...byFunction(c.bugs.open)].map(([target, rules]) => [`### ${functionName(target)}`, ...rules.map(rule)].join("\n\n"));
  const { dismissed } = c.bugs;
  const reasonOf = (p: Property) => {
    const review = reviewOf(c, p);
    return review?.status === "not a bug" ? plain(review.reason) : MISSING;
  };
  return [
    ...(groups.length > 0 ? groups : ["None."]),
    ...(dismissed.length > 0
      ? [`**Dismissed after review (${dismissed.length})**\n\n${dismissed.map((p) => `- ${functionName(p.target)}, "${plain(p.claim)}": ${reasonOf(p)}`).join("\n")}`]
      : []),
  ].join("\n\n");
}

/** A known bug on `file.py::name` is found by a bug on that function or on a method of that class; on `file.py`, by any bug in the file. */
const covers = (known: string, target: string) =>
  known.includes("::") ? target === known || target.startsWith(`${known}.`) : target.startsWith(`${known}::`);
const foundBy = (c: Context, known: KnownBug) => c.bugs.open.filter((p) => covers(known.function, p.target));

function knownBugs(c: Context, known: KnownBug[]): string {
  const rows = known.map((bug) => {
    const found = foundBy(c, bug);
    const where = bug.function.includes("::") ? functionName(bug.function) : `\`${plain(bug.function)}\``;
    return [plain(bug.description), where, found.length > 0 ? `found: ${found.map((p) => issueLink(c, p)).join(", ")}` : "missed"];
  });
  const found = known.filter((bug) => foundBy(c, bug).length > 0).length;
  return [
    `Found ${num(found)} of ${count(known.length, "known bug")} without being shown them.`,
    "",
    table(["Known bug", "Function", "Result"], rows),
    "",
    "A known bug counts as found when a bug was flagged on its function and not dismissed after review.",
  ].join("\n");
}

function evidence(p: Property): string {
  const attack = attacksOf(p).at(-1);
  if (!attack) return MISSING;
  const planted = plantedOf(p);
  const caught = planted ? ` · caught ${num(planted.killed)} of ${count(planted.total, "planted bug")}` : "";
  if (attack.state === "HELD" && /^proven\b.*CrossHair/i.test(attack.note)) return `proven (CrossHair, every path checked)${caught}`;
  const tried = attack.inputs === undefined ? `no counterexample; number of inputs ${MISSING}` : `no counterexample in ${num(attack.inputs)} inputs`;
  return `${attack.state === "INCONCLUSIVE" ? `${tried}, but the round was inconclusive` : tried}${caught}`;
}

function pullRequest(c: Context, p: Property): string {
  const ship = shipOf(c, p);
  const pr = prLink(c, p);
  if (!pr) return /^Tirion\b/.test(ship?.reason ?? "") ? "PR not opened: Tirion failed; it is tried again on the next run" : "PR not opened yet";
  const gates = { OK: "gate passed", ERROR: "gate failed", NO_RESULT: "no gate result yet" };
  const noted = lastNote(p).startsWith("quality gate passed") ? gates.OK : `gate result ${MISSING}`;
  return `${pr}, ${ship?.gate ? gates[ship.gate.status] : noted}`;
}

function vouchedFor(c: Context): string {
  const rows = c.props.filter(isVouchedFor).map((p) => [functionName(p.target), plain(p.claim), evidence(p), pullRequest(c, p)]);
  return rows.length > 0 ? table(["Function", "Rule", "Evidence", "Pull request"], rows) : "Nothing yet.";
}

function coverageHoles({ holes, props, binsFirst = false }: Context): string {
  if (holes.length === 0) {
    const unmeasured = props.filter((p) => Object.keys(p.bins_hit ?? {}).length === 0).length;
    if (unmeasured === props.length) return `Input coverage: ${MISSING}.`;
    if (unmeasured > 0) return `None found, but input coverage is ${MISSING} for ${unmeasured} of ${count(props.length, "rule")}.`;
    return "None: every kind of input we named was tried at least once.";
  }
  const byFunction = new Map<string, Set<string>>();
  for (const { property, bin } of holes) {
    byFunction.set(property.target, (byFunction.get(property.target) ?? new Set()).add(binWords(bin)));
  }
  const lines = [...byFunction].map(([target, bins]) => `- ${functionName(target)}: never tried ${[...bins].join(", ")}`);
  const passed = holes.every(({ property }) => attacksOf(property).at(-1)?.state === "HELD");
  const untested = passed
    ? "The rules passed, but never on these kinds of input, so treat those cases as untested."
    : "The rules were never tried on these kinds of input, so treat those cases as untested.";
  return [...lines, "", binsFirst ? "Tomorrow night the Prover aims at these first." : untested].join("\n");
}

const STOPPED: Record<string, string> = {
  PROPOSED: "before the Prover tried this rule",
  ATTACKING: "in the middle of the Prover's round",
  BROKEN: "after the rule broke, before Triage looked at why",
};

function whyNotVerified(c: Context, p: Property): string {
  const note = lastNote(p);
  const pr = prLink(c, p);
  switch (outcomeOf(p)) {
    case "inconclusive": {
      const attack = attacksOf(p).at(-1);
      return `${attack ? inconclusiveInWords(attack) : MISSING}${pr ? ` (${pullRequest(c, p)})` : ""}`;
    }
    case "vacuous":
      return vacuousInWords(p);
    case "flaky": {
      const [, failed, reruns] = /failed (\d+) of (\d+) reruns/.exec(note) ?? [];
      return `its test failed ${failed ? `${failed} of ${reruns}` : "some"} reruns although the code had not changed`;
    }
    case "gate": {
      const noted = note.replace(/^sonar gate failed: /, "").replace(/; PR closed: .*$/, "").split("; ");
      return `${gateInWords(shipOf(c, p)?.gate?.failedConditions ?? noted)} (${pr ?? `PR ${MISSING}`}, closed)`;
    }
    case "unsure":
      return plain(note.slice("UNSURE:".length)) || MISSING;
    case "rewriteLimit":
      return `still broken after ${count(p.rewrites, "rewrite")}`;
    case "otherRejected":
      return otherRejectionInWords(note);
    case "held":
      return "held, but the run stopped before checking that the rule can fail at all";
    default:
      return `the run stopped ${STOPPED[stateOf(p)] ?? `in state ${plain(p.state)}`}`;
  }
}

function notVerified(c: Context): string {
  if (c.props.length === 0) return "No rules were written, so there was nothing to verify.";
  const open = c.props.filter((p) => outcomeOf(p) !== "bug" && !isVouchedFor(p));
  const group = (label: string, rules: Property[]) =>
    rules.length > 0
      ? [`**${label} (${rules.length})**\n\n${rules.map((p) => `- ${functionName(p.target)}, "${plain(p.claim)}": ${whyNotVerified(c, p)}`).join("\n")}`]
      : [];
  const groups = [
    ...Object.entries(NOT_VERIFIED).flatMap(([outcome, label]) => group(label, open.filter((p) => outcomeOf(p) === outcome))),
    ...group("Not finished", open.filter((p) => !(outcomeOf(p) in NOT_VERIFIED))),
  ];
  const rewritten = c.props.filter((p) => p.rewrites > 0).length;
  return [
    ...(groups.length > 0 ? groups : ["Nothing: every rule we wrote got a clear answer."]),
    ...(rewritten > 0 ? [`Rules Triage rewrote because the rule itself was wrong: ${rewritten} (each is counted by how it ended).`] : []),
  ].join("\n\n");
}

function resumePoint(event: RunEvent): string {
  if (event.step === undefined) return "before any rule was written";
  const at = event.at_property === undefined ? "" : `, at rule ${event.at_property} of ${event.total}`;
  return `${event.step === "SpecWriter" ? "after the SpecWriter step" : `in the ${event.step} step`}${at}`;
}

/** One line per restart that found unfinished work. The pipeline logs those as "resume", also after Ctrl+C. */
function restarts({ runs }: Night): string[] {
  const CAUSES: Record<string, string> = { crash: "crashed", interrupted: "stopped with Ctrl+C" };
  return runs.flatMap((run, index) => {
    const resume = run.find(({ event }) => event === "resume");
    if (!resume) return [];
    const last = runs[index - 1]?.at(-1);
    const stopped = last ? `${CAUSES[last.event] ?? "killed, last sign of life"} ${when(last.at)}` : "stopped before this log starts";
    return [`${stopped}; resumed ${when(resume.at)} ${resumePoint(resume)}`];
  });
}

/** The pipeline logs a "plan_limit_pause" each time it waits (orchestrator/src/budget.ts). Older logs have a crash that names the limit. */
function planLimitPauses({ runs }: Night): string[] {
  return runs.flatMap((run, index) =>
    run.flatMap((hit) => {
      if (hit.event === "plan_limit_pause") return [`hit ${when(hit.at)}, paused for ${duration(Number(hit.minutes) * 60_000)}`];
      if (hit.event !== "crash" || !/plan usage limit/i.test(String(hit.error))) return [];
      const next = runs[index + 1]?.at(0);
      return [`hit ${when(hit.at)}, ${next ? `back to work ${when(next.at)} (${duration(ms(next.at) - ms(hit.at))})` : "not resumed"}`];
    }),
  );
}

/** Extra prover rounds in the time that was left, from the notes deeperRound() in orchestrator/src/budget.ts writes. */
const deeperRounds = ({ runs }: Night) =>
  runs.flat().filter(({ event, state, note }) => event === "state_change" && state === "ATTACKING" && /^deeper round \d+:/.test(String(note))).length;

/** The stages whose Tirion calls the pipeline logs as "ai_call" events (orchestrator/src/tirion.ts onAiCall). */
const AI_STAGES = [
  ["SpecWriter", "Spec Writer"],
  ["Triage", "Triage"],
] as const;
const dollars = (usd: number) => `$${usd.toFixed(2)}`;

/**
 * Spec Writer and Triage calls from the "ai_call" events; the Shipper's from its ship records, as ship.ts runs on its own.
 * A log without any "ai_call" event comes from before they were logged, so those stages are not recorded.
 */
function aiUse({ ships, props, night }: Context): string[] {
  const ids = new Set(props.map((p) => p.id));
  const { start } = night;
  const events = night.runs.flat().filter(({ event }) => event === "ai_call");
  const stages = events.length === 0 ? [] : AI_STAGES.map(([stage, name]) => {
    const own = events.filter((event) => event.stage === stage);
    const priced = own.filter(({ cost_usd }) => typeof cost_usd === "number");
    return { name, calls: own.length, unpriced: own.length - priced.length, cost: priced.reduce((sum, { cost_usd }) => sum + Number(cost_usd), 0) };
  });
  const used = ships.filter((ship) => ids.has(ship.property) && ship.sessionIds.length > 0 && (!start || ms(ship.at) >= ms(start)));
  if (stages.length === 0 && used.length === 0) return [`- **AI calls:** ${MISSING}`, `- **Estimated AI cost:** ${MISSING}`];

  const priced = used.filter((ship) => ship.costUsd !== undefined);
  const shipper = { name: "Shipper", calls: used.reduce((sum, ship) => sum + ship.sessionIds.length, 0), cost: priced.reduce((sum, ship) => sum + (ship.costUsd ?? 0), 0) };
  const by = (name: string) => (name === "Triage" ? name : `the ${name}`);
  const missing = [...(stages.length === 0 ? AI_STAGES.map(([, name]) => name) : []), ...(used.length === 0 ? ["Shipper"] : [])];
  const calls = [...stages, ...(used.length > 0 ? [shipper] : [])].map(({ name, calls: n }) => `${num(n)} by ${by(name)}`);
  const costs = [
    ...stages.filter(({ calls: n, unpriced }) => n > unpriced),
    ...(priced.length > 0 ? [shipper] : []),
  ].map(({ name, cost }) => ({ name, cost }));
  const total = costs.reduce((sum, { cost }) => sum + cost, 0);
  const gaps = [
    ...stages.filter(({ unpriced }) => unpriced > 0).map(({ name, unpriced }) => `cost ${MISSING} for ${count(unpriced, `${name} call`)}`),
    ...(priced.length < used.length ? [`cost ${MISSING} for ${used.length - priced.length} of ${count(used.length, "rule")}`] : []),
  ];
  const cost = costs.length === 0
    ? MISSING
    : `${costs.map(({ name, cost: usd }) => `${dollars(usd)} for ${by(name)}`).join(", ")}${costs.length > 1 ? `, ${dollars(total)} in all` : ""} (covered by the plan, billed $0)${gaps.map((gap) => `; ${gap}`).join("")}`;
  return [
    `- **AI calls:** ${calls.join(", ")}${missing.length > 0 ? `; ${missing.join(" and ")} ${MISSING}` : ""}`,
    `- **Estimated AI cost:** ${cost}`,
  ];
}

/** Time the pipeline was running: the sum of its runs. */
const unattended = ({ runs }: Night) => runs.reduce((sum, run) => sum + ms(run[run.length - 1].at) - ms(run[0].at), 0);

function shiftLog(c: Context): string {
  const { runs, start } = c.night;
  const worked = unattended(c.night);
  const list = (label: string, items: string[], none: string) =>
    items.length > 0 ? [`- **${label}:** ${items.length}`, ...items.map((item) => `  - ${item}`)] : [`- **${label}:** ${none}`];
  const all = restarts(c.night);
  const byHand = all.filter((line) => line.startsWith("stopped with Ctrl+C"));
  return [
    `- **Hours unattended:** ${start ? `${duration(worked)} (time the pipeline was running, in ${count(runs.length, "run")})` : MISSING}`,
    ...list("Crashes recovered", all.filter((line) => !byHand.includes(line)), start ? "0" : MISSING),
    ...(byHand.length > 0 ? list("Restarts after Ctrl+C", byHand, "0") : []),
    `- **Deeper rounds:** ${start ? num(deeperRounds(c.night)) : MISSING}`,
    ...aiUse(c),
    ...list("Plan-limit pauses", planLimitPauses(c.night), start ? "0" : MISSING),
  ].join("\n");
}

/** The numbers a judge wants first, all from the same data as the sections below. */
function inOneMinute(c: Context): string {
  const shipped = withOutcome(c, "shipped");
  const planted = plantedIn(shipped);
  const { flagged, confirmed } = c.bugs;
  const known = c.knownBugs ?? [];
  const lines = [
    `${count(c.props.length, "rule")} written`,
    `${num(shipped.length)} ${shipped.length === 1 ? "test" : "tests"} merged (gate passed)`,
    planted.percent
      ? `${num(planted.killed)} of ${count(planted.total, "planted bug")} caught (${planted.percent})`
      : `planted bugs caught: ${shipped.length === 0 ? "none, no rule was shipped" : MISSING}`,
    `${num(confirmed.length)} of ${count(flagged.length, "flagged bug")} confirmed`,
    ...(known.length > 0 ? [`${num(known.filter((bug) => foundBy(c, bug).length > 0).length)} of ${count(known.length, "known bug")} found`] : []),
    c.inputs.text === MISSING ? `inputs tried: ${MISSING}` : `${c.inputs.text} ${c.inputs.total === 1 ? "input" : "inputs"} tried`,
    c.night.start ? `${duration(unattended(c.night))} unattended` : `hours unattended: ${MISSING}`,
  ];
  return ["> **In one minute**", ">", ...lines.map((line) => `> - ${line}`)].join("\n");
}

function closing(c: Context): string {
  const shipped = withOutcome(c, "shipped").length;
  const bugs = c.bugs.open.length;
  const done = [
    ...(c.inputs.total > 0 ? [`${c.inputs.text} ${c.inputs.total === 1 ? "input" : "inputs"} tried`] : []),
    ...(shipped > 0 ? [`${count(shipped, "rule")} turned into ${shipped === 1 ? "a test" : "tests"}`] : []),
    ...(bugs > 0 ? [`${count(bugs, "bug")} flagged`] : []),
  ];
  return done.length > 0 ? `☕ While you slept: ${done.join(", ")}. Good morning.` : "☕ Good morning.";
}

export function buildReport(input: ReportInput): string {
  const night = readNight(input.events, input.target.name);
  const c: Context = {
    ...input, night, status: statusOf(night.runs.at(-1)), holes: findHoles(input.props), inputs: inputsTried(input.props), bugs: sortBugs(input),
  };
  return `${[
    header(c),
    inOneMinute(c),
    headline(c),
    `## At a glance\n\n${atAGlance(c)}`,
    `## Bugs found\n\n${bugsFound(c)}`,
    ...(c.knownBugs?.length ? [`## Known bugs (benchmark)\n\n${knownBugs(c, c.knownBugs)}`] : []),
    `## What we can now vouch for\n\n${vouchedFor(c)}`,
    `## Coverage holes\n\n${coverageHoles(c)}`,
    `## What we couldn't verify, and why\n\n${notVerified(c)}`,
    `## Night shift log\n\n${shiftLog(c)}`,
    closing(c),
  ].join("\n\n")}\n`;
}

// --- Files -----------------------------------------------------------------

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

/** Every event in runs/<date>/events.jsonl, for all dates. */
function readEvents(runsDir: string): RunEvent[] {
  const files = readdirSync(runsDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .map((date) => join(runsDir, date, "events.jsonl"))
    .filter((file) => existsSync(file));
  return files.flatMap((file) =>
    readFileSync(file, "utf8").split(/\r?\n/).flatMap((line, index): RunEvent[] => {
      if (line.trim() === "") return [];
      try {
        return [JSON.parse(line) as RunEvent];
      } catch {
        console.error(`report: skipped line ${index + 1} of ${file}, which is not complete JSON`); // a kill can cut a line short
        return [];
      }
    }),
  );
}

function readShips(shipDir: string): ShipRecord[] {
  if (!existsSync(shipDir)) return [];
  return readdirSync(shipDir).filter((name) => name.endsWith(".json")).map((name) => readJson<ShipRecord>(join(shipDir, name)));
}

/** Triage's verdicts by property id. A missing file is left out: the report then uses the property's notes. */
function readVerdicts(root: string, props: Property[]): ReportInput["verdicts"] {
  const found: ReportInput["verdicts"] = {};
  for (const { id, verdict_path } of props) {
    if (!verdict_path) continue;
    const path = inside(join(root, ".np-work"), join(root, verdict_path));
    if (!existsSync(path)) continue;
    const verdict = readJson<Verdict>(path);
    if (verdict.verdict === "REAL_BUG") found[id] = verdict;
  }
  return found;
}

export type GhCall = (args: string[]) => string;

/**
 * The absolute path of gh: GH_BIN if set (it must be absolute), else the first gh in an absolute PATH folder.
 * Relative PATH entries such as "." are skipped, so a gh planted in the working folder is never run.
 */
export function ghPath(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  if (env.GH_BIN) {
    if (!isAbsolute(env.GH_BIN)) throw new Error("GH_BIN must be the absolute path of the gh executable");
    return env.GH_BIN;
  }
  const file = process.platform === "win32" ? "gh.exe" : "gh";
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(delimiter)) {
    if (dir && isAbsolute(dir) && exists(join(dir, file))) return join(dir, file);
  }
  throw new Error("gh was not found in an absolute PATH folder; set GH_BIN to its absolute path");
}

const runGh: GhCall = (args) => execFileSync(ghPath(), args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });

type IssueJson = { state?: string; stateReason?: string; labels?: { name: string }[]; comments?: { body?: string }[] };

/** The label "confirmed" confirms a bug; closing it as not planned dismisses it, for the reason in the last comment. */
export function reviewFromIssue(issue: IssueJson): Review | undefined {
  if (issue.labels?.some(({ name }) => name.toLowerCase() === "confirmed")) return { status: "confirmed" };
  if (issue.state !== "CLOSED" || issue.stateReason !== "NOT_PLANNED") return undefined;
  const comment = (issue.comments?.at(-1)?.body ?? "").replace(/\s+/g, " ").trim();
  return { status: "not a bug", reason: sentences(comment) || "closed as not planned, without a comment" };
}

/** Each bug issue's review from `gh issue view`. If gh fails, none is read, so every bug shows as awaiting review. */
export function readReviews(repo: string, numbers: number[], gh: GhCall = runGh): NonNullable<ReportInput["reviews"]> {
  const fork = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo)?.[1];
  const reviews: NonNullable<ReportInput["reviews"]> = {};
  if (!fork || numbers.length === 0) return reviews;
  try {
    for (const number of numbers) {
      const json = gh(["issue", "view", String(number), "--repo", fork, "--json", "state,stateReason,labels,comments"]);
      reviews[number] = reviewFromIssue(JSON.parse(json) as IssueJson);
    }
  } catch (error) {
    const why = error instanceof Error ? clean(error.message).split("\n")[0] : "unknown error";
    console.error(`report: could not read the bug reviews with gh, so every bug is shown as awaiting review: ${why}`);
    return {};
  }
  return reviews;
}

/** Writes the report of the target's latest night and returns its path. Paths are relative to `root`, the repo root. */
export async function writeReport(yamlPath: string, root = ".", gh: GhCall = runGh): Promise<string> {
  const { repo, knownBugs } = parseTargetYaml(readFileSync(inside(join(root, "targets"), resolve(root, yamlPath)), "utf8"));
  const name = basename(yamlPath).replace(/\.ya?ml$/, "");
  const runsDir = join(root, "runs");
  const statePath = join(runsDir, name, "state.json");
  if (!existsSync(statePath)) throw new Error(`no saved state for ${name}: ${statePath} does not exist. Run the pipeline on ${yamlPath} first.`);

  // Not a static import: outside orchestrator/ this file loads as CommonJS, and the store's package is ESM only.
  const { openState } = await import("../../orchestrator/src/state/store.js");
  const props = [...(await openState(statePath, name)).props.values()];
  const events = latestEvents(readEvents(runsDir), name);
  if (events.length === 0) throw new Error(`no run of ${name} found in ${join(runsDir, "<date>", "events.jsonl")}`);

  const ships = readShips(join(root, ".np-work", "ship"));
  const bugIssues = withOutcome({ props }, "bug").map((p) => issueNumber(issueUrl({ ships }, p))).filter((n) => n !== undefined);
  const reviews = readReviews(repo, [...new Set(bugIssues)], gh);
  const report = buildReport({ target: { name, repo }, props, events, ships, verdicts: readVerdicts(root, props), binsFirst: false, reviews, knownBugs });
  const path = join(root, "reports", `${stamp(new Date(events[0].at)).slice(0, 10)}-${name}.md`);
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(path, report);
  return path;
}

async function main(): Promise<void> {
  const yamlPath = process.argv[2];
  if (!yamlPath) throw new Error("Usage: npx tsx integrations/report/report.ts targets/<name>.yaml");
  console.log(`Wrote ${await writeReport(yamlPath)}`);
}

if (/[\\/]report\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((error: unknown) => {
    console.error(`report: ${error instanceof Error ? clean(error.message) : "unknown error"}`);
    process.exitCode = 1;
  });
}
