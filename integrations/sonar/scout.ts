// Ranks the Python functions of a target repo by how much they need testing.
//
//   npx tsx integrations/sonar/scout.ts targets/<target>.yaml
//
// include/exclude entries are a folder (strategy/), a file (rag/ingest.py) or
// one function (rag/ingest.py::chunk_text, or file.py::Class.method).
//
// Needs SONAR_TOKEN in the environment. The token is only ever sent to
// SonarCloud: it is never printed, and it is removed from git's environment.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { SpecInput } from "../../agents/spec_writer/run.js";

const SONAR_API = "https://sonarcloud.io/api";
const WORK_DIR = ".np-work";
const TARGETS_DIR = "targets";
const PAGE_SIZE = 500;
const SONAR_RESULT_LIMIT = 10_000;
const COGNITIVE_COMPLEXITY_RULE = "python:S3776";

// Score = up to 50 points for complexity, 30 for issues, 20 for churn.
// Each part is value / (value + half), so `half` is the value earning half the points.
const WEIGHTS = {
  complexity: { points: 50, half: 15 },
  issues: { points: 30, half: 5 },
  churn: { points: 20, half: 100 },
};
const SEVERITY_WEIGHT: Record<string, number> = {
  BLOCKER: 10,
  CRITICAL: 5,
  MAJOR: 3,
  MINOR: 1,
  INFO: 0,
};

export interface Target {
  repo: string;
  organization: string;
  projectKey: string;
  include: string[];
  exclude: string[];
  pythonPath: string; // the folder the code is imported from, such as src; "." is the repo root
  knownBugs?: KnownBug[]; // known_bugs: bugs we know are there, for the report's benchmark; never shown to the agents
}

/** One entry of known_bugs in the target yaml: `- { function: path/file.py::name, description: "..." }`. */
export type KnownBug = { function: string; description: string };

export interface RankedFunction {
  target: string;
  score: number;
  reasons: string[];
}

interface Issue {
  rule: string;
  severity: string;
  message: string;
  line?: number;
}

interface Churn {
  commits: number;
  added: number;
  deleted: number;
}

export interface PythonFunction {
  name: string;
  start: number; // first decorator, or the def line
  defLine: number;
  end: number;
  branches: number;
}

type Measures = Map<string, number>;

// --- Untrusted text and paths ----------------------------------------------

/** Makes outside text safe to print: line breaks and other control characters become a space. */
export function clean(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
}

/** The path with links followed. Parts that do not exist yet are kept as they are. */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

/** Resolves a path, and refuses it unless it is inside `root`, also after following links. */
export function inside(root: string, path: string): string {
  const base = resolve(root);
  const full = resolve(path);
  if (!full.startsWith(base + sep) || !realPath(full).startsWith(realPath(base) + sep)) {
    throw new Error(`${path} must be inside ${root}/`);
  }
  return full;
}

function dropTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

// --- Target yaml -----------------------------------------------------------

function parseScalar(raw: string): string {
  const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(raw);
  return quoted ? quoted[2] : raw.replace(/(^|\s)#.*$/, "").trim();
}

/** `{ key: value, key: "quoted, value" }` on one line, as known_bugs items are written. */
function parseFlowMap(raw: string, key: string): Record<string, string> {
  const inner = /^\{(.*)\}$/.exec(raw.trim())?.[1];
  if (inner === undefined) throw new Error(`"${key}" items must look like { function: path/file.py::name, description: "..." }: ${raw}`);
  const parts: string[] = [];
  let part = "";
  let quote: string | undefined;
  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      parts.push(part);
      part = "";
      continue;
    }
    part += char;
  }
  parts.push(part);
  const map: Record<string, string> = {};
  for (const field of parts.filter((text) => text.trim() !== "")) {
    const [, name, value] = /^\s*([A-Za-z_]\w*)\s*:\s(.*)$/.exec(field) ?? [];
    if (!name) throw new Error(`"${key}" items must be "name: value" pairs: ${raw}`);
    map[name] = parseScalar(value.trim());
  }
  return map;
}

/** Parses the subset of yaml that targets use: `key: value` and `key:` + `- item` lists. */
export function parseTargetYaml(text: string): Target {
  const values = new Map<string, string | string[]>();
  let openKey: string | undefined;
  text.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(#.*)?$/.test(line) || line.trim() === "---") return;
    // One \s, not \s+: it would overlap with the dot and backtrack. The extra spaces are trimmed below.
    const item = /^\s*-\s(.+)$/.exec(line);
    const pair = /^([A-Za-z_][\w-]*):(?:\s(.*))?$/.exec(line);
    if (item && openKey) {
      const list = values.get(openKey);
      if (Array.isArray(list)) list.push(parseScalar(item[1].trimStart()));
    } else if (pair) {
      const value = parseScalar((pair[2] ?? "").trimStart());
      const isList = value === "" || value === "[]";
      values.set(pair[1], isList ? [] : value);
      openKey = value === "" ? pair[1] : undefined;
    } else {
      throw new Error(`Unsupported yaml on line ${index + 1}: ${line.trim()}`);
    }
  });

  const text_ = (key: string): string => {
    const value = values.get(key);
    if (typeof value !== "string") throw new Error(`Target yaml needs a value for "${key}"`);
    return value;
  };
  const paths = (key: string): string[] => {
    const value = values.get(key) ?? [];
    if (!Array.isArray(value)) throw new Error(`"${key}" in the target yaml must be a list`);
    return value.map((path) => {
      if (/[*?[\]]/.test(path)) throw new Error(`"${key}" takes plain paths, not globs: ${path}`);
      if (path.includes("::") && !/^[^:]+\.py::\w+(\.\w+)*$/.test(path)) {
        throw new Error(`"${key}" functions must look like path/file.py::function or path/file.py::Class.method: ${path}`);
      }
      return dropTrailingSlashes(path.replaceAll("\\", "/").replace(/^\.\//, ""));
    });
  };
  const paths_ = (key: string): string[] => {
    const value = values.get(key) ?? [];
    if (!Array.isArray(value)) throw new Error(`"${key}" in the target yaml must be a list`);
    return value;
  };
  const folder = values.has("python_path") ? text_("python_path") : ".";
  const pythonPath = folder === "." ? folder : dropTrailingSlashes(folder.replace(/^\.\//, ""));
  if (pythonPath !== "." && !pythonPath.split("/").every((part) => /^[\w.-]+$/.test(part) && !/^\.+$/.test(part))) {
    throw new Error(`"python_path" in the target yaml must be a folder inside the repo, like src: ${folder}`);
  }
  const knownBugs = paths_("known_bugs").map((item): KnownBug => {
    const { function: fn, description } = parseFlowMap(item, "known_bugs");
    if (!fn || !/^[^:\s]+\.py(?:::\w+(?:\.\w+)*)?$/.test(fn)) {
      throw new Error(`"known_bugs" needs a function like path/file.py::name (or a file, path/file.py): ${item}`);
    }
    if (!description?.trim()) throw new Error(`"known_bugs" needs a description: ${item}`);
    return { function: fn, description: description.trim() };
  });
  return {
    ...(knownBugs.length > 0 ? { knownBugs } : {}),
    pythonPath,
    repo: text_("repo"),
    organization: text_("sonar_organization"),
    projectKey: text_("sonar_project_key"),
    include: paths("include"),
    exclude: paths("exclude"),
  };
}

/**
 * Exclude wins over include; an empty include list allows everything.
 * Without `fn`, tells whether any function of the file could be allowed.
 */
export function isAllowed(path: string, target: Pick<Target, "include" | "exclude">, fn?: string): boolean {
  const under = (root: string) => root === "" || root === "." || path === root || path.startsWith(`${root}/`);
  const names = (entry: string) => fn !== undefined && entry === `${path}::${fn}`;
  const namesSome = (entry: string) => fn === undefined && entry.startsWith(`${path}::`);
  const included =
    target.include.length === 0 || target.include.some((entry) => under(entry) || names(entry) || namesSome(entry));
  return included && !target.exclude.some((entry) => under(entry) || names(entry));
}

// --- Git -------------------------------------------------------------------

export function git(args: string[], cwd?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.SONAR_TOKEN;
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

/** Where the clone of a repo belongs, whether or not it exists yet. */
function clonePath(repo: string): string {
  if (!/^(https:\/\/|ssh:\/\/|git@)/.test(repo)) {
    throw new Error("repo must be an https or ssh git URL");
  }
  const name = dropTrailingSlashes(repo).replace(/\.git$/, "").split(/[/:]/).pop() ?? "";
  if (!/^[A-Za-z0-9._-]+$/.test(name) || /^\.+$/.test(name)) {
    throw new Error("Cannot work out a repo name from the repo URL");
  }

  const dir = join(WORK_DIR, name);
  inside(WORK_DIR, dir);
  return dir;
}

export function syncClone(repo: string): string {
  const dir = clonePath(repo);
  if (!existsSync(dir)) {
    mkdirSync(WORK_DIR, { recursive: true });
    console.error(`Cloning into ${dir}`);
    git(["clone", "--quiet", "--", repo, dir]);
    return dir;
  }
  // Without its own .git, git would act on the repo that contains .np-work.
  if (!existsSync(join(dir, ".git"))) {
    throw new Error(`${dir} exists but is not a git clone; move it away and run again`);
  }
  if (git(["config", "--get", "remote.origin.url"], dir).trim() !== repo) {
    throw new Error(`${dir} is a clone of a different repo; move it away and run again`);
  }
  console.error(`Updating ${dir}`);
  git(["pull", "--quiet", "--ff-only"], dir);
  return dir;
}

function readChurn(cloneDir: string): Map<string, Churn> {
  const log = git(
    ["-c", "core.quotepath=off", "log", "--since=30.days", "--numstat", "--no-renames", "--format="],
    cloneDir,
  );
  const churn = new Map<string, Churn>();
  for (const line of log.split(/\r?\n/)) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    const entry = churn.get(match[3]) ?? { commits: 0, added: 0, deleted: 0 };
    entry.commits += 1;
    entry.added += Number(match[1]) || 0; // "-" marks a binary file
    entry.deleted += Number(match[2]) || 0;
    churn.set(match[3], entry);
  }
  return churn;
}

// --- SonarCloud ------------------------------------------------------------

interface Paging {
  total: number;
}

async function sonarPages<T extends object>(
  endpoint: string,
  params: Record<string, string>,
  token: string,
  pagingOf: (page: T) => Paging,
): Promise<T[]> {
  const pages: T[] = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({ ...params, ps: String(PAGE_SIZE), p: String(page) });
    const response = await fetch(`${SONAR_API}/${endpoint}?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const hint = response.status === 401 ? " (check that SONAR_TOKEN is valid)" : "";
      throw new Error(`SonarCloud ${endpoint} answered HTTP ${response.status}${hint}`);
    }
    const body = (await response.json()) as T;
    pages.push(body);
    const { total } = pagingOf(body);
    if (page * PAGE_SIZE >= total) return pages;
    if ((page + 1) * PAGE_SIZE > SONAR_RESULT_LIMIT) {
      console.error(`Warning: ${endpoint} has ${clean(String(total))} results; SonarCloud only serves the first ${SONAR_RESULT_LIMIT}`);
      return pages;
    }
  }
}

async function fetchMeasures(target: Target, token: string): Promise<Map<string, Measures>> {
  interface Page {
    paging: Paging;
    components: { path?: string; measures?: { metric: string; value?: string }[] }[];
  }
  const pages = await sonarPages<Page>(
    "measures/component_tree",
    {
      component: target.projectKey,
      metricKeys: "cognitive_complexity,complexity,coverage,ncloc",
      qualifiers: "FIL",
    },
    token,
    (page) => page.paging,
  );
  const files = new Map<string, Measures>();
  for (const component of pages.flatMap((page) => page.components)) {
    if (!component.path) continue;
    const measures: Measures = new Map();
    for (const { metric, value } of component.measures ?? []) {
      if (value !== undefined) measures.set(metric, Number(value));
    }
    files.set(component.path, measures);
  }
  return files;
}

async function fetchIssues(target: Target, token: string): Promise<Map<string, Issue[]>> {
  interface Page {
    paging: Paging;
    issues: (Issue & { component: string })[];
  }
  const pages = await sonarPages<Page>(
    "issues/search",
    { organization: target.organization, componentKeys: target.projectKey, resolved: "false" },
    token,
    (page) => page.paging,
  );
  const files = new Map<string, Issue[]>();
  const prefix = `${target.projectKey}:`;
  for (const issue of pages.flatMap((page) => page.issues)) {
    if (!issue.component.startsWith(prefix)) continue;
    const path = issue.component.slice(prefix.length);
    files.set(path, [...(files.get(path) ?? []), issue]);
  }
  return files;
}

// --- Python functions ------------------------------------------------------

interface SourceLine {
  code: string; // the line with strings and comments blanked out
  continued: boolean; // starts inside a string, a bracket or after a backslash
}

function blankStringsAndComments(source: string): SourceLine[] {
  let quote = "";
  let depth = 0;
  let backslash = false;
  return source.split(/\r?\n/).map((line) => {
    const continued = quote !== "" || depth > 0 || backslash;
    backslash = false;
    let code = "";
    for (let i = 0; i < line.length; ) {
      const char = line[i];
      if (quote) {
        if (char === "\\") {
          i += 2;
        } else if (line.startsWith(quote, i)) {
          i += quote.length;
          quote = "";
          code += '"';
        } else {
          i += 1;
        }
        continue;
      }
      if (char === "#") break;
      if (char === '"' || char === "'") {
        quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
        i += quote.length;
        code += '"';
        continue;
      }
      if ("([{".includes(char)) depth += 1;
      if (")]}".includes(char)) depth = Math.max(0, depth - 1);
      if (char === "\\" && i === line.length - 1) backslash = true;
      code += char;
      i += 1;
    }
    // Only triple-quoted strings, or a trailing backslash, carry over to the next line.
    if (quote.length === 1 && !line.endsWith("\\")) quote = "";
    return { code, continued };
  });
}

/**
 * Finds top-level functions and methods (named `Class.method`). A function
 * nested in another one counts as part of it, since tests cannot reach it.
 */
export function findFunctions(source: string): PythonFunction[] {
  const found: PythonFunction[] = [];
  const scopes: { indent: number; name: string; fn?: PythonFunction }[] = [];
  let decoratorLine: number | undefined;

  blankStringsAndComments(source).forEach(({ code, continued }, index) => {
    const lineNumber = index + 1;
    const hasCode = code.trim() !== "";
    if (hasCode && !continued) {
      const indent = code.length - code.trimStart().length;
      while (scopes.length > 0 && scopes[scopes.length - 1].indent >= indent) scopes.pop();
      const insideFunction = scopes.some((scope) => scope.fn);
      const def = /^\s*(?:async\s+)?def\s+(\w+)\s*[([]/.exec(code);
      const cls = /^\s*class\s+(\w+)/.exec(code);
      if (/^\s*@/.test(code)) {
        decoratorLine ??= lineNumber;
      } else {
        if (def && !insideFunction) {
          const name = [...scopes.map((scope) => scope.name), def[1]].join(".");
          const fn = { name, start: decoratorLine ?? lineNumber, defLine: lineNumber, end: lineNumber, branches: 0 };
          found.push(fn);
          scopes.push({ indent, name: def[1], fn });
        } else if (cls && !insideFunction) {
          scopes.push({ indent, name: cls[1] });
        }
        decoratorLine = undefined;
      }
    }
    const current = scopes.find((scope) => scope.fn)?.fn;
    if (current && (hasCode || continued)) {
      current.end = lineNumber;
      current.branches += code.match(/\b(?:if|elif|for|while|except|and|or)\b/g)?.length ?? 0;
    }
  });
  return found;
}

// --- Spec Writer input -----------------------------------------------------

const ESCAPES: Record<string, string> = { "\n": "", "\\": "\\", "'": "'", '"': '"', n: "\n", t: "\t" };

/** Removes the indentation that a docstring's later lines share, and the blank lines around it, like Python does. */
function cleanDocstring(text: string): string {
  const [first, ...rest] = text.split("\n");
  const indents = rest.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  const lines = [first.trimStart(), ...rest.map((line) => line.slice(indent))];
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.join("\n");
}

/** The function's docstring, or "" if its body does not start with one. */
function readDocstring(lines: string[], blanked: SourceLine[], fn: PythonFunction): string {
  let first = fn.defLine; // as an index, this is the line after the def
  while (first < fn.end && (blanked[first].continued || blanked[first].code.trim() === "")) first += 1;
  const text = lines.slice(first, fn.end).join("\n").trimStart();
  const open = /^([rRuU]?)("""|'''|"|')/.exec(text);
  if (!open) return "";
  const [opening, prefix, quote] = open;
  const raw = prefix.toLowerCase() === "r";
  let value = "";
  let at = opening.length;
  while (at < text.length && !text.startsWith(quote, at)) {
    const width = text[at] === "\\" ? 2 : 1;
    const piece = text.slice(at, at + width);
    value += width === 2 && !raw ? (ESCAPES[piece[1]] ?? piece) : piece;
    at += width;
  }
  // A string that goes on, as in "a".join(...), is an expression and not a docstring.
  return /^[ \t]*(?:[;#\n]|$)/.test(text.slice(at + quote.length)) ? cleanDocstring(value) : "";
}

/** The module's top-level import statements, without comments. One over several lines stays one entry. */
function readImports(blanked: SourceLine[]): string[] {
  const imports: string[] = [];
  let open = false;
  for (const { code, continued } of blanked) {
    if (!continued) {
      open = /^(?:import|from)\s/.test(code);
      if (open) imports.push(code.trimEnd());
    } else if (open && code.trim() !== "") {
      imports[imports.length - 1] += `\n${code.trimEnd()}`;
    }
  }
  return imports;
}

/** What the Spec Writer needs to know about function `name` in the Python file `path`. */
export function specInput(path: string, source: string, name: string): SpecInput {
  const text = source.replace(/^\uFEFF/, "");
  const functions = findFunctions(text);
  const fn = functions.filter((candidate) => candidate.name === name).pop(); // if defined twice, Python keeps the last
  if (!fn) throw new Error(`${path} has no function ${name}`);
  const lines = text.split(/\r?\n/);
  const blanked = blankStringsAndComments(text);
  return {
    target: `${path}::${name}`,
    source: lines.slice(fn.start - 1, fn.end).join("\n"),
    docstring: readDocstring(lines, blanked, fn),
    imports: readImports(blanked),
    nearby: [...new Set(functions.map((other) => other.name))].filter((other) => other !== name),
  };
}

// --- Scoring ---------------------------------------------------------------

function points(part: { points: number; half: number }, value: number): number {
  return (part.points * value) / (value + part.half);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** SonarCloud gives a function's own complexity only in the text of an S3776 issue. */
function reportedComplexity(issues: Issue[]): number | undefined {
  const values = issues
    .filter((issue) => issue.rule === COGNITIVE_COMPLEXITY_RULE)
    .map((issue) => Number(/from (\d+) to/.exec(issue.message)?.[1]))
    .filter((value) => !Number.isNaN(value));
  return values.length > 0 ? Math.max(...values) : undefined;
}

export function rankFile(
  path: string,
  functions: PythonFunction[],
  measures: Measures | undefined,
  issues: Issue[],
  churn: Churn | undefined,
): RankedFunction[] {
  const rows = functions.map((fn) => {
    const own = issues.filter((issue) => issue.line !== undefined && issue.line >= fn.start && issue.line <= fn.end);
    return { fn, own, reported: reportedComplexity(own) };
  });
  // Share what SonarCloud did not pin on a function among the others, by branch count.
  const fileComplexity = measures?.get("cognitive_complexity");
  const unreported = rows.filter((row) => row.reported === undefined);
  const reportedTotal = rows.reduce((sum, row) => sum + (row.reported ?? 0), 0);
  const branchTotal = unreported.reduce((sum, row) => sum + row.fn.branches, 0);
  const left = Math.max(0, (fileComplexity ?? 0) - reportedTotal);

  return rows.map(({ fn, own, reported }) => {
    const reasons: string[] = [];

    let complexity: number;
    if (reported !== undefined) {
      complexity = reported;
      reasons.push(`SonarCloud says it is too complex: cognitive complexity ${reported}`);
    } else if (fileComplexity !== undefined) {
      complexity = branchTotal > 0 ? (left * fn.branches) / branchTotal : 0;
      if (complexity > 0) {
        reasons.push(
          `estimated cognitive complexity ${Math.round(complexity)}, its share of the file's ${fileComplexity} (${plural(fn.branches, "branch").replace("branchs", "branches")})`,
        );
      }
    } else {
      complexity = fn.branches;
      reasons.push(`SonarCloud has no complexity for this file; counted ${fn.branches} branching keywords instead`);
    }

    const others = own.filter((issue) => issue.rule !== COGNITIVE_COMPLEXITY_RULE);
    if (others.length > 0) {
      const severities = Object.keys(SEVERITY_WEIGHT)
        .map((severity) => ({ severity, count: others.filter((issue) => issue.severity === severity).length }))
        .filter(({ count }) => count > 0)
        .map(({ severity, count }) => `${count} ${severity.toLowerCase()}`);
      const rules = [...new Set(others.map((issue) => issue.rule))].join(", ");
      reasons.push(`${plural(others.length, "other open Sonar issue")}: ${severities.join(", ")} (${rules})`);
    }
    const issueWeight = own.reduce((sum, issue) => sum + (SEVERITY_WEIGHT[issue.severity] ?? 1), 0);

    const changed = churn ? churn.added + churn.deleted : 0;
    if (churn) {
      const size = measures?.get("ncloc");
      const ofSize = size === undefined ? "" : ` in a file of ${plural(size, "code line")}`;
      reasons.push(
        `its file changed in ${plural(churn.commits, "commit")} in the last 30 days (+${churn.added}/-${churn.deleted}${ofSize})`,
      );
    }

    // Context only: coverage is for the whole file and does not move the score.
    const coverage = measures?.get("coverage");
    if (coverage !== undefined) reasons.push(`tests cover ${coverage}% of its file`);
    if (reasons.length === 0) reasons.push("simple, with no open issues and no recent changes");

    const score =
      points(WEIGHTS.complexity, complexity) + points(WEIGHTS.issues, issueWeight) + points(WEIGHTS.churn, changed);
    return { target: `${path}::${fn.name}`, score: Math.round(score * 10) / 10, reasons };
  });
}

// --- Putting it together ---------------------------------------------------

/** Reads a target yaml, which must be inside targets/. */
export function readTarget(yamlPath: string): Target {
  return parseTargetYaml(readFileSync(inside(TARGETS_DIR, yamlPath), "utf8"));
}

export async function scout(yamlPath: string): Promise<RankedFunction[]> {
  const token = process.env.SONAR_TOKEN?.trim();
  if (!token) throw new Error("Set the SONAR_TOKEN environment variable first");
  const target = readTarget(yamlPath);

  const cloneDir = syncClone(target.repo);
  const churn = readChurn(cloneDir);
  const [measures, issues] = await Promise.all([fetchMeasures(target, token), fetchIssues(target, token)]);

  const paths = git(["ls-files", "-z", "--", "*.py"], cloneDir)
    .split("\0")
    .filter((path) => path !== "" && isAllowed(path, target) && lstatSync(join(cloneDir, path)).isFile());

  // A name can be defined twice (property setters, overloads): keep its highest score.
  const ranked = new Map<string, RankedFunction>();
  let allowedIssues = 0;
  let attached = 0;
  let misplaced = 0;
  for (const path of paths) {
    const functions = findFunctions(readFileSync(inside(cloneDir, join(cloneDir, path)), "utf8"));
    const fileIssues = issues.get(path) ?? [];
    allowedIssues += fileIssues.length;
    for (const { line, rule } of fileIssues) {
      const owner = functions.find((fn) => line !== undefined && line >= fn.start && line <= fn.end);
      if (owner && isAllowed(path, target, owner.name)) attached += 1;
      if (rule === COGNITIVE_COMPLEXITY_RULE && owner?.defLine !== line) misplaced += 1;
    }
    // Rank the whole file before filtering, so a function's share of the file's complexity stays right.
    const rows = rankFile(path, functions, measures.get(path), fileIssues, churn.get(path));
    for (const row of rows.filter((_, index) => isAllowed(path, target, functions[index].name))) {
      const previous = ranked.get(row.target);
      if (!previous || row.score > previous.score) ranked.set(row.target, row);
    }
  }

  for (const entry of target.include) {
    if (entry.includes("::") && !ranked.has(entry)) {
      console.error(`Warning: included function ${clean(entry)} was not found, or is excluded`);
    }
  }
  const unmeasured = paths.filter((path) => !measures.has(path)).length;
  console.error(
    `${paths.length} Python files read (${unmeasured} unknown to SonarCloud), ${ranked.size} functions allowed, ` +
      `${attached} of the files' ${allowedIssues} open issues inside an allowed function`,
  );
  if (misplaced > 0) {
    console.error(
      `Warning: ${misplaced} ${COGNITIVE_COMPLEXITY_RULE} issue(s) do not sit on a ranked function's def line. ` +
        "Either the function is nested, or SonarCloud analysed a different commit than the clone.",
    );
  }
  return [...ranked.values()].sort((a, b) => b.score - a.score || (a.target < b.target ? -1 : 1));
}

/** The name a file under python_path is imported by; undefined if that is just its path with dots. */
export function importName(path: string, pythonPath: string): string | undefined {
  if (pythonPath === "." || !path.startsWith(`${pythonPath}/`)) return undefined;
  return path.slice(pythonPath.length + 1).replace(/(?:\/__init__)?\.py$/, "").replaceAll("/", ".");
}

/** Runs scout() and returns its functions, in the same order, as input for the Spec Writer. */
export async function toSpecInputs(yamlPath: string): Promise<SpecInput[]> {
  const ranked = await scout(yamlPath);
  const { repo, pythonPath } = readTarget(yamlPath);
  const cloneDir = clonePath(repo); // scout() has just updated it
  return ranked.map(({ target }) => {
    const [path, name] = target.split("::");
    const input = specInput(path, readFileSync(inside(cloneDir, join(cloneDir, path)), "utf8"), name);
    const module = importName(path, pythonPath);
    return module ? { ...input, module } : input;
  });
}

function printTable(rows: RankedFunction[]): void {
  const width = Math.max("Function".length, ...rows.map((row) => row.target.length));
  const line = (rank: string, score: string, name: string, why: string) =>
    console.log(clean(`${rank.padStart(2)}  ${score.padStart(5)}  ${name.padEnd(width)}  ${why}`));
  line("#", "Score", "Function", "Why");
  line("--", "-----", "-".repeat(width), "---");
  rows.forEach((row, index) => line(String(index + 1), row.score.toFixed(1), row.target, row.reasons.join("; ")));
}

async function main(): Promise<void> {
  const yamlPath = process.argv[2];
  if (!yamlPath) throw new Error("Usage: npx tsx integrations/sonar/scout.ts <target.yaml>");
  const ranked = await scout(yamlPath);
  const output = join(WORK_DIR, "scout.json");
  writeFileSync(inside(WORK_DIR, output), `${JSON.stringify(ranked, null, 2)}\n`);
  printTable(ranked.slice(0, 10));
  console.log(`\nWrote ${ranked.length} functions to ${output}`);
}

if (/[\\/]scout\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((error: unknown) => {
    console.error(`scout: ${error instanceof Error ? clean(error.message) : "unknown error"}`);
    process.exitCode = 1;
  });
}
