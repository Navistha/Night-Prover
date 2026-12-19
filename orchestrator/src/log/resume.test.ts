import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { jobDir, proverFinished } from "../stages/prover.js";
import { move, type Property } from "../state/store.js";
import { insideRepo } from "../worker.js";
import { resumeInfo } from "./resume.js";

mkdirSync(insideRepo(".np-work"), { recursive: true });
const tmp = mkdtempSync(insideRepo(".np-work/test-resume-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const workDir = `.np-work/${basename(tmp)}`;

const proposed = (slug: string): Property =>
  move({ id: `m.f#${slug}`, target: "m.py::f", claim: "c", strategy: "s", check: "k", bins: [], state: "", round: 1, rewrites: 0, history: [] }, "PROPOSED", "");
const attacking = (slug: string) => move(proposed(slug), "ATTACKING", "");
const held = (slug: string) => move(attacking(slug), "HELD", "");
const checked = (slug: string) => move(held(slug), "VACUITY_CHECKED", "");
const message = (...props: Property[]) => resumeInfo(props, (p) => proverFinished(p, workDir)).message;
function saveResult(p: Property, status: string) {
  mkdirSync(jobDir(p, workDir), { recursive: true });
  writeFileSync(join(jobDir(p, workDir), "result.json"), JSON.stringify({ status }));
}

test("2 finished, 1 only started, 1 not started: 2 of 4", () => {
  assert.match(message(held("a"), held("b"), attacking("c"), proposed("d")), /during the Prover step, at property 3 of 4: 2 of 4 had already finished/);
});

test("a saved result for the current round counts as finished; an ERROR or an older round does not", () => {
  const saved = attacking("saved");
  saveResult(saved, "HELD");
  const error = attacking("error");
  saveResult(error, "ERROR");
  const old = attacking("old");
  saveResult(old, "BROKEN");
  assert.match(message(held("a"), saved, error, { ...old, round: 2 }), /: 2 of 4 had already finished/);
});

test("later steps count their own progress", () => {
  assert.match(message(checked("a"), held("b"), held("c"), held("d")), /during the Vacuity step, at property 2 of 4: 1 of 4/);
  assert.match(message(held("a"), move(attacking("b"), "BROKEN", "")), /during the Triage step, at property 2 of 2: 1 of 2/);
  assert.match(message(move(checked("a"), "SHIPPED", ""), checked("b")), /during the Shipper step, at property 2 of 2: 1 of 2/);
  assert.match(message(proposed("a"), proposed("b")), /before the Prover step: 2 properties/);
  assert.match(message(), /before any property/);
});
