// Builds the morning report and writes it to reports/<date the night's first run started>-<name>.md.
//
//   npx tsx integrations/report/report.ts targets/<name>.yaml
//
// Run it from the repo root, after the pipeline has exited, or the report says the run stopped early.
// It only reads the saved state, the run logs, the ship records and Triage's verdicts.
//
// buildReport itself is pure: its caller reads the files and passes their contents in.
// Numbers come only from the input. What the input does not say is shown as "not recorded".

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Verdict } from "../../agents/triage/run.js";
import { stamp } from "../../orchestrator/src/log/log.js";
import type { Property, Target } from "../../orchestrator/src/state/store.js";
import { clean, inside, parseTargetYaml } from "../sonar/scout.js";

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

export type ReportInput = {
  target: Pick<Target, "name" | "repo">;
  props: Property[];
  events: RunEvent[];
  ships: ShipRecord[];
  verdicts: Record<string, BugVerdict>; // by property id
  binsFirst?: boolean; // whether the next run's Prover aims at untried bins first (--bins-first); default false
};

const MISSING = "not recorded";
const MAX_VALUE = 160; // characters shown of one failing argument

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

type Context = ReportInput & { night: Night; status: Status; holes: Hole[]; inputs: ReturnType<typeof inputsTried> };
type Hole = { property: Property; bin: string };

const shipOf = (c: Context, p: Property) => c.ships.find((ship) => ship.property === p.id);
const withOutcome = (c: Context, outcome: Outcome) => c.props.filter((p) => outcomeOf(p) === outcome);
const issueLink = (c: Context, p: Property) => link("issue", p.issue_url ?? shipOf(c, p)?.issue?.url) ?? "issue not filed yet";
// After shipping, the PR's URL is also at the end of the property's last note.
const prLink = (c: Context, p: Property) => link("PR", shipOf(c, p)?.pr?.url ?? /PR (?:merged|closed): (https:\S+)$/.exec(lastNote(p))?.[1]);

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

// Words that make "X is never Y" mean more than its opposite "X can be Y", such as a condition or a second claim.
const NOT_SIMPLE = /\b(?:never|not|no|nor|any|every|each|all|both|and|or|but|if|when|whenever|unless|once|while|until)\b|\. /i;

/** "hand" -> "hands" */
function thirdPerson(verb: string): string {
  if (verb === "be") return "is";
  if (verb === "have") return "has";
  if (/[^aeiou]y$/.test(verb)) return `${verb.slice(0, -1)}ies`;
  return /(?:s|x|z|ch|sh|o)$/.test(verb) ? `${verb}es` : `${verb}s`;
}

/**
 * What goes wrong when the rule breaks: from a simple "X is never Y" claim, or from Triage's
 * "<function> promises never to <do something>". Otherwise the claim is quoted.
 */
function whatGoesWrong(c: Context, p: Property): string {
  const text = plain(p.claim).replace(/\.$/, "");
  const name = p.target.split("::")[1];
  const [, subject, rest] = /^([^,;:]+?) (?:is|are) never ([^,;:]+)$/i.exec(text) ?? [];
  if (subject && !NOT_SIMPLE.test(`${subject} ${rest}`) && !subject.includes(name)) {
    // Lowercase "A price" and "Prices", but not "VAT".
    return `lets ${subject.replace(/^[A-Z](?=[a-z]*(?: |$))/, (letter) => letter.toLowerCase())} be ${rest}`;
  }
  const [, who, verb, what] = /^`?(\w+)`?(?:\(\))? promises never to ([a-z]+) ([^,;:.]+)[,;.]/.exec(explanationOf(p, c.verdicts[p.id])) ?? [];
  if (who === name && !verb.endsWith("ly") && !NOT_SIMPLE.test(what)) return `${thirdPerson(verb)} ${what}`;
  return `breaks the rule "${text}"`;
}

/** The bug headline is bold only up to the count; the others are bold as a whole. */
function headline(c: Context): string {
  const bugs = withOutcome(c, "bug");
  if (bugs.length === 0) return `**${headlineWithoutBugs(c)}**`;
  const named = bugs.slice(0, 2).map((p) => `\`${p.target.split("::")[1]}\` ${whatGoesWrong(c, p)} (${issueLink(c, p).replace("[issue #", "[#")})`);
  const parts = bugs.length > 2 ? [...named, `${num(bugs.length - 2)} more`] : named;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts[0];
  return `**${count(bugs.length, "real bug")} tonight:** ${list}.`;
}

function headlineWithoutBugs(c: Context): string {
  if (c.holes.length > 0) {
    const [{ property, bin }] = c.holes;
    const kinds = c.holes.length === 1 ? "1 kind of input was" : `${c.holes.length} kinds of input were`;
    return `No real bug was found, but ${kinds} never tried, starting with ${binWords(bin)} for ${functionName(property.target)}.`;
  }
  const unsure = withOutcome(c, "unsure").length;
  if (unsure > 0) return `${count(unsure, "rule")} broke, but Triage could not tell whether the code or the rule is wrong.`;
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
  const bugs = withOutcome(c, "bug");
  const notVerified = props.filter((p) => outcomeOf(p) in NOT_VERIFIED).length;
  const inProgress = props.length - shipped.length - bugs.length - notVerified;

  const { start } = night;
  const old = start ? props.filter((p) => p.history.every((entry) => ms(entry.at) < ms(start))).length : 0;
  return [
    table(
      ["", "Count", "Details"],
      [
        ["Functions checked", num(checked), Array.isArray(found) ? `of ${num(found.length)} found` : `number found ${MISSING}`],
        ["Rules written", num(props.length), ""],
        ["Shipped as tests", num(shipped.length), shipped.map((p) => prLink(c, p) ?? `PR ${MISSING}`).join(", ")],
        ["Real bugs", num(bugs.length), bugs.map((p) => issueLink(c, p)).join(", ")],
        ["Couldn't verify", num(notVerified), notVerified > 0 ? "details below" : ""],
        ...(inProgress > 0 ? [["Still in progress", num(inProgress), ""]] : []),
        ["Inputs tried", c.inputs.text, ""],
      ],
    ),
    ...(old > 0 ? ["", `${count(old, "rule")} did not change in this run; the results are from an earlier one.`] : []),
  ].join("\n");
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

/** The first sentence of Triage's explanation. */
function whyItMatters(p: Property, verdict: BugVerdict | undefined): string {
  const [first] = new Intl.Segmenter("en", { granularity: "sentence" }).segment(explanationOf(p, verdict));
  return first?.segment.trim() || MISSING;
}

function bugsFound(c: Context): string {
  const bugs = withOutcome(c, "bug").map((p) => {
    const verdict = c.verdicts[p.id];
    return [
      `### ${functionName(p.target)}`,
      "",
      `**Rule it breaks:** ${plain(p.claim)}`,
      "",
      failingInput(p, verdict),
      "",
      `**Why it matters:** ${whyItMatters(p, verdict)}`,
      "",
      `**Report:** ${issueLink(c, p)}`,
    ].join("\n");
  });
  return bugs.join("\n\n") || "None.";
}

function evidence(p: Property): string {
  const attack = attacksOf(p).at(-1);
  if (!attack) return MISSING;
  if (attack.state === "HELD" && /^proven\b.*CrossHair/i.test(attack.note)) return "proven (CrossHair, every path checked)";
  const tried = attack.inputs === undefined ? `no counterexample; number of inputs ${MISSING}` : `no counterexample in ${num(attack.inputs)} inputs`;
  return attack.state === "INCONCLUSIVE" ? `${tried}, but the round was inconclusive` : tried;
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

/** Only the ship records keep AI sessions and their cost. */
function aiUse({ ships, props, night }: Context): string[] {
  const ids = new Set(props.map((p) => p.id));
  const { start } = night;
  const used = ships.filter((ship) => ids.has(ship.property) && ship.sessionIds.length > 0 && (!start || ms(ship.at) >= ms(start)));
  if (used.length === 0) return [`- **AI calls:** ${MISSING}`, `- **Estimated AI cost:** ${MISSING}`];
  const calls = used.reduce((sum, ship) => sum + ship.sessionIds.length, 0);
  const priced = used.filter((ship) => ship.costUsd !== undefined);
  const cost = `$${priced.reduce((sum, ship) => sum + (ship.costUsd ?? 0), 0).toFixed(2)}`;
  const gaps = priced.length < used.length ? `; cost ${MISSING} for ${used.length - priced.length} of ${count(used.length, "rule")}` : "";
  return [
    `- **AI calls:** ${num(calls)} by the Shipper; Spec Writer and Triage ${MISSING}`,
    `- **Estimated AI cost:** ${priced.length > 0 ? `${cost} for the Shipper (covered by the plan, billed $0)${gaps}` : MISSING}`,
  ];
}

function shiftLog(c: Context): string {
  const { runs, start } = c.night;
  const worked = runs.reduce((sum, run) => sum + ms(run[run.length - 1].at) - ms(run[0].at), 0);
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

function closing(c: Context): string {
  const shipped = withOutcome(c, "shipped").length;
  const bugs = withOutcome(c, "bug").length;
  const done = [
    ...(c.inputs.total > 0 ? [`${c.inputs.text} ${c.inputs.total === 1 ? "input" : "inputs"} tried`] : []),
    ...(shipped > 0 ? [`${count(shipped, "rule")} turned into ${shipped === 1 ? "a test" : "tests"}`] : []),
    ...(bugs > 0 ? [`${count(bugs, "bug")} found`] : []),
  ];
  return done.length > 0 ? `☕ While you slept: ${done.join(", ")}. Good morning.` : "☕ Good morning.";
}

export function buildReport(input: ReportInput): string {
  const night = readNight(input.events, input.target.name);
  const c: Context = { ...input, night, status: statusOf(night.runs.at(-1)), holes: findHoles(input.props), inputs: inputsTried(input.props) };
  return `${[
    header(c),
    headline(c),
    `## At a glance\n\n${atAGlance(c)}`,
    `## Bugs found\n\n${bugsFound(c)}`,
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

/** Writes the report of the target's latest night and returns its path. Paths are relative to `root`, the repo root. */
export async function writeReport(yamlPath: string, root = "."): Promise<string> {
  const { repo } = parseTargetYaml(readFileSync(inside(join(root, "targets"), resolve(root, yamlPath)), "utf8"));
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
  const report = buildReport({ target: { name, repo }, props, events, ships, verdicts: readVerdicts(root, props), binsFirst: false });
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
