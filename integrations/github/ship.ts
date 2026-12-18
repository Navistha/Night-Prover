// Step 1 of shipping a property: have Tirion write its pytest file, then run it.
//
//   npx tsx integrations/github/ship.ts <property.json> targets/<target>.yaml
//
// Run it from the repo root. It works in .np-work/worktrees/<slug> on branch
// np/<slug>, commits nothing, and records the outcome in .np-work/ship/<slug>.json.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, isAllowed, parseTargetYaml, syncClone } from "../sonar/scout.ts";
import { runTirion, type TirionCall, type TirionResult } from "./tirion-call.ts";

const WORK_DIR = resolve(".np-work");
const SCHEMA = resolve("contracts/property.schema.json");
const TIRION_TIMEOUT_SECONDS = 900;
const PYTEST_TIMEOUT_SECONDS = 600;
const EXIT_CONNECTION_LOST = 75;
const WINDOWS = process.platform === "win32";
const PY_VERSION = "-3.11"; // for the py launcher
const PACKAGES = ["pytest", "hypothesis", "pandas", "numpy"];

export interface ShipRecord {
  property: string;
  status: "tested" | "failed" | "rejected: touched source" | "rejected: check doesn't call target";
  reason?: string;
  branch: string;
  worktree?: string; // absent if discarded or never created
  testFile?: string;
  changedFiles: string[];
  pytest?: { result: "passed" | "failed" | "error"; summary: string; output: string };
  sessionIds: string[];
  costUsd?: number;
  at: string;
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
  check: string;
}

export function readProperty(path: string): Property {
  const property: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const errors = schemaErrors(property, JSON.parse(readFileSync(SCHEMA, "utf8")) as Schema);
  if (errors.length > 0) throw new Error(`${path} does not follow the property schema: ${errors.join("; ")}`);
  return property as Property;
}

// --- Worktree --------------------------------------------------------------

function addWorktree(clone: string, worktree: string, branch: string): void {
  // No --force or -D here: git itself refuses to drop an earlier run's test or commits.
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
  return [...new Set(`${tracked}${committed}${untracked}`.split("\0").filter(Boolean))].sort();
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
 * Makes sure .np-work/venv was built by `py -3.11` and has the packages, and
 * returns its Python. A venv from any other interpreter is deleted and rebuilt.
 */
export function ensureVenv(): string {
  const venv = join(WORK_DIR, "venv");
  const python = WINDOWS ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
  const stdio: ["ignore", "ignore", "inherit"] = ["ignore", "ignore", "inherit"];

  // In a venv, base_prefix is the install it was created from. Checked before anything is deleted.
  const origin = "import os, sys; print(os.path.normcase(os.path.realpath(sys.base_prefix)))";
  const wanted = pythonPrints("py", [PY_VERSION], origin);
  if (!wanted) throw new Error(`\`py ${PY_VERSION}\` does not run; \`py -0p\` lists the Pythons it can find`);
  if (pythonPrints(python, [], origin) !== wanted) {
    if (existsSync(venv)) {
      console.error(`Deleting ${venv}: it was not built by py ${PY_VERSION}`);
      rmSync(venv, { recursive: true, force: true, maxRetries: 3 });
    }
    console.error(`Creating ${venv} with py ${PY_VERSION}`);
    execFileSync("py", [PY_VERSION, "-m", "venv", venv], { stdio });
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

function runPytest(python: string, worktree: string, testFile: string): Promise<NonNullable<ShipRecord["pytest"]>> {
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
  // `-m pytest` runs the venv's own pytest and puts the worktree on sys.path, so the test can import the target.
  const args = ["-m", "pytest", "-q", "--color=no", "-p", "no:cacheprovider", "--rootdir", worktree, testFile];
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

// --- Step 1 ----------------------------------------------------------------

export async function writeTest(
  propertyPath: string,
  yamlPath: string,
  callTirion: TirionCall = runTirion,
): Promise<ShipRecord> {
  const property = readProperty(propertyPath);
  const target = parseTargetYaml(readFileSync(yamlPath, "utf8"));
  const [file, fn] = property.target.split("::");
  if (!isAllowed(file, target, fn)) throw new Error(`${property.target} is not allowed by ${yamlPath}`);

  const slug = property.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const branch = `np/${slug}`;
  const worktree = join(WORK_DIR, "worktrees", slug);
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
  const finish = (): ShipRecord => {
    const dir = join(WORK_DIR, "ship");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${slug}.json`), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  };

  if (!callsTarget(python, property.check, fn)) {
    record.status = "rejected: check doesn't call target";
    record.reason = `no call to ${fn} in the check code`;
    record.costUsd = 0; // Tirion was never asked
    return finish();
  }

  const clone = resolve(syncClone(target.repo));
  addWorktree(clone, worktree, branch);
  record.worktree = worktree;
  const base = git(["rev-parse", "HEAD"], worktree).trim();

  const ask = async (): Promise<TirionResult> => {
    const result = await callTirion({
      worktree,
      propertyFile: resolve(propertyPath),
      instruction:
        `Write one pytest file under tests/ named ${testName} that checks exactly this property, ` +
        "using its Hypothesis strategy and check code. Do not change any other file.",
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
  const testFile = `tests/${testName}`;
  if (!record.changedFiles.includes(testFile) || !existsSync(join(worktree, testFile))) {
    record.reason = `Tirion finished without writing ${testFile}`;
    return finish();
  }

  record.testFile = testFile;
  record.pytest = await runPytest(python, worktree, testFile);
  record.status = "tested";
  return finish();
}

function printSummary(record: ShipRecord): void {
  const line = (label: string, value: string) => console.log(`${label.padEnd(16)}${value}`);
  line("Property", record.property);
  line("Status", record.reason ? `${record.status} (${record.reason})` : record.status);
  line("Test file", record.testFile ?? "none");
  line("Pytest", record.pytest ? `${record.pytest.result}: ${record.pytest.summary}` : "not run");
  line("Tirion session", record.sessionIds.join(", ") || "none");
  line("Estimated cost", record.costUsd === undefined ? "unknown" : `$${record.costUsd.toFixed(4)}`);
  line("Worktree", record.worktree ?? (record.status === "rejected: touched source" ? "discarded" : "none"));
  if (record.pytest && record.pytest.result !== "passed") console.log(`\n${record.pytest.output}`);
}

async function main(): Promise<void> {
  const [propertyPath, yamlPath] = process.argv.slice(2);
  if (!propertyPath || !yamlPath) {
    throw new Error("Usage: npx tsx integrations/github/ship.ts <property.json> <target.yaml>");
  }
  const record = await writeTest(propertyPath, yamlPath);
  printSummary(record);
  // A failing property is a finding, not a failure of this step.
  if (record.status !== "tested" || record.pytest?.result === "error") process.exitCode = 1;
}

if (/[\\/]ship\.ts$/.test(process.argv[1] ?? "")) {
  main().catch((error: unknown) => {
    console.error(`ship: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  });
}
