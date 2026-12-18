// Checks how many gold property ideas the Spec Writer finds on its own.
// Usage: tsx agents/eval.ts <target-repo-checkout> <out-dir> <absolute-path-to-python>
// The checkout must be outside Night-Rover so the Spec Writer can never read agents/examples/gold.
// Results are saved per function in out-dir, so a rerun skips finished work; delete a file to redo it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askTirion } from "../orchestrator/src/tirion.js";
import { writeSpecs, type Property } from "./spec_writer/run.js";

type Match = { match: number | null; why: string }; // match: 1-based index into generated, per gold property
type Saved = { generated?: Property[]; matches?: Match[] };

const EXTRACT = `
import ast, json, sys
path, name = sys.argv[1], sys.argv[2]
text = open(path).read()
tree = ast.parse(text)
funcs = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
fn = next(n for n in funcs if n.name == name)
print(json.dumps({
    "source": ast.get_source_segment(text, fn),
    "docstring": ast.get_docstring(fn) or "",
    "imports": [ast.get_source_segment(text, n) for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom))],
    "nearby": [n.name for n in funcs if n.name != name],
}))
`;

const nightRover = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const goldDir = fileURLToPath(new URL("./examples/gold/", import.meta.url));
const [repoArg, outArg, python] = process.argv.slice(2);
if (!repoArg || !outArg || !python) throw new Error("usage: eval.ts <target-repo-checkout> <out-dir> <absolute-path-to-python>");
// An absolute interpreter path, so nothing is looked up through PATH.
if (!isAbsolute(python)) throw new Error("eval: the Python interpreter must be an absolute path");
const [repo, out] = [resolve(repoArg), resolve(outArg)];
if (repo === nightRover || repo.startsWith(nightRover + "/")) throw new Error("eval: checkout must be outside Night-Rover");

const show = (ps: Property[], tag: string) =>
  ps.map((p, i) => `${tag}${i + 1}. ${p.claim}\nStrategy:\n\`\`\`python\n${p.strategy}\`\`\`\nCheck:\n\`\`\`python\n${p.check}\`\`\``).join("\n\n");

async function judge(golds: Property[], generated: Property[]): Promise<Match[]> {
  const prompt = `Compare two sets of properties (rules a Python function must always obey). For each reference property, find the candidate with the same meaning, if any.

Two properties have the same meaning when they assert the same rule, so that a bug breaking one would also break the other, even if worded or coded differently, and the candidate's strategy reaches the inputs that would show such a bug. A candidate asserting a stronger rule that includes the reference rule counts. A candidate that only touches the same output or argument but checks something different does not.

Reply with only a JSON array, one object per reference property in order, no prose and no code fences:
[{"ref": 1, "match": <candidate number or null>, "why": "<one short sentence>"}]

## Reference properties

${show(golds, "R")}

## Candidate properties

${show(generated, "C")}
`;
  const { final_text } = await askTirion({ prompt, files: [], cwd: repo, mode: "ask", timeoutS: 600 });
  const arr = JSON.parse(final_text.slice(final_text.indexOf("["), final_text.lastIndexOf("]") + 1));
  return golds.map((_, i) => {
    const e = arr.find((x: { ref?: number }) => x.ref === i + 1);
    const ok = Number.isInteger(e?.match) && e.match >= 1 && e.match <= generated.length;
    return { match: ok ? e.match : null, why: String(e?.why ?? "no verdict from judge") };
  });
}

const gold = new Map<string, Property[]>();
for (const f of readdirSync(goldDir).filter((f) => f.endsWith(".json")).sort()) {
  const p: Property = JSON.parse(readFileSync(join(goldDir, f), "utf8"));
  gold.set(p.target, [...(gold.get(p.target) ?? []), p]);
}

mkdirSync(out, { recursive: true });
const rows: string[] = [];
const extra: string[] = [];
const missed: string[] = [];
let hits = 0;
let total = 0;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

for (const [target, golds] of gold) {
  const file = join(out, target.replace(/[^A-Za-z0-9_.]/g, "_") + ".json");
  const saved: Saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (!saved.generated) {
    const [path, name] = target.split("::");
    const r = spawnSync(python, ["-I", "-c", EXTRACT, join(repo, path), name], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`eval: cannot read ${target}: ${r.stderr}`);
    saved.generated = await writeSpecs({ target, ...JSON.parse(r.stdout) }, repo);
    writeFileSync(file, JSON.stringify(saved, null, 2));
  }
  if (!saved.matches) {
    saved.matches = await judge(golds, saved.generated);
    writeFileSync(file, JSON.stringify(saved, null, 2));
  }
  const { generated, matches } = saved;
  const fn = target.split("::")[1];
  golds.forEach((g, i) => {
    const m = matches[i].match;
    total++;
    if (m) hits++;
    else missed.push(`- ${fn}: ${g.claim} (${matches[i].why})`);
    rows.push(`| ${fn} | ${cell(g.claim)} | ${m ? cell(generated[m - 1].claim) : "-"} | ${m ? "yes" : "no"} |`);
  });
  generated.forEach((p, i) => {
    if (!matches.some((m) => m.match === i + 1)) extra.push(`- ${fn}: ${p.claim}`);
  });
}

console.log("| function | gold claim | generated claim | matched |\n|---|---|---|---|");
console.log(rows.join("\n"));
console.log(`\n${hits} of ${total} gold properties matched.\n\nMissed gold ideas:\n${missed.join("\n") || "(none)"}`);
console.log(`\nGenerated claims with no gold match:\n${extra.join("\n") || "(none)"}`);
