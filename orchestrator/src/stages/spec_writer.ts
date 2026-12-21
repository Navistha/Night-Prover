import { existsSync, readFileSync } from "node:fs";
import { writeSpecs } from "../../../agents/spec_writer/run.js";
import type { Property, SpecInput } from "../state/store.js";
import { PlanLimitError } from "../tirion.js";
import { insideRepo, saveJson } from "../worker.js";

export type WriteSpecs = (fn: SpecInput, cwd: string) => Promise<unknown[]>;

// contracts/property.schema.json patterns
export const ID = /^[A-Za-z_][A-Za-z0-9_.]*\.[A-Za-z_][A-Za-z0-9_]*#[a-z0-9]+(-[a-z0-9]+)*$/;
const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
const isBin = (b: any) => text(b?.name) && typeof b?.predicate === "string" && /^[^\n]+$/.test(b.predicate);
// The parts of a property the model writes, checked against the contract.
export const wellFormed = (r: any) => text(r?.claim) && text(r?.strategy) && text(r?.check) && Array.isArray(r?.bins) && r.bins.every(isBin);

// The first line of an error, for a log line or a history note.
export const firstLine = (e: unknown) => {
  const line = (e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
};

// The model's properties for fn as pipeline properties in PROPOSED. Ones that do not fit the contract are dropped;
// none left is an error, so the call is tried again.
function toProperties(fn: SpecInput, raw: unknown[], log: (message: string) => void): Property[] {
  const [file, func] = fn.target.split("::");
  const prefix = `${file.replace(/\.py$/, "").replaceAll("/", ".")}.${func}#`;
  const at = new Date().toISOString();
  const seen = new Set<string>();
  const props: Property[] = [];
  for (const r of raw as any[]) {
    const id = r?.id;
    const ok = typeof id === "string" && ID.test(id) && id.startsWith(prefix) && !seen.has(id) && wellFormed(r);
    if (!ok) {
      log(`${fn.target}: dropped a property that does not fit the contract (id ${JSON.stringify(id)})`);
      continue;
    }
    seen.add(id);
    props.push({
      id,
      target: fn.target,
      claim: r.claim,
      strategy: r.strategy,
      check: r.check,
      bins: r.bins.map((b: any) => ({ name: b.name, predicate: b.predicate })),
      state: "PROPOSED",
      round: 1,
      rewrites: 0,
      history: [{ state: "PROPOSED", at, note: "written by spec_writer" }],
    });
  }
  if (!props.length) throw new Error(`spec_writer: no usable property for ${fn.target}`);
  return props;
}

const specsPath = (fn: SpecInput, workDir: string) => `${workDir}/specs/${fn.target.replace(/[^\w.#-]/g, "_")}.json`;

// Whether the spec writer's properties for fn are saved, so specWriter() would load them instead of asking Tirion.
export const specsSaved = (fn: SpecInput, workDir = ".np-work") => existsSync(insideRepo(specsPath(fn, workDir)));

// Writes PROPOSED properties for one function with agents/spec_writer (Tirion, ask mode, cwd = target checkout).
// The properties are saved to <workDir>/specs/ first, so a resume loads them instead of asking Tirion again.
// An error is retried once; after that the function gets no properties this run (logged) and is tried again next run.
// A Claude plan limit is thrown on at once: the pipeline pauses and calls again (budget.ts).
export async function specWriter(
  fn: SpecInput,
  cwd: string,
  log: (message: string) => void,
  write: WriteSpecs = writeSpecs,
  workDir = ".np-work",
): Promise<Property[]> {
  if (specsSaved(fn, workDir)) return JSON.parse(readFileSync(insideRepo(specsPath(fn, workDir)), "utf8"));

  const attempt = async () => toProperties(fn, await write(fn, cwd), log);
  let props: Property[];
  try {
    props = await attempt();
  } catch (e) {
    if (e instanceof PlanLimitError) throw e;
    log(`${fn.target}: the spec writer hit an error, trying once more - ${firstLine(e)}`);
    try {
      props = await attempt();
    } catch (e2) {
      if (e2 instanceof PlanLimitError) throw e2;
      log(`${fn.target}: no properties written this run, the spec writer failed twice - ${firstLine(e2)}`);
      return [];
    }
  }
  saveJson(workDir, "specs", fn.target, props);
  return props;
}
