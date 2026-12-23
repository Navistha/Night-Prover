// Builds the morning report and writes it to reports/<date the night's first run started>-<name>.md,
// and with --html also to reports/<date>-<name>.html, a self-contained page from the same data.
//
//   npx tsx integrations/report/report.ts targets/<name>.yaml [--html] [--since YYYY-MM-DD]
//
// With --since, the report covers every run of the target that started on or after that date, not only the latest
// night, and is written to reports/<first date>-to-<last date>-<name>.md.
//
// Run it from the repo root, after the pipeline has exited, or the report says the run stopped early.
// The pipeline's Reporter stage writes the same report to runs/<name>/report.md (orchestrator/src/stages/reporter.ts).
// It only reads the saved state, the run logs, the ship records, Triage's verdicts, the target yaml (known_bugs)
// and, with `gh issue view`, how each bug's issue was reviewed.
//
// buildReport and buildHtml are pure: their caller reads the files and passes their contents in.
// Numbers come only from the input. What the input does not say is shown as "not recorded", or left out.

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
  since?: string; // YYYY-MM-DD: report every run of the target that started on or after this local date, not one night
};

const MISSING = "not recorded";
const MAX_VALUE = 160; // characters shown of one failing argument
const MAX_SENTENCES = 300; // characters of whole sentences shown from a review comment
const MAX_WRONG = 280; // characters of "What goes wrong", taken from Triage's explanation
const MAX_INPUT_LINE = 120; // a failing input longer than this on one line goes in a code block
const MAX_CELL = 120; // characters of outside text in a table cell outside a details block

// --- Text ------------------------------------------------------------------

/** Outside text on one line, unable to break a table or turn into HTML or a link. */
function plain(text: string): string {
  return text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|").replace(/<(?=[a-z/!?])/gi, "\\<").replaceAll("](", "]\\(");
}

/** plain(), shortened with "…" to fit a table cell; the full text is in the details block. */
function cell(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return plain(flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1).trimEnd()}…` : flat);
}

const num = (value: number) => value.toLocaleString("en-US");
const count = (value: number, noun: string) => `${num(value)} ${noun}${value === 1 ? "" : "s"}`;
const when = (at: string) => stamp(new Date(at)).slice(0, 16);
const ms = (at: string) => new Date(at).getTime();
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function duration(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function link(label: string, url: string | undefined): string | undefined {
  if (!url) return undefined;
  const number = /\/(\d+)$/.exec(url)?.[1];
  return /^https:\/\/[^\s()<>|]+$/.test(url) ? `[${label}${number ? ` #${number}` : ""}](${url})` : plain(url);
}

/** "`name` (path/file.py)" */
function functionName(target: string): string {
  const [file, name] = target.split("::");
  return `\`${name}\` (${file})`;
}

/** "`name`" */
const shortName = (target: string) => `\`${target.split("::")[1] ?? target}\``;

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

const sentencesOf = (text: string) => [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)].map(({ segment }) => segment);

/**
 * The first whole sentences of `text`, at most `max` characters and `most` sentences, never stopping inside a quote
 * or parenthesis. If even the first sentence is longer, its start up to a word boundary with nothing left open, and "...".
 */
function sentences(text: string, max = MAX_SENTENCES, most = Infinity): string {
  let taken = "";
  let kept = "";
  let used = 0;
  for (const segment of sentencesOf(text)) {
    taken += segment;
    if (taken.trim().length > max) break;
    if (!isClosed(taken)) continue; // a full stop inside a quote or parenthesis ends no sentence
    used += 1;
    if (used > most) break;
    kept = taken;
  }
  if (kept.trim()) return kept.trim();
  let words = "";
  let start = "";
  for (const word of text.split(" ")) {
    const next = words ? `${words} ${word}` : word;
    if (next.length > max - 3) break;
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

/** "proven" is only ever said of a CrossHair result. */
const isProven = (attack: Attack | undefined) => attack?.state === "HELD" && /^proven\b.*CrossHair/i.test(attack.note);
/** The notes deeperRound() in orchestrator/src/budget.ts writes. */
const DEEPER = /^deeper round \d+:/;

function inputsTried(props: Property[]): { total: number; text: string } {
  const attacks = props.flatMap(attacksOf);
  const counted = attacks.filter((attack) => attack.inputs !== undefined);
  if (attacks.length > 0 && counted.length === 0) return { total: 0, text: MISSING };
  const total = counted.reduce((sum, attack) => sum + (attack.inputs ?? 0), 0);
  return { total, text: counted.length < attacks.length ? `at least ${num(total)}` : num(total) };
}

/** The outcomes that end a rule without a bug or a vouch. Vacuous rules are listed apart, as thrown away. */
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

/** The rules that passed the vacuity check: the planted-bug catch rate is theirs. */
const passedVacuity = (props: Property[]) => props.filter((p) => p.history.some(({ state }) => state.toUpperCase() === "VACUITY_CHECKED"));

/** Planted bugs caught, summed over `rules`; `rules` in the result counts those that have the numbers. */
function plantedIn(rules: Property[]): Planted & { rules: number; percent?: string } {
  const known = rules.map(plantedOf).filter((planted) => planted !== undefined);
  const killed = known.reduce((sum, planted) => sum + planted.killed, 0);
  const total = known.reduce((sum, planted) => sum + planted.total, 0);
  // Rounded down, so a rule set that missed one planted bug never shows 100%.
  return { killed, total, rules: known.length, percent: total > 0 ? `${Math.floor((killed * 100) / total)}%` : undefined };
}

const caughtText = ({ killed, total, percent }: Planted & { percent?: string }) =>
  `${num(killed)} of ${count(total, "planted bug")} caught (${percent})`;

// --- Raw errors in plain words ---------------------------------------------
// The raw text stays in the PR or issue, the ship record and the run log. Unknown errors are not copied here either.

function crashInWords(error: string): string {
  if (/plan usage limit/i.test(error)) return "Claude's plan usage limit was reached";
  if (/^tirion timed out/i.test(error)) return "Tirion ran out of time";
  if (/^tirion exited/i.test(error)) return "Tirion failed";
  const worker = /^worker (\w+) exited/.exec(error)?.[1];
  return worker ? `the ${worker} worker failed to run` : "unexpected error, see run.log";
}

/** The Python module an error names as missing: "No module named 'x'" (also lowercase or unquoted, as ImportError writes it). */
const missingModule = (text: string) => /No module named '?([\w.]+)/i.exec(text)?.[1];

const missingPackage = (note: string) => (/^the prover failed twice: /.test(note) ? missingModule(note) : undefined);

/** Why a prover round was inconclusive, from the notes orchestrator/src/stages/prover.ts writes, without its numbers. */
function inconclusiveReason(note: string): string {
  const failed = /^the prover failed twice: (.*)$/.exec(note)?.[1];
  if (failed !== undefined) {
    const missing = missingPackage(note);
    if (missing) return `couldn't run: the target needs the '${missing}' package`;
    if (/^(?:ImportError|ModuleNotFoundError)\b/.test(failed)) return "couldn't run: the target's code could not be imported";
    return /timed out/.test(failed) ? "couldn't run: the Prover got stuck and ran out of time" : "couldn't run: the Prover hit an unexpected error";
  }
  const seconds = /^timed out after (\d+)s/.exec(note)?.[1];
  if (seconds) return `the Prover ran out of time after ${seconds} seconds`;
  if (note.startsWith("Unsatisfiable")) return "the Prover could not generate any input that fits the rule";
  if (note.startsWith("Flaky")) return "the same input gave different results";
  if (note.startsWith("FailedHealthCheck")) return "generating fitting inputs was too slow";
  return "the Prover stopped without a clear answer";
}

function inconclusiveInWords({ note, inputs }: Attack): string {
  const reason = inconclusiveReason(note);
  return inputs && !reason.startsWith("couldn't run") ? `${reason}; no counterexample in ${num(inputs)} inputs` : reason;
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

/** What the vacuity check found for a vacuous rule: "vacuous: killed 0 of 6 mutants of release" (workers/vacuity). */
function caughtNone(p: Property): string {
  const total = /killed 0 of (\d+) mutants/.exec(lastNote(p))?.[1];
  if (total === "0") return "no bug could be planted in its function, so we can't tell whether it can fail";
  return total ? `caught 0 of ${count(Number(total), "planted bug")}` : "caught none of the planted bugs";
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

const localDate = (at: string) => stamp(new Date(at)).slice(0, 10);

/** Whether `since` is a real date written YYYY-MM-DD. */
export function isDate(since: string): boolean {
  const time = new Date(`${since}T00:00:00Z`).getTime(); // NaN for a date like 2026-13-01
  return /^\d{4}-\d{2}-\d{2}$/.test(since) && !Number.isNaN(time) && new Date(time).toISOString().startsWith(since);
}

/** The events of every run of the target that started on or after the local date `since` (--since). */
export function eventsSince(events: RunEvent[], target: string, since: string): RunEvent[] {
  return runsOf(events, target).filter(([first]) => first.event === "run_start" && localDate(first.at) >= since).flat();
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

// --- Context ---------------------------------------------------------------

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

function context(input: ReportInput): Context {
  const events = input.since ? eventsSince(input.events, input.target.name, input.since) : input.events;
  const night = readNight(events, input.target.name);
  return {
    ...input, night, status: statusOf(night.runs.at(-1)), holes: findHoles(input.props), inputs: inputsTried(input.props), bugs: sortBugs(input),
  };
}

/** Time the pipeline was running: the sum of its runs. */
const unattended = ({ runs }: Night) => runs.reduce((sum, run) => sum + ms(run[run.length - 1].at) - ms(run[0].at), 0);

// --- Header, headline and the numbers --------------------------------------

/** "2026-12-19" for one night; "2026-12-18 → 2026-12-20" with --since. */
function dates({ night, since }: Context): string {
  const { start, end } = night;
  if (!start || !end) return `date ${MISSING}`;
  return since ? `${localDate(start)} → ${localDate(end)}` : localDate(start);
}

/** With --since, "3 runs, 2026-12-18 → 2026-12-20". */
const runsLine = (c: Context) => (c.since && c.night.start ? `${count(c.night.runs.length, "run")}, ${dates(c)}` : undefined);

function header(c: Context): string {
  const { target, night, status } = c;
  const { start, end } = night;
  const runs = runsLine(c);
  return [
    `# Night Prover · Morning report · ${dates(c)}`,
    "",
    `- **Target:** ${plain(target.repo)}`,
    ...(runs ? [`- **Runs:** ${runs}`] : []),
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
    .map(([target, rules]) => `${shortName(target)}${rules.length > 1 ? ` ×${rules.length}` : ""}`);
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

/** One number of "In one minute": a line in Markdown, a big figure with a label in HTML. */
type Figure = { value: string; label: string; line: string };

/** The numbers a reader wants first, all from the same data as the sections below. */
function figures(c: Context): Figure[] {
  const shipped = withOutcome(c, "shipped").length;
  const passed = passedVacuity(c.props);
  const rate = plantedIn(passed);
  const { flagged, confirmed } = c.bugs;
  const known = c.knownBugs ?? [];
  const found = known.filter((bug) => foundBy(c, bug).length > 0).length;
  const inputs = c.inputs.text === MISSING ? undefined : c.inputs.text;
  const hours = c.night.start ? duration(unattended(c.night)) : undefined;
  const noRate = passed.length === 0 ? "none, no rule passed the vacuity check" : MISSING;
  return [
    { value: num(c.props.length), label: c.props.length === 1 ? "rule written" : "rules written", line: `${count(c.props.length, "rule")} written` },
    { value: num(shipped), label: `${shipped === 1 ? "test" : "tests"} merged (gate passed)`, line: `${num(shipped)} ${shipped === 1 ? "test" : "tests"} merged (gate passed)` },
    rate.percent
      ? { value: rate.percent, label: `planted bugs caught (${num(rate.killed)} of ${num(rate.total)})`, line: caughtText(rate) }
      : { value: "—", label: "planted bugs caught", line: `planted bugs caught: ${noRate}` },
    {
      value: num(confirmed.length),
      label: `confirmed ${confirmed.length === 1 ? "bug" : "bugs"} (of ${num(flagged.length)} flagged)`,
      line: flagged.length === 0 ? "no bugs flagged" : `${num(confirmed.length)} of ${count(flagged.length, "flagged bug")} confirmed`,
    },
    ...(known.length > 0 ? [{ value: `${num(found)} of ${num(known.length)}`, label: "known bugs found", line: `${num(found)} of ${count(known.length, "known bug")} found` }] : []),
    { value: inputs ?? "—", label: "inputs tried", line: inputs ? `${inputs} ${c.inputs.total === 1 ? "input" : "inputs"} tried` : `inputs tried: ${MISSING}` },
    { value: hours ?? "—", label: "unattended", line: hours ? `${hours} unattended` : `hours unattended: ${MISSING}` },
  ];
}

function inOneMinute(c: Context): string {
  return ["> **In one minute**", ">", `> ${headline(c)}`, ">", ...figures(c).map(({ line }) => `> - ${line}`)].join("\n");
}

// --- What each agent did ------------------------------------------------------

const AGENTS = [
  ["Scout", "Ranks the target's functions by Sonar measures and git churn"],
  ["Spec Writer", "Writes rules (properties) from each function's code and docstring"],
  ["Prover", "Tries to break each rule with Hypothesis, and proves it with CrossHair where it can"],
  ["Triage", "Decides whether a broken rule is a real bug or a bad rule"],
  ["Vacuity", "Plants bugs with mutmut to check that each rule can fail"],
  ["Shipper", "Turns rules into pytest PRs and real bugs into issues"],
  ["Reporter", "Writes this report from the saved state and the logs"],
] as const;

type AgentRow = { agent: string; did: string; output: string };

/** Numbers only. A part whose number is not in the data is left out; a row with none left shows "—". */
function agentRows(c: Context): AgentRow[] {
  const { props } = c;
  const parts = (...items: (string | false | undefined)[]) => items.filter((item): item is string => Boolean(item));
  const picked = new Set(props.map((p) => p.target)).size;

  // The pipeline logs the ranked functions as "functions_found", or, on a resume, with its "skip".
  const scoutEvent = c.night.runs.flat().findLast(({ stage, functions }) => stage === "Scout" && Array.isArray(functions));
  const found = (scoutEvent?.functions as unknown[] | undefined)?.filter((name): name is string => typeof name === "string");
  const scout = parts(
    props.length > 0 ? `${count(picked, "function")} picked${found ? ` (of ${num(found.length)} found)` : ""}` : found && `${count(found.length, "function")} found`,
    found && found.length > 0 && `top: ${found.slice(0, 3).map(shortName).join(", ")}`,
  ).join(", ");

  const { start } = c.night;
  const reused = start ? props.filter((p) => p.history.length > 0 && ms(p.history[0].at) < ms(start)).length : 0;
  const spec = props.length > 0 ? `${count(props.length, "rule")} for ${count(picked, "function")}${reused > 0 ? ` (${num(reused)} reused from earlier runs)` : ""}` : "";

  const rounds = props.flatMap(attacksOf);
  const deeper = props.flatMap((p) => p.history).filter(({ state, note }) => state.toUpperCase() === "ATTACKING" && DEEPER.test(note)).length;
  const finals = props.map((p) => attacksOf(p).at(-1)).filter((attack) => attack !== undefined);
  const final = (state: string) => num(finals.filter((attack) => attack.state === state).length);
  const proven = finals.filter(isProven).length;
  const prover = rounds.length === 0 ? "" : parts(
    `${count(rounds.length, "round")} (${num(deeper)} deeper)${c.inputs.text === MISSING ? "" : `, ${c.inputs.text} inputs tried`}`,
    `${final("HELD")} held · ${final("BROKEN")} broken · ${final("INCONCLUSIVE")} inconclusive`,
    proven > 0 && `${num(proven)} proven by CrossHair`,
  ).join("; ");

  const rewritten = props.reduce((sum, p) => sum + p.history.filter(({ note }) => note.startsWith("rewritten by triage")).length, 0);
  const broke = rounds.some(({ state }) => state === "BROKEN") || c.bugs.flagged.length > 0;
  let triage = "";
  if (broke) triage = `${count(c.bugs.flagged.length, "real bug")} · ${count(rewritten, "bad rule")} (rewritten) · ${num(withOutcome(c, "unsure").length)} unsure`;
  else if (rounds.length > 0) triage = "no rule broke, so there was nothing to decide";

  const passed = passedVacuity(props);
  const vacuous = withOutcome(c, "vacuous").length;
  const flaky = withOutcome(c, "flaky").length;
  const checked = passed.length + vacuous + flaky;
  const rate = plantedIn(passed);
  const vacuity = checked === 0 ? "" : [
    `${count(checked, "rule")} checked: ${num(passed.length)} passed · ${num(vacuous)} vacuous (thrown away)${flaky > 0 ? ` · ${num(flaky)} flaky` : ""}`,
    ...(rate.percent ? [caughtText(rate)] : []),
  ].join("; ");

  const prs = props.filter((p) => prUrl(c, p)).length;
  const issues = c.bugs.flagged.filter((p) => issueUrl(c, p)).length;
  const shipper = prs + issues === 0 ? "" : [
    `${count(prs, "test PR")} opened · ${num(withOutcome(c, "shipped").length)} merged (gate passed) · ${num(withOutcome(c, "gate").length)} gate failed`,
    `${count(issues, "issue")} filed`,
  ].join("; ");

  const outputs: Record<string, string> = {
    Scout: scout, "Spec Writer": spec, Prover: prover, Triage: triage, Vacuity: vacuity, Shipper: shipper, Reporter: "this report",
  };
  return AGENTS.map(([agent, did]) => ({ agent, did, output: outputs[agent] || "—" }));
}

// --- Sections ----------------------------------------------------------------
// Each section is built once as blocks, then written as Markdown (buildReport) or as HTML (buildHtml).
// Text in blocks is Markdown of the few kinds this file writes: `code`, **bold**, [links](https://...) and plain()'s escapes.

type Pill = "confirmed" | "awaiting review" | "dismissed";
type ListItem = string | { text: string; sub: string[] };
type Block =
  | { kind: "p"; text: string }
  | { kind: "list"; items: ListItem[]; pill?: Pill }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; lines: string[] }
  | { kind: "details"; summary: string; blocks: Block[] }
  | { kind: "card"; title: string; pill: Pill; fields: [label: string, value: string | Block][] };
type Section = { title: string; blocks: Block[] };

const para = (text: string): Block => ({ kind: "p", text });

/** "`f`", "all `f`", or "`f`, `g`, `h` and 2 more": the functions of a group of rules. */
function functionsOf(rules: Property[]): string {
  const names = [...byFunction(rules).keys()].map(shortName);
  if (names.length === 1) return rules.length > 1 ? `all ${names[0]}` : names[0];
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${num(names.length - 3)} more` : names.join(", ");
}

/** A known bug on `file.py::name` is found by a bug on that function or on a method of that class; on `file.py`, by any bug in the file. */
const covers = (known: string, target: string) =>
  known.includes("::") ? target === known || target.startsWith(`${known}.`) : target.startsWith(`${known}::`);
const foundBy = (c: Context, known: KnownBug) => c.bugs.open.filter((p) => covers(known.function, p.target));

function knownBugs(c: Context, known: KnownBug[]): Block[] {
  const rows = known.map((bug) => {
    const found = foundBy(c, bug);
    const where = bug.function.includes("::") ? functionName(bug.function) : `\`${plain(bug.function)}\``;
    return [cell(bug.description), where, found.length > 0 ? `found: ${found.map((p) => issueLink(c, p)).join(", ")}` : "missed"];
  });
  const found = known.filter((bug) => foundBy(c, bug).length > 0).length;
  return [
    para(`Found ${num(found)} of ${count(known.length, "known bug")} without being shown them.`),
    { kind: "table", head: ["Known bug", "Function", "Result"], rows },
    para("A known bug counts as found when a bug was flagged on its function and not dismissed after review."),
  ];
}

/** `name=value, name=value` on one line, or one per line in a code block when that line would be too long. */
function failingInput(p: Property, verdict: BugVerdict | undefined): string | Block {
  const input = verdict?.failing_input ?? p.counterexample?.input;
  if (!input) return MISSING;
  const pairs = Object.entries(input).map(([name, value]) => {
    const text = (JSON.stringify(value) ?? String(value)).replaceAll("`", "'");
    return `${name}=${text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}... (shortened)` : text}`;
  });
  const line = pairs.join(", ");
  return line.length > MAX_INPUT_LINE ? { kind: "code", lines: pairs } : `\`${line}\``;
}

/** Triage's explanation, which is also in the note if the verdict file is gone. */
function explanationOf(p: Property, verdict: BugVerdict | undefined): string {
  const note = lastNote(p).startsWith("REAL_BUG:") ? lastNote(p).slice("REAL_BUG:".length).split("; issue filed: ")[0] : "";
  return plain(verdict?.explanation ?? note);
}

// A sentence that says what the function does wrong.
const POINTS_AT_FAULT = /\b(?:never returns|returns|raises|instead of|but the function|forever|hangs|infinite(?:ly)?|drops|dropped|lost|re-enters)\b|->/i;
// A sentence that only says what the docs promise; it can say "returns" without saying what goes wrong.
const DOCSTRING_STYLE = /\b(?:promises?|documents?|documented|docstring|is supposed to|should|says)\b/i;

/**
 * Whether `text` can start a sentence: a capital, a digit or code; a lowercase word only if it is a name from the
 * code (the function, an argument, or an identifier with "_" or a call). A quote mark or another lowercase word
 * means it is the rest of a sentence that was cut too early, say after "e.g.".
 */
function startsSentence(text: string, names: Set<string>): boolean {
  const start = text.trimStart();
  if (/^[A-Z0-9`]/.test(start)) return true;
  const word = /^\w+/.exec(start)?.[0];
  if (!word) return false; // a quote mark, a parenthesis, punctuation
  return names.has(word) || word.includes("_") || start.startsWith(`${word}(`);
}

/** The explanation's sentences, never split inside a quote or parenthesis, nor before a lowercase continuation. */
function wholeSentences(text: string, names: Set<string>): string[] {
  const out: string[] = [];
  for (const segment of sentencesOf(text)) {
    const last = out.length - 1;
    if (last >= 0 && (!isClosed(out[last]) || !startsSentence(segment, names))) out[last] += segment;
    else out.push(segment);
  }
  return out.map((sentence) => sentence.trim()).filter(Boolean);
}

/** Whether `sentence` names `value` as a whole token: "101" is in "for 101%" but not in "1010". No regex, so no backtracking. */
function mentions(sentence: string, value: string): boolean {
  const isWord = (char: string | undefined) => char !== undefined && /\w/.test(char);
  for (let at = sentence.indexOf(value); at >= 0; at = sentence.indexOf(value, at + 1)) {
    const before = sentence[at - 1];
    if (!isWord(before) && before !== "." && !isWord(sentence[at + value.length])) return true;
  }
  return false;
}

const valuesOf = (input: Record<string, unknown>) =>
  Object.values(input).flatMap((value) => {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return text.trim() && text.length <= 60 ? [text] : [];
  });

/**
 * One or two whole sentences of Triage's explanation, at most MAX_WRONG characters, starting at the first that says
 * what goes wrong ("returns", "raises", "forever", ...) and is not docstring-style, then any that says it, else the
 * first that names the failing input's values, else the first.
 */
function whatGoesWrong(p: Property, verdict: BugVerdict | undefined): string {
  const input = verdict?.failing_input ?? p.counterexample?.input ?? {};
  const names = new Set([...(p.target.split("::")[1] ?? "").split("."), ...Object.keys(input)].filter(Boolean));
  const all = wholeSentences(explanationOf(p, verdict), names);
  const usable = all.flatMap((sentence, index) => (startsSentence(sentence, names) && isClosed(sentence) ? [index] : []));
  const values = valuesOf(input);
  const pick = usable.find((index) => POINTS_AT_FAULT.test(all[index]) && !DOCSTRING_STYLE.test(all[index]))
    ?? usable.find((index) => POINTS_AT_FAULT.test(all[index]))
    ?? usable.find((index) => values.some((value) => mentions(all[index], value)))
    ?? usable[0];
  if (pick === undefined) return MISSING;
  const first = all[pick];
  if (first.length > MAX_WRONG) return sentences(first, MAX_WRONG, 1) || MISSING;
  const both = usable.includes(pick + 1) ? `${first} ${all[pick + 1]}` : "";
  return both && both.length <= MAX_WRONG ? both : first;
}

/** One card per bug, with the bugs of a function together. Bugs a review dismissed are only listed at the end. */
function bugsFound(c: Context): Block[] {
  const cards = [...byFunction(c.bugs.open).values()].flat().map((p): Block => {
    const verdict = c.verdicts[p.id];
    return {
      kind: "card",
      title: functionName(p.target),
      pill: reviewOf(c, p)?.status === "confirmed" ? "confirmed" : "awaiting review",
      fields: [
        ["Rule", plain(p.claim)],
        ["Failing input", failingInput(p, verdict)],
        ["What goes wrong", whatGoesWrong(p, verdict)],
        ["Issue", issueLink(c, p)],
      ],
    };
  });
  const { dismissed } = c.bugs;
  const reasonOf = (p: Property) => {
    const review = reviewOf(c, p);
    return review?.status === "not a bug" ? plain(review.reason) : MISSING;
  };
  return [
    ...(cards.length > 0 ? cards : [para("None.")]),
    ...(dismissed.length > 0
      ? [
        para(`**Dismissed after review (${dismissed.length})**`),
        { kind: "list" as const, pill: "dismissed" as const, items: dismissed.map((p) => `${functionName(p.target)}, "${plain(p.claim)}": ${reasonOf(p)}`) },
      ]
      : []),
  ];
}

function evidence(p: Property): string {
  const attack = attacksOf(p).at(-1);
  if (!attack) return MISSING;
  const planted = plantedOf(p);
  const caught = planted ? ` · caught ${num(planted.killed)} of ${count(planted.total, "planted bug")}` : "";
  if (isProven(attack)) return `proven (CrossHair, every path checked)${caught}`;
  const tried = attack.inputs === undefined ? `no counterexample; number of inputs ${MISSING}` : `no counterexample in ${num(attack.inputs)} inputs`;
  return `${attack.state === "INCONCLUSIVE" ? `${tried}, but the round was inconclusive` : tried}${caught}`;
}

function pullRequest(c: Context, p: Property): string {
  const ship = shipOf(c, p);
  const pr = prLink(c, p);
  if (!pr) return "—";
  const gates = { OK: "gate passed", ERROR: "gate failed", NO_RESULT: "no gate result yet" };
  const noted = lastNote(p).startsWith("quality gate passed") ? gates.OK : `gate result ${MISSING}`;
  return `${pr}, ${ship?.gate ? gates[ship.gate.status] : noted}`;
}

/** "PR #21–#25", or "PR #15–#60 (40 of them)" when other PRs lie between; a single PR is linked. */
function prRange(c: Context, rules: Property[]): string {
  const numbers = [...new Set(rules.map((p) => Number(/\/pull\/(\d+)$/.exec(prUrl(c, p) ?? "")?.[1])).filter((n) => n > 0))].sort((a, b) => a - b);
  const [low, high] = [numbers[0], numbers.at(-1)];
  if (numbers.length === 1) return prLink(c, rules.find((p) => prUrl(c, p)?.endsWith(`/pull/${low}`))!) ?? `PR #${low}`;
  if (high === undefined) return "";
  return `PR #${low}–#${high}${high - low + 1 > numbers.length ? ` (${num(numbers.length)} of them)` : ""}`;
}

function testsOf(c: Context, rules: Property[]): string {
  const without = rules.filter((p) => !/\/pull\/\d+$/.test(prUrl(c, p) ?? "")).length;
  if (without === rules.length) return "not shipped yet";
  return [prRange(c, rules), without > 0 ? `${num(without)} not shipped yet` : ""].filter(Boolean).join("; ");
}

/** One row per function, then every rule in a closed details block. */
function vouchedFor(c: Context): Block[] {
  const vouched = c.props.filter(isVouchedFor);
  if (vouched.length === 0) return [para("Nothing yet.")];
  const rows = [...byFunction(vouched)].map(([target, rules]) => {
    const proven = rules.filter((p) => isProven(attacksOf(p).at(-1))).length;
    const planted = plantedIn(rules);
    return [
      functionName(target),
      `${num(rules.length)}${proven > 0 ? ` (${num(proven)} proven)` : ""}`,
      inputsTried(rules).text,
      planted.percent ? `${num(planted.killed)} of ${num(planted.total)} (${planted.percent})` : MISSING,
      testsOf(c, rules),
    ];
  });
  const detail = vouched.map((p) => [functionName(p.target), plain(p.claim), evidence(p), pullRequest(c, p)]);
  return [
    { kind: "table", head: ["Function", "Rules", "Inputs tried", "Planted bugs caught", "Tests"], rows },
    { kind: "details", summary: `All ${count(vouched.length, "rule")}, one per line`, blocks: [{ kind: "table", head: ["Function", "Rule", "Evidence", "Pull request"], rows: detail }] },
  ];
}

function thrownAway(c: Context): Block[] {
  const vacuous = withOutcome(c, "vacuous");
  if (vacuous.length === 0) return [para("None.")];
  return [
    { kind: "list", items: vacuous.map((p) => `${functionName(p.target)}, "${plain(p.claim)}": ${caughtNone(p)}`) },
    para("A rule that can't fail proves nothing, so it isn't shipped."),
  ];
}

const STOPPED: Record<string, string> = {
  PROPOSED: "before the Prover tried this rule",
  ATTACKING: "in the middle of the Prover's round",
  BROKEN: "after the rule broke, before Triage looked at why",
};

/** Why one rule could not be verified, with its own numbers. */
function whyNotVerified(c: Context, p: Property): string {
  const note = lastNote(p);
  const pr = prLink(c, p);
  switch (outcomeOf(p)) {
    case "inconclusive": {
      const attack = attacksOf(p).at(-1);
      return `${attack ? inconclusiveInWords(attack) : MISSING}${pr ? ` (${pullRequest(c, p)})` : ""}`;
    }
    case "vacuous":
      return caughtNone(p);
    case "flaky": {
      const [, failed, reruns] = /failed (\d+) of (\d+) reruns/.exec(note) ?? [];
      return `its test failed ${failed ? `${failed} of ${reruns}` : "some"} reruns although the code had not changed`;
    }
    case "gate":
      return `${gateInWords(gateConditions(c, p))} (${pr ?? `PR ${MISSING}`}, closed)`;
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

const gateConditions = (c: Context, p: Property) =>
  shipOf(c, p)?.gate?.failedConditions ?? lastNote(p).replace(/^sonar gate failed: /, "").replace(/; PR closed: .*$/, "").split("; ");

/** The reason a group of rules shares, without the numbers of each. */
function groupReason(c: Context, p: Property): string {
  switch (outcomeOf(p)) {
    case "inconclusive": {
      const note = attacksOf(p).at(-1)?.note ?? "";
      const missing = missingPackage(note);
      return missing ? `the '${missing}' package isn't installed in the test environment` : inconclusiveReason(note);
    }
    case "flaky":
      return "its test gave different results on reruns of unchanged code";
    case "gate": {
      const words = gateInWords(gateConditions(c, p));
      return words.startsWith("Sonar") ? words : `Sonar's quality gate failed: ${words}`;
    }
    case "unsure":
      return "Triage couldn't tell whether the code or the rule is wrong";
    case "rewriteLimit":
      return "the rule was still wrong after Triage's rewrites";
    default:
      return whyNotVerified(c, p);
  }
}

const ORDER: Outcome[] = ["inconclusive", "flaky", "gate", "unsure", "rewriteLimit", "otherRejected", "held", "unfinished"];

/** The top-level module a rule's error says is missing, from its last note or its last prover round. */
const moduleOf = (p: Property) => (missingModule(lastNote(p)) ?? missingModule(attacksOf(p).at(-1)?.note ?? ""))?.split(".")[0];
const MODULE_KEY = "\u0000module:"; // a group key no reason in words can start with

const missingModuleLine = (module: string, rules: Property[]) =>
  `**Missing module \`${module}\`** in the test environment (${count(rules.length, "rule")}, ${functionsOf(rules)}). ` +
  `Not a bug in the code or the rule. Fix: install ${module} in the run's Python environment (.np-work/venv: pip install ${module}) ` +
  "and remove it from the target's stubs if it's stubbed. These rules can then be checked for real.";

/** One plain-English line per reason, then every rule in a closed details block. */
function notVerified(c: Context): Block[] {
  if (c.props.length === 0) return [para("No rules were written, so there was nothing to verify.")];
  const open = c.props
    .filter((p) => !isVouchedFor(p) && !["bug", "vacuous"].includes(outcomeOf(p)))
    .sort((a, b) => ORDER.indexOf(outcomeOf(a)) - ORDER.indexOf(outcomeOf(b)));
  const rewritten = c.props.filter((p) => p.rewrites > 0).length;
  const note = rewritten > 0 ? [para(`Rules Triage rewrote because the rule itself was wrong: ${rewritten} (each is counted by how it ended).`)] : [];
  if (open.length === 0) return [para("Nothing: every rule we wrote got a clear answer."), ...note];
  const groups = new Map<string, Property[]>();
  for (const p of open) {
    const module = moduleOf(p);
    const key = module ? `${MODULE_KEY}${module}` : groupReason(c, p);
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const line = ([key, rules]: [string, Property[]]) =>
    key.startsWith(MODULE_KEY) ? missingModuleLine(key.slice(MODULE_KEY.length), rules) : `${capital(key)} (${count(rules.length, "rule")}, ${functionsOf(rules)})`;
  return [
    { kind: "list", items: [...groups].map(line) },
    {
      kind: "details",
      summary: `All ${count(open.length, "rule")}, one per line`,
      blocks: [{ kind: "list", items: open.map((p) => `${functionName(p.target)}, "${plain(p.claim)}": ${whyNotVerified(c, p)}`) }],
    },
    ...note,
  ];
}

function coverageHoles({ holes, props, binsFirst = false }: Context): Block[] {
  if (holes.length === 0) {
    const unmeasured = props.filter((p) => Object.keys(p.bins_hit ?? {}).length === 0).length;
    if (unmeasured === props.length) return [para(`Input coverage: ${MISSING}.`)];
    if (unmeasured > 0) return [para(`None found, but input coverage is ${MISSING} for ${unmeasured} of ${count(props.length, "rule")}.`)];
    return [para("None: every kind of input we named was tried at least once.")];
  }
  const bins = new Map<string, Set<string>>();
  for (const { property, bin } of holes) bins.set(property.target, (bins.get(property.target) ?? new Set()).add(binWords(bin)));
  const passed = holes.every(({ property }) => attacksOf(property).at(-1)?.state === "HELD");
  const untested = passed
    ? "The rules passed, but never on these kinds of input, so treat those cases as untested."
    : "The rules were never tried on these kinds of input, so treat those cases as untested.";
  return [
    { kind: "list", items: [...bins].map(([target, names]) => `${functionName(target)}: never tried ${[...names].join(", ")}`) },
    para(binsFirst ? "Tomorrow night the Prover aims at these first." : untested),
  ];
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

/** Extra prover rounds in the time that was left. */
const deeperRounds = ({ runs }: Night) =>
  runs.flat().filter(({ event, state, note }) => event === "state_change" && state === "ATTACKING" && DEEPER.test(String(note))).length;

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
  if (stages.length === 0 && used.length === 0) return [`**AI calls:** ${MISSING}`, `**Estimated AI cost:** ${MISSING}`];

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
    `**AI calls:** ${calls.join(", ")}${missing.length > 0 ? `; ${missing.join(" and ")} ${MISSING}` : ""}`,
    `**Estimated AI cost:** ${cost}`,
  ];
}

function shiftLog(c: Context): Block[] {
  const { runs, start } = c.night;
  const list = (label: string, items: string[], none: string): ListItem[] =>
    items.length > 0 ? [{ text: `**${label}:** ${items.length}`, sub: items }] : [`**${label}:** ${none}`];
  const all = restarts(c.night);
  const byHand = all.filter((line) => line.startsWith("stopped with Ctrl+C"));
  return [{
    kind: "list",
    items: [
      `**Hours unattended:** ${start ? `${duration(unattended(c.night))} (time the pipeline was running, in ${count(runs.length, "run")})` : MISSING}`,
      ...list("Crashes recovered", all.filter((line) => !byHand.includes(line)), start ? "0" : MISSING),
      ...(byHand.length > 0 ? list("Restarts after Ctrl+C", byHand, "0") : []),
      `**Deeper rounds:** ${start ? num(deeperRounds(c.night)) : MISSING}`,
      ...aiUse(c),
      ...list("Plan-limit pauses", planLimitPauses(c.night), start ? "0" : MISSING),
    ],
  }];
}

/** "1 bug confirmed (1 awaiting review)": the greeting's and the closing line's bug wording. */
const bugWords = ({ bugs }: Context) => `${count(bugs.confirmed.length, "bug")} confirmed (${num(bugs.awaiting.length)} awaiting review)`;

function closing(c: Context): string {
  const shipped = withOutcome(c, "shipped").length;
  const done = [
    ...(c.inputs.total > 0 ? [`${c.inputs.text} ${c.inputs.total === 1 ? "input" : "inputs"} tried`] : []),
    ...(shipped > 0 ? [`${count(shipped, "rule")} turned into ${shipped === 1 ? "a test" : "tests"}`] : []),
    ...(c.bugs.open.length > 0 ? [bugWords(c)] : []),
  ];
  return done.length > 0 ? `☕ While you slept: ${done.join(", ")}. Have a good day.` : "☕ Have a good day.";
}

/** The first line under the header, with the same numbers as "In one minute". */
function greeting(c: Context): string {
  const shipped = withOutcome(c, "shipped").length;
  const inputs = c.inputs.text === MISSING ? `inputs tried (number ${MISSING})` : `${c.inputs.text} ${c.inputs.total === 1 ? "input" : "inputs"} tried`;
  const tests = `${count(shipped, "rule")} turned into ${shipped === 1 ? "a test" : "tests"}`;
  return `☀️ Good morning. While you slept: ${inputs}, ${tests}, ${bugWords(c)}.`;
}

/** Every section after "In one minute", in order. */
function sections(c: Context): Section[] {
  const agents = agentRows(c);
  return [
    { title: "What each agent did", blocks: [{ kind: "table", head: ["Agent", "What it did", "Output"], rows: agents.map(({ agent, did, output }) => [agent, did, output]) }] },
    ...(c.knownBugs?.length ? [{ title: "Known bugs (benchmark)", blocks: knownBugs(c, c.knownBugs) }] : []),
    { title: "Bugs found", blocks: bugsFound(c) },
    { title: "What we can now vouch for", blocks: vouchedFor(c) },
    { title: "Rules we threw away", blocks: thrownAway(c) },
    { title: "What we couldn't verify, and why", blocks: notVerified(c) },
    { title: "Coverage holes", blocks: coverageHoles(c) },
    { title: "Night shift log", blocks: shiftLog(c) },
  ];
}

// --- Markdown ------------------------------------------------------------------

const indent = (text: string) => text.split("\n").map((line) => (line ? `  ${line}` : line)).join("\n");

function blockMd(block: Block): string {
  switch (block.kind) {
    case "p":
      return block.text;
    case "list":
      return block.items.map((item) => (typeof item === "string" ? `- ${item}` : [`- ${item.text}`, ...item.sub.map((sub) => `  - ${sub}`)].join("\n"))).join("\n");
    case "table":
      return table(block.head, block.rows);
    case "code":
      return ["```text", ...block.lines, "```"].join("\n");
    case "details":
      return [`<details><summary>${plain(block.summary)}</summary>`, ...block.blocks.map(blockMd), "</details>"].join("\n\n");
    case "card": {
      const fields = block.fields.map(([label, value]) => (typeof value === "string" ? `- **${label}:** ${value}` : `- **${label}:**\n\n${indent(blockMd(value))}\n`));
      return [`### ${block.title} · ${block.pill}`, "", ...fields].join("\n");
    }
  }
}

export function buildReport(input: ReportInput): string {
  const c = context(input);
  const body = sections(c).map(({ title, blocks }) => [`## ${title}`, ...blocks.map(blockMd)].join("\n\n"));
  return `${[header(c), greeting(c), inOneMinute(c), ...body, closing(c)].join("\n\n")}\n`;
}

// --- HTML ----------------------------------------------------------------------
// One self-contained page: inline CSS, no scripts, fonts or images, and no links but GitHub and SonarCloud ones.

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
/** Only links to GitHub and SonarCloud become links in the page; any other URL stays text. */
const isSafeLink = (url: string) => /^https:\/\/(?:github\.com|sonarcloud\.io)\/[^\s"'<>`]*$/.test(url);
const ESCAPES = ["\\|", "\\<", "]\\("]; // what plain() writes

/** The Markdown of a block's text as HTML. */
function inlineHtml(text: string): string {
  let html = "";
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const code = /^`([^`]+)`/.exec(rest);
    const anchor = /^\[([^\]]*)\]\((https:\/\/[^\s()<>|]+)\)/.exec(rest);
    const bold = /^\*\*([^*]+)\*\*/.exec(rest);
    const escaped = ESCAPES.find((escape) => rest.startsWith(escape));
    let used = 1;
    if (code) {
      html += `<code>${escapeHtml(code[1])}</code>`;
      used = code[0].length;
    } else if (anchor) {
      const [all, label, url] = anchor;
      html += isSafeLink(url) ? `<a href="${escapeHtml(url)}">${inlineHtml(label)}</a>` : `${inlineHtml(label)} (${escapeHtml(url)})`;
      used = all.length;
    } else if (bold) {
      html += `<strong>${inlineHtml(bold[1])}</strong>`;
      used = bold[0].length;
    } else if (escaped) {
      html += escapeHtml(escaped.replace("\\", ""));
      used = escaped.length;
    } else {
      html += escapeHtml(text[i]);
    }
    i += used;
  }
  return html;
}

const PILLS: Record<Pill, string> = { confirmed: "ok", "awaiting review": "wait", dismissed: "off" };
const pillHtml = (pill: Pill) => `<span class="pill ${PILLS[pill]}">${pill}</span>`;

function blockHtml(block: Block): string {
  switch (block.kind) {
    case "p":
      return `<p>${inlineHtml(block.text)}</p>`;
    case "list": {
      const items = block.items.map((item) => {
        const [text, sub] = typeof item === "string" ? [item, []] : [item.text, item.sub];
        const nested = sub.length > 0 ? `<ul>${sub.map((line) => `<li>${inlineHtml(line)}</li>`).join("")}</ul>` : "";
        return `<li>${block.pill ? `${pillHtml(block.pill)} ` : ""}${inlineHtml(text)}${nested}</li>`;
      });
      return `<ul>${items.join("")}</ul>`;
    }
    case "table": {
      const head = block.head.map((label) => `<th>${inlineHtml(label)}</th>`).join("");
      const rows = block.rows.map((row) => `<tr>${row.map((value) => `<td>${inlineHtml(value)}</td>`).join("")}</tr>`).join("\n");
      return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>\n${rows}\n</tbody></table></div>`;
    }
    case "code":
      return `<pre><code>${escapeHtml(block.lines.join("\n"))}</code></pre>`;
    case "details":
      return `<details><summary>${escapeHtml(block.summary)}</summary>${block.blocks.map(blockHtml).join("\n")}</details>`;
    case "card": {
      const fields = block.fields.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${typeof value === "string" ? inlineHtml(value) : blockHtml(value)}</dd>`);
      return `<article class="card"><h3>${inlineHtml(block.title)} ${pillHtml(block.pill)}</h3><dl>${fields.join("")}</dl></article>`;
    }
  }
}

// A calm dark-on-light palette with one accent colour. Readable on a phone; printed, details blocks stay collapsed.
const CSS = `
:root{--ink:#1f2328;--muted:#59636e;--line:#d8dee4;--bg:#f6f6f3;--card:#fff;--accent:#1f6f8b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:62rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.9rem;margin:.1rem 0 .3rem}
h2{font-size:1.25rem;margin:2.2rem 0 .8rem;padding-bottom:.3rem;border-bottom:2px solid var(--line)}
h3{font-size:1.05rem;margin:0 0 .6rem}
a{color:var(--accent)}
code{font:.9em ui-monospace,SFMono-Regular,Consolas,monospace;background:#eef1f3;padding:.05em .3em;border-radius:4px;overflow-wrap:anywhere}
pre{background:#eef1f3;padding:.7rem;border-radius:6px;overflow-x:auto;margin:0}
pre code{background:none;padding:0}
.kicker{margin:0;color:var(--accent);font-weight:600;letter-spacing:.05em;text-transform:uppercase;font-size:.8rem}
.meta{color:var(--muted);margin:0}
.summary{background:var(--card);border:1px solid var(--line);border-top:4px solid var(--accent);border-radius:10px;padding:1rem 1.2rem;margin-top:1.2rem}
.summary h2{border:0;margin:0 0 .3rem;padding:0;font-size:.9rem;color:var(--muted);text-transform:uppercase;letter-spacing:.05em}
.headline{font-size:1.1rem;margin:.2rem 0 1rem}
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.9rem}
.fig b{display:block;font-size:1.9rem;line-height:1.15;color:var(--accent)}
.fig span{color:var(--muted);font-size:.88rem}
.pipeline{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.7rem}
.pipeline li{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.6rem .7rem;position:relative;font-size:.85rem}
.pipeline b{display:block;color:var(--accent);font-size:.95rem}
@media (min-width:64rem){.pipeline{grid-template-columns:repeat(7,1fr)}.pipeline li:not(:last-child)::after{content:"→";position:absolute;right:-.62rem;top:.5rem;color:var(--muted)}}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1rem 1.2rem;margin:0 0 .9rem}
.card dl{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1rem;margin:0}
.card dt{color:var(--muted);font-weight:600}
.card dd{margin:0;min-width:0}
@media (max-width:36rem){.card dl{grid-template-columns:1fr}.card dd{margin-bottom:.4rem}}
.pill{display:inline-block;font-size:.75rem;font-weight:600;padding:.1rem .55rem;border-radius:999px;vertical-align:middle}
.pill.ok{background:#dafbe1;color:#116329}
.pill.wait{background:#fff1c2;color:#7d4e00}
.pill.off{background:#eaeef2;color:#424a53}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;background:var(--card);font-size:.92rem}
th,td{border:1px solid var(--line);padding:.4rem .6rem;text-align:left;vertical-align:top}
th{background:#f0f2f4}
details{margin:.8rem 0}
summary{cursor:pointer;color:var(--accent);font-weight:600}
ul{padding-left:1.3rem}
li{margin:.2rem 0}
footer{margin-top:2.5rem;color:var(--muted)}
.greeting{font-size:1.15rem;margin:1rem 0 0}
@media print{@page{margin:18mm 16mm}body{background:#fff;font-size:11pt}main{max-width:none;padding:0}.summary,.card,.pipeline li,tr{break-inside:avoid;page-break-inside:avoid}details>:not(summary){display:none!important}details::details-content{display:none!important}summary{color:inherit}a{color:inherit}}
`;

/** The report as one self-contained HTML page, from the same data and sections as buildReport. */
export function buildHtml(input: ReportInput): string {
  const c = context(input);
  const { start, end } = c.night;
  const date = dates(c);
  const runs = runsLine(c);
  const repo = isSafeLink(c.target.repo) ? `<a href="${escapeHtml(c.target.repo)}">${escapeHtml(c.target.repo.replace(/^https:\/\//, ""))}</a>` : escapeHtml(c.target.repo);
  const meta = [
    `Target ${repo}`,
    ...(runs ? [escapeHtml(runs)] : []),
    escapeHtml(start && end ? `${when(start)} → ${when(end)} (${duration(ms(end) - ms(start))})` : `run ${MISSING}`),
    escapeHtml(`${c.status.kind}${c.status.why ? ` (${c.status.why})` : ""}`),
  ];
  const [agents, ...rest] = sections(c);
  const figs = figures(c).map(({ value, label }) => `<div class="fig"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`);
  const steps = agentRows(c).map(({ agent, output }) => `<li><b>${escapeHtml(agent)}</b>${inlineHtml(output)}</li>`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`Night Prover · Morning report · ${date} · ${c.target.name}`)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header><p class="kicker">Night Prover · Morning report</p><h1>${escapeHtml(date)}</h1><p class="meta">${meta.join(" · ")}</p></header>
<p class="greeting">${escapeHtml(greeting(c))}</p>
<section class="summary"><h2>In one minute</h2><p class="headline">${inlineHtml(headline(c))}</p><div class="figs">${figs.join("")}</div></section>
<section><h2>${escapeHtml(agents.title)}</h2><ol class="pipeline">${steps.join("")}</ol></section>
${rest.map(({ title, blocks }) => `<section><h2>${escapeHtml(title)}</h2>\n${blocks.map(blockHtml).join("\n")}\n</section>`).join("\n")}
<footer><p>${inlineHtml(closing(c))}</p></footer>
</main>
</body>
</html>
`;
}

// --- Files -----------------------------------------------------------------

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

/** The run log folders: runs/<date>/ as the pipeline writes them, and committed copies such as runs/<date>-quant-assistant-run5/. */
const RUN_FOLDER = /^\d{4}-\d{2}-\d{2}(?:-[\w.-]+)?$/;

/**
 * Every event in runs/<date...>/events.jsonl, oldest first. A run can be both in runs/<date>/ and in its committed copy,
 * so a line seen in more than one file (the same raw JSON, line endings aside) is kept once.
 */
function readEvents(runsDir: string): RunEvent[] {
  const files = readdirSync(runsDir)
    .filter((name) => RUN_FOLDER.test(name))
    .sort()
    .map((folder) => join(runsDir, folder, "events.jsonl"))
    .filter((file) => existsSync(file));
  const seen = new Set<string>();
  const events = files.flatMap((file) =>
    readFileSync(file, "utf8").split(/\r?\n/).flatMap((raw, index): RunEvent[] => {
      const line = raw.trim();
      if (line === "" || seen.has(line)) return [];
      try {
        const event = JSON.parse(line) as RunEvent;
        seen.add(line);
        return [event];
      } catch {
        console.error(`report: skipped line ${index + 1} of ${file}, which is not complete JSON`); // a kill can cut a line short
        return [];
      }
    }),
  );
  return events.sort((a, b) => ms(a.at) - ms(b.at)); // stable: events with the same time keep their file order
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

/**
 * Everything the report of the target's latest night is built from, read from the files. Paths are relative to `root`,
 * the repo root. The report CLI and the pipeline's Reporter stage both use it, so their reports are the same.
 * With `since` (YYYY-MM-DD), every run of the target that started on or after that date instead.
 */
export async function reportInput(yamlPath: string, root = ".", gh: GhCall = runGh, since?: string): Promise<ReportInput> {
  if (since !== undefined && !isDate(since)) throw new Error(`--since needs a date written YYYY-MM-DD, not ${since}`);
  const { repo, knownBugs } = parseTargetYaml(readFileSync(inside(join(root, "targets"), resolve(root, yamlPath)), "utf8"));
  const name = basename(yamlPath).replace(/\.ya?ml$/, "");
  const runsDir = join(root, "runs");
  const statePath = join(runsDir, name, "state.json");
  if (!existsSync(statePath)) throw new Error(`no saved state for ${name}: ${statePath} does not exist. Run the pipeline on ${yamlPath} first.`);

  // Not a static import: outside orchestrator/ this file loads as CommonJS, and the store's package is ESM only.
  const { openState } = await import("../../orchestrator/src/state/store.js");
  const props = [...(await openState(statePath, name)).props.values()];
  const events = since ? eventsSince(readEvents(runsDir), name, since) : latestEvents(readEvents(runsDir), name);
  const which = since ? ` that started on or after ${since}` : "";
  if (events.length === 0) throw new Error(`no run of ${name}${which} found in ${join(runsDir, "<date>", "events.jsonl")}`);

  const ships = readShips(join(root, ".np-work", "ship"));
  const bugIssues = withOutcome({ props }, "bug").map((p) => issueNumber(issueUrl({ ships }, p))).filter((n) => n !== undefined);
  const reviews = readReviews(repo, [...new Set(bugIssues)], gh);
  return { target: { name, repo }, props, events, ships, verdicts: readVerdicts(root, props), binsFirst: false, reviews, knownBugs, ...(since ? { since } : {}) };
}

/**
 * Writes the report of the target's latest night to reports/<date>-<target>.md, or with `since` the report of all runs
 * since then to reports/<first date>-to-<last date>-<target>.md; with `html` also its HTML page. Returns the Markdown path.
 */
export async function writeReport(
  yamlPath: string,
  root = ".",
  gh: GhCall = runGh,
  { html = false, since }: { html?: boolean; since?: string } = {},
): Promise<string> {
  const input = await reportInput(yamlPath, root, gh, since);
  const first = localDate(input.events[0].at);
  const dated = since ? `${first}-to-${localDate(input.events.reduce((last, { at }) => (ms(at) > ms(last) ? at : last), input.events[0].at))}` : first;
  const base = join(root, "reports", `${dated}-${input.target.name}`);
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(`${base}.md`, buildReport(input));
  if (html) writeFileSync(`${base}.html`, buildHtml(input));
  return `${base}.md`;
}

const USAGE = "Usage: npx tsx integrations/report/report.ts targets/<name>.yaml [--html] [--since YYYY-MM-DD]";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const html = args.includes("--html");
  const at = args.indexOf("--since");
  const since = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && (since === undefined || !isDate(since))) throw new Error(USAGE);
  const paths = args.filter((arg, index) => arg !== "--html" && (at < 0 || (index !== at && index !== at + 1)));
  if (paths.length !== 1 || paths[0].startsWith("-")) throw new Error(USAGE);
  const path = await writeReport(paths[0], ".", runGh, { html, since });
  console.log(`Wrote ${path}${html ? ` and ${path.replace(/\.md$/, ".html")}` : ""}`);
}

if (/[\\/]report\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((error: unknown) => {
    console.error(`report: ${error instanceof Error ? clean(error.message) : "unknown error"}`);
    process.exitCode = 1;
  });
}
