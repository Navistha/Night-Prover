// Ships a property.
// Step 1: have Tirion reply with its pytest file, save that in the worktree, then run it.
// Step 2: if the test passed, open a PR with it and merge or close that PR on SonarCloud's quality gate.
// Step 3: if the property's state is BROKEN and Triage's verdict is REAL_BUG, open a GitHub issue instead of
// steps 1 and 2. The property stays BROKEN (contracts/states.md); the issue URL goes in the ship record.
//
//   npx tsx integrations/github/ship.ts <property.json> targets/<target>.yaml [<verdict.json>]
//
// Step 3 needs <verdict.json>: Triage's REAL_BUG verdict, as agents/triage/run.ts returns it.
//
// Run it from the repo root. It works in .np-work/worktrees/<slug> on branch
// np/<slug>, and keeps its state in .np-work/ship/<slug>.json, so it is safe to rerun.
//
// Steps 2 and 3 need a logged-in gh, and step 2 needs SONAR_TOKEN in the environment. The token is only
// ever sent to SonarCloud: it is never printed, and child processes do not get it.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Verdict } from "../../agents/triage/run.ts";
import { clean, git, inside, isAllowed, readTarget, syncClone, type Target } from "../sonar/scout.ts";
import { runTirion, type TirionCall, type TirionResult } from "./tirion-call.ts";

const WORK_DIR = resolve(".np-work");
const SCHEMA = resolve("contracts/property.schema.json");
const TIRION_TIMEOUT_SECONDS = 900;
const PYTEST_TIMEOUT_SECONDS = 600;
const EXIT_CONNECTION_LOST = 75;
const GATE_URL = "https://sonarcloud.io/api/qualitygates/project_status";
const GATE_POLL_MS = 30_000;
const GATE_TIMEOUT_MS = 15 * 60_000;
const WINDOWS = process.platform === "win32";
// Python 3.11: the py launcher on Windows, python3.11 elsewhere (macOS, Linux).
const PY: [string, ...string[]] = WINDOWS ? ["py", "-3.11"] : ["python3.11"];
const PY_NAME = PY.join(" ");
const PACKAGES = ["pytest", "hypothesis", "pandas", "numpy"];

export interface ShipRecord {
  property: string;
  status:
    | "tested"
    | "failed"
    | "rejected: touched source"
    | "rejected: check doesn't call target"
    | "SHIPPED"
    | "REJECTED" // by the quality gate
    | "INCONCLUSIVE" // no gate result in time; the PR is still open
    | "REAL_BUG"; // reported as an issue
  reason?: string;
  branch: string;
  worktree?: string; // absent if removed or never created
  testFile?: string;
  changedFiles: string[];
  pytest?: { result: "passed" | "failed" | "error"; summary: string; output: string };
  sessionIds: string[];
  costUsd?: number;
  coverage?: Coverage;
  pr?: { number: number; url: string };
  gate?: Gate;
  issue?: { number: number; url: string };
  at: string;
}

/** From a run of the property's own strategy and check, separate from the pytest run. */
interface Coverage {
  examples: number;
  binsHit: string[];
  binsMissed: string[];
}

interface Gate {
  status: "OK" | "ERROR" | "NO_RESULT";
  failedConditions: string[];
  detail?: string; // what SonarCloud last said, if there was no result
}

function slugOf(property: Property): string {
  return property.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function recordPath(slug: string): string {
  return inside(WORK_DIR, join(WORK_DIR, "ship", `${slug}.json`));
}

function loadRecord(slug: string): ShipRecord | undefined {
  const path = recordPath(slug);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ShipRecord) : undefined;
}

function saveRecord(slug: string, record: ShipRecord): ShipRecord {
  mkdirSync(join(WORK_DIR, "ship"), { recursive: true });
  writeFileSync(recordPath(slug), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

// --- Property --------------------------------------------------------------

interface Schema {
  type?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  items?: Schema;
  pattern?: string;
  minLength?: number;
  minimum?: number;
}

/** Checks the JSON Schema keywords that property.schema.json uses. */
function schemaErrors(value: unknown, schema: Schema, at = "property"): string[] {
  const type = Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : value === null ? "null" : typeof value;
  if (schema.type && schema.type !== type) return [`${at} must be ${schema.type}, not ${type}`];
  const errors: string[] = [];
  if (typeof value === "string") {
    if (value.length < (schema.minLength ?? 0)) errors.push(`${at} is empty`);
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${at} does not match ${schema.pattern}`);
  } else if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at} is below ${schema.minimum}`);
  } else if (Array.isArray(value)) {
    const { items } = schema;
    if (items) errors.push(...value.flatMap((item, index) => schemaErrors(item, items, `${at}[${index}]`)));
  } else if (value && typeof value === "object") {
    const known = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at}.${key} is missing`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(known, key)) errors.push(...schemaErrors(child, known[key], `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}.${key} is not in the schema`);
    }
  }
  return errors;
}

interface Property {
  id: string;
  target: string;
  claim: string;
  strategy: string;
  check: string;
  bins: { name: string; predicate: string }[];
  state: string;
}

export function readProperty(path: string): Property {
  const property: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const errors = schemaErrors(property, JSON.parse(readFileSync(SCHEMA, "utf8")) as Schema);
  if (errors.length > 0) throw new Error(`${path} does not follow the property schema: ${errors.join("; ")}`);
  return property as Property;
}

// --- Worktree --------------------------------------------------------------

/**
 * Moves the uncommitted test of an earlier attempt to `backup`, so that the attempt can be repeated.
 * Does nothing if the worktree has any other change: addWorktree then refuses to replace it.
 */
export function setAsideTest(worktree: string, testFile: string, backup: string): void {
  if (!existsSync(worktree)) return;
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], worktree);
  if (untracked !== `${testFile}\0` || changedSince("HEAD", worktree).length !== 1) return;
  mkdirSync(dirname(backup), { recursive: true });
  renameSync(inside(worktree, join(worktree, testFile)), backup);
}

export function addWorktree(clone: string, worktree: string, branch: string): void {
  // No --force or -D here: git itself refuses to drop an earlier run's files or commits.
  try {
    if (existsSync(worktree)) git(["worktree", "remove", worktree], clone);
    if (git(["branch", "--list", branch], clone).trim()) git(["branch", "-d", branch], clone);
  } catch {
    throw new Error(
      `An earlier run left work in ${worktree} (branch ${branch}). Keep what you need, then run: ` +
        `git -C "${clone}" worktree remove --force "${worktree}" and git -C "${clone}" branch -D ${branch}`,
    );
  }
  git(["worktree", "add", "--quiet", "-b", branch, worktree, "HEAD"], clone);
}

function discardWorktree(clone: string, worktree: string, branch: string): void {
  git(["worktree", "remove", "--force", worktree], clone);
  git(["branch", "-D", branch], clone);
}

/** Every path that differs from `base`: committed, staged, unstaged or untracked. */
function changedSince(base: string, worktree: string): string[] {
  const tracked = git(["diff", "--name-only", "--no-renames", "-z", base], worktree);
  const committed = git(["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], worktree);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], worktree);
  return [...new Set(`${tracked}${committed}${untracked}`.split("\0").filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// --- Python ----------------------------------------------------------------

/** Runs a Python snippet and returns what it printed, or undefined if it failed. */
function pythonPrints(command: string, args: string[], code: string): string | undefined {
  try {
    const stdio: ["ignore", "pipe", "ignore"] = ["ignore", "pipe", "ignore"];
    return execFileSync(command, [...args, "-I", "-c", code], { stdio, encoding: "utf8", timeout: 120_000 }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Makes sure .np-work/venv was built by Python 3.11 (see PY) and has the packages, and
 * returns its Python. A venv from any other interpreter is deleted and rebuilt.
 */
export function ensureVenv(): string {
  const venv = join(WORK_DIR, "venv");
  const python = WINDOWS ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
  const stdio: ["ignore", "ignore", "inherit"] = ["ignore", "ignore", "inherit"];

  // In a venv, base_prefix is the install it was created from. Checked before anything is deleted.
  const origin = "import os, sys; print(os.path.normcase(os.path.realpath(sys.base_prefix)))";
  const wanted = pythonPrints(PY[0], PY.slice(1), origin);
  if (!wanted) throw new Error(`\`${PY_NAME}\` does not run${WINDOWS ? "; `py -0p` lists the Pythons it can find" : ""}`);
  if (pythonPrints(python, [], origin) !== wanted) {
    if (existsSync(venv)) {
      console.error(`Deleting ${venv}: it was not built by ${PY_NAME}`);
      rmSync(venv, { recursive: true, force: true, maxRetries: 3 });
    }
    console.error(`Creating ${venv} with ${PY_NAME}`);
    execFileSync(PY[0], [...PY.slice(1), "-m", "venv", venv], { stdio });
  }

  const ready = `import ${PACKAGES.join(", ")}; print("ok")`;
  if (pythonPrints(python, [], ready) !== "ok") {
    console.error(`Installing ${PACKAGES.join(", ")}`);
    execFileSync(python, ["-I", "-m", "pip", "install", "--quiet", "--disable-pip-version-check", ...PACKAGES], { stdio });
    if (pythonPrints(python, [], ready) !== "ok") throw new Error(`${venv} cannot import ${PACKAGES.join(", ")}`);
  }
  return python;
}

/** Whether the check code has a call to `fn`, as `fn(...)` or `module.fn(...)`. Parses the code without running it. */
export function callsTarget(python: string, check: string, fn: string): boolean {
  const code = [
    "import ast, sys",
    "try:",
    "    tree = ast.parse(sys.stdin.buffer.read())",
    "except (SyntaxError, ValueError) as error:",
    "    print('invalid:', ascii(str(error)))",
    "    sys.exit()",
    "called = [node.func for node in ast.walk(tree) if isinstance(node, ast.Call)]",
    "names = [getattr(func, 'id', None) or getattr(func, 'attr', None) for func in called]",
    "print('yes' if sys.argv[1] in names else 'no')",
  ].join("\n");
  const answer = execFileSync(python, ["-I", "-c", code, fn], { input: check, encoding: "utf8", timeout: 120_000 }).trim();
  if (answer !== "yes" && answer !== "no") throw new Error(`The property's check code is not valid Python (${answer})`);
  return answer === "yes";
}

/**
 * Where Python finds the target's code in a checkout: the yaml's python_path first, then the repo root, then the
 * stand-ins for heavy packages that workers/sandbox wrote, if any. Those come last, so the repo's own copy of a package wins.
 */
export function importPaths(checkout: string, pythonPath: string, stubs = join(WORK_DIR, "stubs")): string[] {
  return [...new Set([join(checkout, pythonPath), checkout, ...(existsSync(stubs) ? [stubs] : [])])];
}

/** The environment for running generated code. */
function pythonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
    HYPOTHESIS_STORAGE_DIRECTORY: join(WORK_DIR, "hypothesis"),
  };
  delete env.SONAR_TOKEN;
  // These could swap in another Python's packages, pytest included.
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  return env;
}

export function runPytest(
  python: string,
  worktree: string,
  testFile: string,
  pythonPath: string,
): Promise<NonNullable<ShipRecord["pytest"]>> {
  // `-m pytest` runs the venv's own pytest. PYTHONPATH lets the test import the target.
  const args = ["-m", "pytest", "-q", "--color=no", "-p", "no:cacheprovider", "--rootdir", worktree, testFile];
  const env = { ...pythonEnv(), PYTHONPATH: importPaths(worktree, pythonPath).join(delimiter) };
  const options = { cwd: worktree, env, timeout: PYTEST_TIMEOUT_SECONDS * 1000, maxBuffer: 64 * 1024 * 1024 };
  return new Promise((done) => {
    execFile(python, args, options, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();
      const result = !error ? "passed" : error.code === 1 ? "failed" : "error"; // 1 means tests ran and failed
      const summary = error?.killed ? `stopped after ${PYTEST_TIMEOUT_SECONDS}s` : (output.split(/\r?\n/).pop() ?? "");
      done({ result, summary, output });
    });
  });
}

/** Runs the property the way property.schema.json describes, counting examples and the bins they hit. */
export function measureCoverage(python: string, worktree: string, property: Property, pythonPath: string): Coverage {
  const code = [
    "import json, sys",
    "sys.path[:0] = sys.argv[1:]",
    "prop = json.loads(sys.stdin.buffer.read())",
    "from hypothesis import given, settings",
    "ns = {}",
    "exec(prop['strategy'], ns)",
    "exec(prop['check'], ns)",
    "examples = 0",
    "hit = set()",
    "def run(**inputs):",
    "    global examples",
    "    examples += 1",
    "    for item in prop['bins']:",
    "        if item['name'] not in hit and eval(item['predicate'], {**ns, **inputs}):",
    "            hit.add(item['name'])",
    "    ns['check'](**inputs)",
    "settings(deadline=None, database=None)(given(**ns['strategies'])(run))()",
    "print()",
    "print(json.dumps({'examples': examples, 'hit': sorted(hit)}))",
  ].join("\n");
  let output: string;
  try {
    output = execFileSync(python, ["-I", "-B", "-c", code, ...importPaths(worktree, pythonPath)], {
      cwd: worktree,
      env: pythonEnv(),
      input: JSON.stringify(property),
      encoding: "utf8",
      timeout: PYTEST_TIMEOUT_SECONDS * 1000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch {
    throw new Error("The property failed, or could not run, while counting examples and bins; no PR was opened");
  }
  const { examples, hit } = JSON.parse(output.trim().split(/\r?\n/).pop() ?? "") as { examples: number; hit: string[] };
  const names = property.bins.map((bin) => bin.name);
  return {
    examples,
    binsHit: names.filter((name) => hit.includes(name)),
    binsMissed: names.filter((name) => !hit.includes(name)),
  };
}

// --- Step 1 ----------------------------------------------------------------

/** The last ```python (or ```py) block of a reply, or else its last plain ``` block, ending in one newline. */
export function testFromReply(text: string): string | undefined {
  const blocks = [...text.replace(/\r\n?/g, "\n").matchAll(/^```([^`\n]*)\n([\s\S]*?)^```[ \t]*$/gm)]
    .map(([, language, code]) => ({ language: language.trim().toLowerCase(), code: code.trimEnd() }))
    .filter(({ code }) => code !== "");
  const block = blocks.findLast(({ language }) => language === "python" || language === "py") ?? blocks.findLast(({ language }) => language === "");
  return block && `${block.code}\n`;
}

export async function writeTest(
  propertyPath: string,
  yamlPath: string,
  callTirion: TirionCall = runTirion,
): Promise<ShipRecord> {
  const property = readProperty(propertyPath);
  const target = readTarget(yamlPath);
  const [file, fn] = property.target.split("::");
  if (!isAllowed(file, target, fn)) throw new Error(`${property.target} is not allowed by ${yamlPath}`);

  const slug = slugOf(property);
  const branch = `np/${slug}`;
  const worktree = inside(WORK_DIR, join(WORK_DIR, "worktrees", slug));
  const testName = `test_${slug.replaceAll("-", "_")}.py`;

  const python = ensureVenv(); // before Tirion, so a broken setup costs nothing
  const record: ShipRecord = {
    property: property.id,
    status: "failed",
    branch,
    changedFiles: [],
    sessionIds: [],
    at: new Date().toISOString(),
  };
  const finish = (): ShipRecord => saveRecord(slug, record);

  // A method, Class.method, is called as <object>.method(...).
  if (!callsTarget(python, property.check, fn.split(".").pop() ?? fn)) {
    record.status = "rejected: check doesn't call target";
    record.reason = `no call to ${fn} in the check code`;
    record.costUsd = 0; // Tirion was never asked
    return finish();
  }

  const clone = resolve(syncClone(target.repo));
  setAsideTest(worktree, `tests/${testName}`, inside(WORK_DIR, join(WORK_DIR, "ship", `${slug}.previous-test.py`)));
  addWorktree(clone, worktree, branch);
  record.worktree = worktree;
  const base = git(["rev-parse", "HEAD"], worktree).trim();

  const ask = async (): Promise<TirionResult> => {
    const result = await callTirion({
      worktree,
      propertyFile: resolve(propertyPath),
      instruction:
        `Reply with the complete contents of tests/${testName} in a single \`\`\`python code block, and create or edit no files. ` +
        "It is one pytest file that checks exactly this property, using its Hypothesis strategy and check code.",
      timeoutSeconds: TIRION_TIMEOUT_SECONDS,
    });
    if (result.sessionId) record.sessionIds.push(result.sessionId);
    if (result.costUsd !== undefined) record.costUsd = (record.costUsd ?? 0) + result.costUsd;
    return result;
  };
  console.error(`Asking Tirion to write tests/${testName}`);
  let result = await ask();
  if (result.exitCode === EXIT_CONNECTION_LOST) {
    console.error("Tirion lost its connection; retrying once");
    result = await ask();
  }

  // Checked even after a failed run, so a half-finished edit to the source is not kept.
  record.changedFiles = changedSince(base, worktree);
  const outside = record.changedFiles.filter((path) => !path.startsWith("tests/"));
  if (outside.length > 0) {
    discardWorktree(clone, worktree, branch);
    record.worktree = undefined;
    record.status = "rejected: touched source";
    record.reason = [`changed ${outside.join(", ")}`, result.failure && `Tirion: ${result.failure}`].filter(Boolean).join("; ");
    return finish();
  }
  if (result.failure) {
    record.reason = `Tirion: ${result.failure}`;
    return finish();
  }
  const test = testFromReply(result.text ?? "");
  if (!test) {
    record.reason = "Tirion's reply has no Python code block";
    return finish();
  }
  const testFile = `tests/${testName}`;
  const testPath = inside(worktree, join(worktree, testFile));
  mkdirSync(join(worktree, "tests"), { recursive: true });
  writeFileSync(testPath, test);
  record.changedFiles = changedSince(base, worktree);
  if (!record.changedFiles.includes(testFile)) {
    record.reason = `git does not see ${testFile} as a change: the target ignores it or already has it`;
    return finish();
  }

  record.testFile = testFile;
  record.pytest = await runPytest(python, worktree, testFile, target.pythonPath);
  record.status = "tested";
  return finish();
}

// --- Step 2 ----------------------------------------------------------------

export type GhCall = (args: string[]) => string;

function runGh(args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1" };
  delete env.SONAR_TOKEN;
  try {
    return execFileSync("gh", args, { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "inherit"] });
  } catch {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed`); // gh has already said why on stderr
  }
}

function ownerRepo(repo: string): string {
  const match = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/*$/.exec(repo);
  if (!match) throw new Error("repo in the target yaml is not a GitHub repository URL");
  return match[1];
}

function readSonarToken(): string {
  const token = process.env.SONAR_TOKEN?.trim();
  if (!token) throw new Error("Set the SONAR_TOKEN environment variable first");
  // fetch quotes an invalid header value in its error, which would print the token.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("SONAR_TOKEN contains characters a token cannot have");
  return token;
}

/** Commits the test file alone. Does nothing if an earlier run already did. */
function commitTest(worktree: string, testFile: string, title: string): void {
  const base = git(["merge-base", "origin/main", "HEAD"], worktree).trim();
  const changed = changedSince(base, worktree);
  if (changed.length !== 1 || changed[0] !== testFile) {
    throw new Error(`Expected only ${testFile} to differ from main in ${worktree}, but found: ${changed.join(", ") || "nothing"}`);
  }
  if (!git(["status", "--porcelain", "--", testFile], worktree).trim()) return;
  git(["add", "--", testFile], worktree);
  git(["commit", "--quiet", "-m", title, "--", testFile], worktree);
}

function prBody(property: Property, record: ShipRecord, coverage: Coverage): string {
  const list = (names: string[]) => names.map((name) => `\`${name}\``).join(", ") || "none";
  const missed = coverage.binsMissed.length > 0 ? ` (missed: ${list(coverage.binsMissed)})` : "";
  return [
    `**Claim:** ${property.claim}`,
    "",
    `- Property id: \`${property.id}\``,
    `- Target function: \`${property.target}\``,
    `- Examples run: ${coverage.examples}`,
    `- Bins hit: ${coverage.binsHit.length} of ${property.bins.length}: ${list(coverage.binsHit)}${missed}`,
    `- Tirion session_id: ${list(record.sessionIds)}`,
    "",
    "Examples and bins were counted in a separate run of the property's strategy and check, not in the pytest run.",
  ].join("\n");
}

/** An open PR for the branch that the record does not know about, left by a run that stopped early. */
function findOpenPr(gh: GhCall, repo: string, branch: string): ShipRecord["pr"] {
  const args = ["pr", "list", "--repo", repo, "--head", branch, "--base", "main", "--state", "open"];
  const found = JSON.parse(gh([...args, "--json", "number,url,isCrossRepository"])) as {
    number: number;
    url: string;
    isCrossRepository: boolean;
  }[];
  const own = found.find((pr) => !pr.isCrossRepository); // --head also matches the same branch name in other forks
  return own && { number: own.number, url: own.url };
}

function prState(gh: GhCall, repo: string, number: number): string {
  return (JSON.parse(gh(["pr", "view", String(number), "--repo", repo, "--json", "state"])) as { state: string }).state;
}

interface GateResponse {
  projectStatus?: {
    status?: string;
    conditions?: { status: string; metricKey: string; comparator?: string; errorThreshold?: string; actualValue?: string }[];
  };
}

/** A metric name or number from SonarCloud. Anything else is kept out of logs and gh's arguments. */
function plain(value: string | undefined, missing: string): string {
  if (value === undefined) return missing;
  return /^[\w.-]{1,80}$/.test(value) ? value : "unreadable";
}

/** Asks once. A `NO_RESULT` answer means ask again later. */
async function readGate(projectKey: string, pullRequest: number, token: string): Promise<Gate> {
  const waiting = (detail: string): Gate => ({ status: "NO_RESULT", failedConditions: [], detail });
  const query = new URLSearchParams({ projectKey, pullRequest: String(pullRequest) });
  let response: Response;
  let body: GateResponse;
  try {
    response = await fetch(`${GATE_URL}?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return waiting("SonarCloud has no analysis for this PR");
    if (response.status === 429 || response.status >= 500) return waiting(`SonarCloud answered HTTP ${response.status}`);
    body = response.ok ? ((await response.json()) as GateResponse) : {};
  } catch {
    return waiting("SonarCloud could not be reached");
  }
  if (!response.ok) {
    const hint = response.status === 401 ? " (check that SONAR_TOKEN is valid)" : "";
    throw new Error(`SonarCloud qualitygates/project_status answered HTTP ${response.status}${hint}`);
  }

  const gate = body.projectStatus;
  if (gate?.status === "OK") return { status: "OK", failedConditions: [] };
  if (gate?.status !== "ERROR") return waiting(`SonarCloud's gate status is ${plain(gate?.status, "missing")}`);
  const failedConditions = (gate.conditions ?? [])
    .filter((condition) => condition.status === "ERROR")
    .map(({ metricKey, actualValue, comparator, errorThreshold }) => {
      const sign = comparator === "GT" ? ">" : comparator === "LT" ? "<" : "vs";
      return `${plain(metricKey, "unnamed metric")}: ${plain(actualValue, "no value")} (fails if ${sign} ${plain(errorThreshold, "unknown")})`;
    });
  return { status: "ERROR", failedConditions };
}

async function waitForGate(ask: () => Promise<Gate>, pollMs: number, timeoutMs: number): Promise<Gate> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gate = await ask();
    const left = deadline - Date.now();
    if (gate.status !== "NO_RESULT" || left <= 0) return gate;
    console.error(`${clean(gate.detail ?? "no result")}; waiting`);
    await sleep(Math.min(pollMs, left));
  }
}

function removeWorktree(slug: string, record: ShipRecord): ShipRecord {
  if (!record.worktree) return record;
  const worktree = inside(WORK_DIR, record.worktree);
  if (existsSync(worktree)) {
    const gitDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree).trim();
    git(["worktree", "remove", worktree], gitDir); // no --force: everything in it should be committed
  }
  record.worktree = undefined;
  return saveRecord(slug, record);
}

/** Opens, or resumes, the PR of a property whose test passed, and settles it on the quality gate. */
export async function shipTest(
  property: Property,
  target: Target,
  record: ShipRecord,
  { gh = runGh, pollMs = GATE_POLL_MS, timeoutMs = GATE_TIMEOUT_MS }: { gh?: GhCall; pollMs?: number; timeoutMs?: number } = {},
): Promise<ShipRecord> {
  const slug = slugOf(property);
  const settle = (status: "SHIPPED" | "REJECTED"): ShipRecord => {
    record.status = status;
    record.at = new Date().toISOString();
    saveRecord(slug, record); // before the cleanup, which a rerun can finish
    return removeWorktree(slug, record);
  };
  const token = readSonarToken(); // before anything is pushed
  const repo = ownerRepo(target.repo);

  if (!record.pr) {
    record.pr = findOpenPr(gh, repo, record.branch);
    if (!record.pr) {
      const { testFile } = record;
      const worktree = record.worktree && inside(WORK_DIR, record.worktree);
      if (!worktree || !testFile || !existsSync(worktree)) throw new Error(`The worktree of ${property.id} is gone; nothing to push`);
      const title = `Night Prover: ${property.claim.replace(/\s+/g, " ").trim()}`;
      console.error("Counting examples and bins");
      record.coverage = measureCoverage(ensureVenv(), worktree, property, target.pythonPath);
      commitTest(worktree, testFile, title);
      console.error(`Pushing ${record.branch} to ${repo}`);
      git(["push", "--quiet", target.repo, `refs/heads/${record.branch}:refs/heads/${record.branch}`], worktree);
      const body = prBody(property, record, record.coverage);
      const args = ["pr", "create", "--repo", repo, "--base", "main", "--head", record.branch, "--title", title, "--body", body];
      const url = gh(args).trim().split(/\r?\n/).pop() ?? "";
      const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
      if (!number) throw new Error("gh pr create did not print a PR URL; rerun to pick up the PR if it was opened");
      record.pr = { number, url };
    }
    saveRecord(slug, record);
  }

  const { number, url } = record.pr;
  console.error(`PR ${clean(url)}`);
  // An earlier run may have stopped between settling the PR and saving that.
  const state = prState(gh, repo, number);
  if (state === "MERGED") return settle("SHIPPED");
  if (state !== "OPEN") {
    if (record.gate?.status === "ERROR") return settle("REJECTED");
    throw new Error(`${url} was closed by someone else; reopen it and run again`);
  }

  const gate = await waitForGate(() => readGate(target.projectKey, number, token), pollMs, timeoutMs);
  record.gate = gate;
  record.reason = undefined;
  if (gate.status === "NO_RESULT") {
    record.status = "INCONCLUSIVE";
    record.reason = `no gate result after ${Math.round(timeoutMs / 60_000)} minutes: ${gate.detail}`;
    record.at = new Date().toISOString();
    return saveRecord(slug, record);
  }
  if (gate.status === "OK") {
    saveRecord(slug, record);
    gh(["pr", "merge", String(number), "--repo", repo, "--merge", "--delete-branch"]);
    if (prState(gh, repo, number) !== "MERGED") throw new Error(`${url} is not merged yet; run again later`);
    return settle("SHIPPED");
  }
  const conditions = gate.failedConditions.length > 0 ? gate.failedConditions : ["SonarCloud listed no failed condition"];
  record.reason = `quality gate failed: ${conditions.join("; ")}`;
  saveRecord(slug, record);
  const comment = ["SonarCloud's quality gate failed:", "", ...conditions.map((condition) => `- ${condition}`)].join("\n");
  gh(["pr", "close", String(number), "--repo", repo, "--comment", comment]);
  return settle("REJECTED");
}

// --- Step 3 ----------------------------------------------------------------

const MAX_TITLE = 256; // GitHub's limit

type BugVerdict = Extract<Verdict, { verdict: "REAL_BUG" }> & {
  json: string; // the verdict as written: JSON.parse would turn 1.0 into 1
};

function readVerdict(path: string): BugVerdict {
  const json = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const value = JSON.parse(json) as Verdict | null; // the file may still be wrong, so every field used is checked
  if (value?.verdict === "WRONG_PROPERTY") {
    throw new Error(`Triage's verdict is WRONG_PROPERTY, so no issue was opened. The property is at fault: ${value.what_was_wrong}`);
  }
  if (value?.verdict === "UNSURE") {
    throw new Error(`Triage's verdict is UNSURE, so no issue was opened. Reason: ${value.reason}`);
  }
  if (value?.verdict !== "REAL_BUG") throw new Error(`${path} is not a Triage verdict; step 3 needs "verdict": "REAL_BUG"`);
  const { explanation, failing_input: input } = value;
  if (typeof explanation !== "string" || !explanation.trim()) throw new Error(`${path} has no explanation`);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${path} has no failing_input object`);
  return { ...value, explanation: explanation.trim(), json };
}

/**
 * The failing input as Python expressions by argument name. JSON only has lists and objects, so the
 * property's strategy tells which of them have to be a Series, DataFrame, array, tuple or set again.
 * The prover saves an int past 2**53 as its digits in a string (JSON.parse would round it); a digit string
 * that the counterexample's repr (input_repr, which Triage adds to the verdict) shows unquoted was such an int,
 * and becomes one again.
 */
export function pythonInputs(python: string, clone: string, property: Property, verdict: BugVerdict, pythonPath: string): [string, string][] {
  const code = [
    "import json, re, sys",
    "sys.path[:0] = sys.argv[1:]",
    "given = json.loads(sys.stdin.buffer.read())",
    "import numpy as np, pandas as pd",
    "from hypothesis import find, settings",
    "def restore(value):",
    String.raw`    if isinstance(value, str) and re.fullmatch(r'-?\d+', value) and abs(int(value)) > 2**53:`,
    String.raw`        if re.search(r'(?<![\w\'"])' + re.escape(value) + r'(?![\w\'".])', given['repr']):`,
    "            return int(value)",
    "    if isinstance(value, list):",
    "        return [restore(v) for v in value]",
    "    if isinstance(value, dict):",
    "        return {k: restore(v) for k, v in value.items()}",
    "    return value",
    "inputs = {name: restore(value) for name, value in json.loads(given['verdict'])['failing_input'].items()}",
    "ns = {}",
    "exec(given['strategy'], ns)",
    "strategies = ns['strategies']",
    "if set(inputs) != set(strategies):",
    "    sys.exit(f'failing_input has {sorted(inputs)}, but the property takes {sorted(strategies)}')",
    "wrappers = [(pd.Series, 'pd.Series'), (pd.DataFrame, 'pd.DataFrame'), (np.ndarray, 'np.array'), (tuple, 'tuple'), (set, 'set')]",
    "shown = []",
    "for name, value in inputs.items():",
    "    text = repr(value)",
    "    if isinstance(value, (list, dict)):",
    "        sample = find(strategies[name], lambda _: True, settings=settings(database=None, deadline=None))",
    "        wrapper = next((label for kind, label in wrappers if isinstance(sample, kind)), None)",
    "        text = f'{wrapper}({text})' if wrapper else text",
    "    shown.append([name, text])",
    "print()",
    "print(json.dumps(shown))",
  ].join("\n");
  let output: string;
  try {
    output = execFileSync(python, ["-I", "-B", "-c", code, ...importPaths(clone, pythonPath)], {
      cwd: clone,
      env: pythonEnv(),
      input: JSON.stringify({ strategy: property.strategy, verdict: verdict.json, repr: typeof verdict.input_repr === "string" ? verdict.input_repr : "" }),
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["pipe", "pipe", "inherit"],
    });
  } catch {
    throw new Error("The failing input could not be turned into Python; no issue was opened");
  }
  return JSON.parse(output.trim().split(/\r?\n/).pop() ?? "") as [string, string][];
}

/** A Python code block whose fence is longer than any run of backticks in the code. */
function pythonBlock(code: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}python\n${code.trim()}\n${fence}`;
}

export function issueBody(
  property: Pick<Property, "id" | "target" | "check">,
  verdict: Pick<BugVerdict, "explanation">,
  inputs: [string, string][],
  pythonPath: string,
): string {
  const used = (prefix: string) => inputs.some(([, text]) => text.startsWith(prefix));
  const snippet = [
    "# Run from the root of this repository.",
    ...(pythonPath === "." ? [] : ["import sys", `sys.path.insert(0, ${JSON.stringify(pythonPath)})`]),
    ...(used("np.") ? ["import numpy as np"] : []),
    ...(used("pd.") ? ["import pandas as pd"] : []),
    property.check.trim(),
    "",
    "",
    "check(",
    ...inputs.map(([name, text]) => `    ${name}=${text},`),
    ")",
  ].join("\n");
  return [
    `**Target function:** \`${property.target}\``,
    `**Property id:** \`${property.id}\``,
    "",
    "## Failing input",
    "",
    pythonBlock(inputs.map(([name, text]) => `${name} = ${text}`).join("\n")),
    "",
    "## Explanation",
    "",
    verdict.explanation,
    "",
    "## Reproduce",
    "",
    pythonBlock(snippet),
  ].join("\n");
}

/** The id is in the title so that a later run can find the issue by it. */
function issueTitle(property: Property): string {
  const suffix = ` [${property.id}]`;
  const title = `Bug: ${property.claim.replace(/\s+/g, " ").trim()}`;
  const room = MAX_TITLE - suffix.length;
  return `${title.length > room ? `${title.slice(0, room - 3)}...` : title}${suffix}`;
}

/** Whether the title has this id, and not just a longer id that contains it. */
function titleHasId(title: string, id: string): boolean {
  for (let at = title.indexOf(id); at >= 0; at = title.indexOf(id, at + 1)) {
    if (!/[\w.]/.test(title[at - 1] ?? "") && !/[\w-]/.test(title[at + id.length] ?? "")) return true;
  }
  return false;
}

/** An issue for the property, open or closed. */
function findIssue(gh: GhCall, repo: string, id: string): ShipRecord["issue"] {
  const args = ["issue", "list", "--repo", repo, "--state", "all", "--limit", "100", "--search", `"${id}" in:title`];
  const found = JSON.parse(gh([...args, "--json", "number,title,url"])) as { number: number; title: string; url: string }[];
  const issue = found.find(({ title }) => titleHasId(title, id));
  return issue && { number: issue.number, url: issue.url };
}

/** Reports a BROKEN property with a REAL_BUG verdict as an issue, unless it already has one. Changes no file of the target repo. */
export async function reportBug(
  property: Property,
  target: Target,
  verdictPath: string,
  saved?: ShipRecord,
  { gh = runGh }: { gh?: GhCall } = {},
): Promise<ShipRecord> {
  const slug = slugOf(property);
  const verdict = readVerdict(verdictPath); // first, so a wrong verdict stops before any gh call
  if (saved?.issue) {
    console.error(`Already reported as ${clean(saved.issue.url)}; skipping`);
    return saved;
  }
  const [file, fn] = property.target.split("::");
  if (!isAllowed(file, target, fn)) throw new Error(`${property.target} is not allowed by the target yaml`);
  const repo = ownerRepo(target.repo);

  let issue = findIssue(gh, repo, property.id);
  if (issue) {
    console.error(`An issue for ${property.id} already exists; skipping`);
  } else {
    const python = ensureVenv();
    const inputs = pythonInputs(python, resolve(syncClone(target.repo)), property, verdict, target.pythonPath);
    // From a file, since a long input would not fit on a Windows command line.
    const bodyPath = inside(WORK_DIR, join(WORK_DIR, "ship", `${slug}.issue.md`));
    mkdirSync(join(WORK_DIR, "ship"), { recursive: true });
    writeFileSync(bodyPath, issueBody(property, verdict, inputs, target.pythonPath));
    try {
      const args = ["issue", "create", "--repo", repo, "--title", issueTitle(property), "--body-file", bodyPath];
      const url = gh(args).trim().split(/\r?\n/).pop() ?? "";
      const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
      if (!number) throw new Error("gh issue create did not print an issue URL; rerun to pick up the issue if it was opened");
      issue = { number, url };
    } finally {
      rmSync(bodyPath, { force: true });
    }
  }
  return saveRecord(slug, {
    ...(saved ?? { property: property.id, branch: `np/${slug}`, changedFiles: [], sessionIds: [] }),
    status: "REAL_BUG",
    reason: undefined,
    issue,
    at: new Date().toISOString(),
  });
}

/** All steps, continuing from the saved record. */
export async function ship(propertyPath: string, yamlPath: string, verdictPath?: string): Promise<ShipRecord> {
  const property = readProperty(propertyPath);
  const target = readTarget(yamlPath);
  const slug = slugOf(property);
  const saved = loadRecord(slug);
  if (saved && saved.property !== property.id) throw new Error(`${recordPath(slug)} belongs to ${saved.property}`);
  if (property.state === "BROKEN") {
    if (!verdictPath) throw new Error(`${property.id} is BROKEN: pass Triage's verdict file as the third argument`);
    return reportBug(property, target, verdictPath, saved);
  }
  if (verdictPath) throw new Error(`A verdict file is only for a BROKEN property; ${property.id} is ${property.state}`);
  if (saved?.status === "SHIPPED" || saved?.status === "REJECTED") {
    console.error(`Already ${saved.status}; skipping`);
    return removeWorktree(slug, saved);
  }
  const passed = (record: ShipRecord) => record.status === "tested" && record.pytest?.result === "passed";
  const record = saved && (saved.pr || passed(saved)) ? saved : await writeTest(propertyPath, yamlPath);
  return record.pr || passed(record) ? shipTest(property, target, record) : record;
}

function printSummary(record: ShipRecord): void {
  const line = (label: string, value: string) => console.log(`${label.padEnd(16)}${clean(value)}`);
  line("Property", record.property);
  line("Status", record.reason ? `${record.status} (${record.reason})` : record.status);
  line("Test file", record.testFile ?? "none");
  line("Pytest", record.pytest ? `${record.pytest.result}: ${record.pytest.summary}` : "not run");
  line("Tirion session", record.sessionIds.join(", ") || "none");
  line("Estimated cost", record.costUsd === undefined ? "unknown" : `$${record.costUsd.toFixed(4)}`);
  line("Worktree", record.worktree ?? (record.status === "rejected: touched source" ? "discarded" : "none"));
  if (record.pr) line("PR", record.pr.url);
  if (record.gate) line("Quality gate", record.gate.status);
  if (record.issue) line("Issue", record.issue.url);
  if (record.pytest && record.pytest.result !== "passed") {
    console.log(`\n${record.pytest.output.split(/\r?\n/).map(clean).join("\n")}`);
  }
}

async function main(): Promise<void> {
  const [propertyPath, yamlPath, verdictPath] = process.argv.slice(2);
  if (!propertyPath || !yamlPath) {
    throw new Error("Usage: npx tsx integrations/github/ship.ts <property.json> <target.yaml> [<verdict.json>]");
  }
  const record = await ship(propertyPath, yamlPath, verdictPath);
  printSummary(record);
  // A failing property or gate is a finding, not a failure of this script.
  const finished = ["tested", "SHIPPED", "REJECTED", "REAL_BUG"].includes(record.status);
  if (!finished || record.pytest?.result === "error") process.exitCode = 1;
}

if (/[\\/]ship\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((error: unknown) => {
    console.error(`ship: ${error instanceof Error ? clean(error.message) : "unknown error"}`);
    process.exitCode = 1;
  });
}
