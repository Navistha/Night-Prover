import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpecInput } from "../state/store.js";
import { PlanLimitError } from "../tirion.js";
import { ID, specsSaved, specWriter, type WriteSpecs } from "./spec_writer.js";

// Work dirs must be inside the repo; .np-work/ is gitignored.
const np = fileURLToPath(new URL("../../../.np-work/", import.meta.url));
mkdirSync(np, { recursive: true });
const tmp = mkdtempSync(join(np, "test-spec-writer-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const workDir = () => `.np-work/${basename(tmp)}/${++n}`;

const fn: SpecInput = { target: "pkg/mod.py::f", source: "def f(x): return x", docstring: "", imports: [], nearby: [] };
const good = (slug: string) => ({
  id: `pkg.mod.f#${slug}`, target: "pkg/mod.py::f", claim: "c", strategy: "strategies = {}", check: "def check(): pass",
  bins: [{ name: "a", predicate: "x > 0" }], state: "proposed", round: 1, rewrites: 0, history: [],
});

// Fake agent: each call returns the next reply, or throws it when it is an Error.
function fake(...replies: (unknown[] | Error)[]) {
  const calls: string[] = [];
  const write: WriteSpecs = async (_fn, cwd) => {
    const r = replies[calls.length];
    calls.push(cwd);
    if (r instanceof Error) throw r;
    return r;
  };
  return { write, calls };
}
const noLog = () => {};

test("PROPOSED properties in the pipeline's states, Tirion run in the target checkout", async () => {
  const f = fake([good("a"), good("b")]);
  const props = await specWriter(fn, "/checkout", noLog, f.write, workDir());
  assert.deepEqual(f.calls, ["/checkout"]);
  assert.deepEqual(props.map((p) => p.id), ["pkg.mod.f#a", "pkg.mod.f#b"]);
  for (const p of props) {
    assert.equal(p.state, "PROPOSED");
    assert.equal(p.round, 1);
    assert.equal(p.rewrites, 0);
    assert.deepEqual(p.history.map((h) => [h.state, h.note]), [["PROPOSED", "written by spec_writer"]]);
  }
  const schema = JSON.parse(readFileSync(new URL("../../../contracts/property.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(props[0]).sort(), [...schema.required].sort());
});

test("a method's properties are kept, and the ID pattern is the contract's", async () => {
  const method = { ...fn, target: "pkg/mod.py::Broker.submit" };
  const f = fake([{ ...good("a"), id: "pkg.mod.Broker.submit#a" }]);
  const [p] = await specWriter(method, "/c", (m) => assert.fail(m), f.write, workDir());
  const { id, target } = JSON.parse(readFileSync(new URL("../../../contracts/property.schema.json", import.meta.url), "utf8")).properties;
  assert.equal(ID.source, id.pattern);
  assert.match(p.id, new RegExp(id.pattern));
  assert.equal(p.target, method.target);
  assert.match(p.target, new RegExp(target.pattern));
});

test("drops properties that break the contract, duplicates and ids of another function", async () => {
  const logged: string[] = [];
  const f = fake([good("a"), good("a"), { ...good("b"), id: "other.g#b" }, { ...good("c"), check: "" }, { ...good("d"), bins: [{ name: "x", predicate: "a\nb" }] }]);
  const props = await specWriter(fn, "/c", (m) => logged.push(m), f.write, workDir());
  assert.deepEqual(props.map((p) => p.id), ["pkg.mod.f#a"]);
  assert.equal(logged.length, 4);
});

test("error then success: retried once and logged", async () => {
  const f = fake(new Error("tirion exited 1: boom\nmore"), [good("a")]);
  const logged: string[] = [];
  const props = await specWriter(fn, "/c", (m) => logged.push(m), f.write, workDir());
  assert.equal(props.length, 1);
  assert.deepEqual(logged, ["pkg/mod.py::f: the spec writer hit an error, trying once more - tirion exited 1: boom"]);
});

test("no usable property counts as an error", async () => {
  const f = fake([{ id: "bad" }], [good("a")]);
  const props = await specWriter(fn, "/c", noLog, f.write, workDir());
  assert.equal(f.calls.length, 2);
  assert.equal(props.length, 1);
});

test("failing twice: no properties, nothing saved, so the next run tries again", async () => {
  const dir = workDir();
  const logged: string[] = [];
  const props = await specWriter(fn, "/c", (m) => logged.push(m), fake(new Error("a"), new Error("b")).write, dir);
  assert.deepEqual(props, []);
  assert.equal(specsSaved(fn, dir), false);
  assert.match(logged[1], /failed twice - b$/);
});

test("a plan limit stops the run without a retry", async () => {
  const f = fake(new PlanLimitError("limit"));
  await assert.rejects(specWriter(fn, "/c", noLog, f.write, workDir()), PlanLimitError);
  assert.equal(f.calls.length, 1);
});

test("rerunning loads the saved properties without asking Tirion", async () => {
  const dir = workDir();
  const f = fake([good("a")]);
  const first = await specWriter(fn, "/c", noLog, f.write, dir);
  assert.equal(specsSaved(fn, dir), true);
  const second = await specWriter(fn, "/c", noLog, f.write, dir);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(second, first);
});

test("paths outside the repo stop the run", async () => {
  await assert.rejects(specWriter(fn, "/c", noLog, fake([good("a")]).write, "../elsewhere"), /must be inside/);
});
