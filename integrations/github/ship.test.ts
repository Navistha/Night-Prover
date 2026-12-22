// npx --prefix orchestrator tsx --test integrations/github/ship.test.ts
// The pytest case needs a Python with pytest and hypothesis: NP_PYTHON, or else python. Without one it is skipped.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { git, importName, parseTargetYaml } from "../sonar/scout.ts";
import { addWorktree, importPaths, issueBody, measureCoverage, pythonInputs, readProperty, runPytest, setAsideTest, testFromReply } from "./ship.ts";

const yaml = (extra = "") => `repo: https://github.com/o/r\nsonar_organization: o\nsonar_project_key: k\n${extra}`;
const CHECK = "from np_demo.maths import double\n\ndef check(x):\n    assert double(x) == x + x\n";
const property = {
  id: "src.np_demo.maths.double#adds-itself", target: "src/np_demo/maths.py::double", claim: "c", state: "VACUITY_CHECKED",
  strategy: "from hypothesis import strategies as st\nstrategies = {'x': st.integers()}\n", check: CHECK,
  bins: [{ name: "any", predicate: "True" }],
};

test("python_path: default, tidied, and refused outside the repo", () => {
  assert.equal(parseTargetYaml(yaml()).pythonPath, ".");
  for (const [given, expected] of [[".", "."], ["src", "src"], ["./src/", "src"], ["lib/python", "lib/python"]]) {
    assert.equal(parseTargetYaml(yaml(`python_path: ${given}\n`)).pythonPath, expected);
  }
  for (const bad of ["..", "../x", "src/../..", "/etc", "C:/x", "a\\b"]) {
    assert.throws(() => parseTargetYaml(yaml(`python_path: ${bad}\n`)), /python_path/, bad);
  }
});

test("property schema: a target is a function or Class.method, and nothing else", (t) => {
  const root = mkdtempSync(join(tmpdir(), "np-schema-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "property.json");
  const read = (target: string) => {
    const id = `src.broker.${target.split("::")[1]}#keeps-cash`;
    writeFileSync(path, JSON.stringify({ ...property, id, target, round: 1, rewrites: 0, history: [] }));
    return readProperty(path);
  };
  for (const good of ["src/broker.py::submit", "src/broker.py::SimulatedBroker.submit", "src/broker.py::_Broker.__init__"]) {
    assert.equal(read(good).target, good);
  }
  for (const bad of ["src/broker.py::A.b.c", "src/broker.py::A.", "src/broker.py::.b", "src/broker.py::A.1b", "src/broker.txt::A.b"]) {
    assert.throws(() => read(bad), /property\.target does not match/, bad);
  }
});

test("import name: without python_path, and only when that changes it", () => {
  assert.equal(importName("src/pkg/mod.py", "src"), "pkg.mod");
  assert.equal(importName("src/pkg/__init__.py", "src"), "pkg");
  assert.equal(importName("pkg/mod.py", "."), undefined);
  assert.equal(importName("tools/mod.py", "src"), undefined);
});

test("repro snippet: adds python_path only when there is one", () => {
  const body = (pythonPath: string) => issueBody(property, { explanation: "e" }, [["x", "1"]], pythonPath);
  assert.ok(body("src").includes('repository.\nimport sys\nsys.path.insert(0, "src")\nfrom np_demo.maths import double\n'));
  assert.ok(body(".").includes("repository.\nfrom np_demo.maths import double\n"));
});

test("test from a reply: the last python block, else the last plain one, with \\n and one trailing newline", () => {
  const block = (language: string, code: string) => `\`\`\`${language}\n${code}\n\`\`\`\n`;
  assert.equal(testFromReply(`Here it is:\n${block("python", "a = 1\n\nb = 2")}Done.`), "a = 1\n\nb = 2\n");
  assert.equal(testFromReply(block("python", "old") + block("py", "new") + block("", "output") + block("json", "{}")), "new\n");
  assert.equal(testFromReply(block("", "first") + block("", "second") + block("bash", "ls")), "second\n");
  assert.equal(testFromReply("```python\r\na = 1\r\nb = 2\r\n\r\n\r\n```\r\n"), "a = 1\nb = 2\n");
  assert.equal(testFromReply(block("python", "s = '```'")), "s = '```'\n");
  for (const none of ["", "no code", block("json", "{}"), block("python", ""), "```python\ncut off"]) {
    assert.equal(testFromReply(none), undefined, none);
  }
});

test("import paths: the worktree first, then the stubs, and only if that folder exists", (t) => {
  const root = mkdtempSync(join(tmpdir(), "np-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, "wt");
  const stubs = join(root, "stubs");
  assert.deepEqual(importPaths(worktree, "src", stubs), [join(worktree, "src"), worktree]);
  mkdirSync(stubs);
  assert.deepEqual(importPaths(worktree, "src", stubs), [join(worktree, "src"), worktree, stubs]);
  assert.deepEqual(importPaths(worktree, ".", stubs), [worktree, stubs]);
});

test("a repeated attempt sets the old test aside, but no other work", (t) => {
  const root = mkdtempSync(join(tmpdir(), "np-again-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [clone, worktree, backup] = [join(root, "clone"), join(root, "wt"), join(root, "ship", "old.py")];
  const testPath = join(worktree, "tests", "test_x.py");
  mkdirSync(clone);
  git(["init", "--quiet"], clone);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "base"], clone);
  const attempt = () => {
    setAsideTest(worktree, "tests/test_x.py", backup);
    addWorktree(clone, worktree, "np/x");
  };
  const writeTest = () => {
    mkdirSync(join(worktree, "tests"), { recursive: true });
    writeFileSync(testPath, "old\n");
  };

  attempt(); // nothing there yet
  writeTest();
  attempt();
  assert.ok(!existsSync(testPath));
  assert.equal(readFileSync(backup, "utf8"), "old\n");

  writeTest();
  writeFileSync(join(worktree, "notes.txt"), "mine\n");
  assert.throws(attempt, /An earlier run left work/);
  assert.ok(existsSync(testPath));
  assert.ok(existsSync(join(worktree, "notes.txt")));
});

const python = process.env.NP_PYTHON || "python";
function hasPytest(): boolean {
  try {
    execFileSync(python, ["-c", "import pytest, hypothesis"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function hasIssuePackages(): boolean {
  try {
    execFileSync(python, ["-c", "import hypothesis, numpy, pandas"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("issue inputs: a 10**309 counterexample saved as digits is an int again, a digit string stays a string", { skip: !hasIssuePackages() && "no Python with hypothesis, numpy and pandas" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "np-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const huge = `1${"0".repeat(309)}`; // what workers/prover to_json saves for 10**309
  const inputsFor = (strategy: string, value: unknown, repr: string) => {
    const saved = { verdict: "REAL_BUG" as const, explanation: "e", failing_input: { x: value }, input_repr: repr }; // as triage.ts saves it
    const p = { ...property, strategy: `from hypothesis import strategies as st\nstrategies = {'x': ${strategy}}\n` };
    return pythonInputs(python, root, p, { ...saved, json: JSON.stringify(saved) }, ".");
  };
  assert.deepEqual(inputsFor("st.integers()", huge, `{'x': ${huge}}`), [["x", huge]]);
  assert.deepEqual(inputsFor("st.integers()", `-${huge}`, `{'x': -${huge}}`), [["x", `-${huge}`]]);
  assert.deepEqual(inputsFor("st.lists(st.integers())", [huge, 1], `{'x': [${huge}, 1]}`), [["x", `[${huge}, 1]`]]);
  assert.deepEqual(inputsFor("st.text()", huge, `{'x': '${huge}'}`), [["x", `'${huge}'`]]);
  assert.deepEqual(inputsFor("st.text()", "12", "{'x': '12'}"), [["x", "'12'"]]);
  assert.deepEqual(inputsFor("st.integers()", huge, ""), [["x", `'${huge}'`]]); // a verdict saved before input_repr: as before
});

test("pytest and the coverage run import code from src/", { skip: !hasPytest() && "no Python with pytest and hypothesis" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "np-ship-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["src/np_demo", "tests"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "src/np_demo/__init__.py"), "");
  writeFileSync(join(root, "src/np_demo/maths.py"), "def double(x):\n    return x * 2\n");
  writeFileSync(join(root, "tests/test_demo.py"), `${CHECK}\ndef test_it():\n    check(3)\n`);

  const passed = await runPytest(python, root, "tests/test_demo.py", "src");
  assert.equal(passed.result, "passed", passed.output);
  assert.equal((await runPytest(python, root, "tests/test_demo.py", ".")).result, "error"); // so the setting is what makes it work
  assert.deepEqual(measureCoverage(python, root, property, "src").binsHit, ["any"]);
});
