// Usage: npx tsx orchestrator/src/pipeline.ts targets/<name>.yaml
// scout -> spec_writer -> prover (rounds) <-> triage -> vacuity -> shipper -> reporter.
// State is saved after every property change; a rerun skips work already done (contracts/states.md).
// Every event is logged to runs/<date>/run.log and runs/<date>/events.jsonl (log/log.ts).
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { move, openState, type Property, type Target } from "./state/store.js";
import { openLog, stamp, WORDS } from "./log/log.js";
import { scout } from "./stages/scout.js";
import { specWriter } from "./stages/spec_writer.js";
import { prover } from "./stages/prover.js";
import { triage, triaged } from "./stages/triage.js";
import { vacuity } from "./stages/vacuity.js";
import { shipper } from "./stages/shipper.js";
import { reporter } from "./stages/reporter.js";

const arg = process.argv[2];
if (!arg) throw new Error("usage: pipeline.ts targets/<name>.yaml");
// Only files inside the repo's targets/ folder are accepted (no ../ or absolute paths elsewhere).
const targetsDir = realpathSync(fileURLToPath(new URL("../../targets/", import.meta.url)));
const yamlPath = realpathSync(arg);
if (!yamlPath.startsWith(targetsDir + sep)) throw new Error(`target file '${arg}' must be inside ${targetsDir}`);
const cfg = parse(readFileSync(yamlPath, "utf8"));
const name = basename(yamlPath).replace(/\.ya?ml$/, "");
const runsRoot = fileURLToPath(new URL("../../runs/", import.meta.url));
const runDir = join(runsRoot, name);
mkdirSync(runDir, { recursive: true });
const target: Target = { name, repo: cfg.repo, include: cfg.include ?? [], exclude: cfg.exclude ?? [], runDir };

const logger = openLog(runsRoot);
const started = Date.now();
process.on("SIGINT", () => {
  logger.event("Pipeline", "interrupted", "Run stopped by Ctrl+C. All finished work is saved; run the same command again to resume.");
  process.exit(130);
});

try {
  const st = await openState(join(runDir, "state.json"), name);
  const all = () => [...st.props.values()];
  logger.event("Pipeline", "run_start", `Run started on target ${name} (${target.repo}). ${st.props.size} properties saved from earlier runs.`, {
    target: name, repo: target.repo, saved: st.props.size,
  });

  // The last run never logged "finished": it was killed or crashed. Say where it stopped.
  if (st.lastRun?.status === "running") {
    const props = all();
    const lastAt = (p: Property) => p.history.at(-1)?.at ?? "";
    const last = props.reduce<Property | undefined>((a, p) => (!a || lastAt(p) > lastAt(a) ? p : a), undefined);
    // Stages work breadth-first, so progress is "how many properties already got past the step that was running".
    const STEP: Record<string, [number, string]> = {
      PROPOSED: [0, "SpecWriter"], ATTACKING: [1, "Prover"], HELD: [2, "Prover"], BROKEN: [2, "Prover"], INCONCLUSIVE: [2, "Prover"],
      VACUITY_CHECKED: [3, "Vacuity"], SHIPPED: [4, "Shipper"], REJECTED: [4, "Shipper"],
    };
    const rank = (p: Property) => STEP[p.state]?.[0] ?? 0;
    const done = last ? props.filter((p) => rank(p) >= rank(last)).length : 0;
    const at = Math.min(done + 1, props.length);
    const message = last
      ? `Resumed after crash during the ${STEP[last.state]?.[1] ?? last.state} step, at property ${at} of ${props.length}: ${done} of ${props.length} had already finished that step (last saved: ${last.id} ${WORDS[last.state] ?? last.state} at ${stamp(new Date(lastAt(last)))}). Finished work is kept and will not be redone.`
      : "Resumed after crash before any property was written.";
    logger.event("Pipeline", "resume", message, { step: STEP[last?.state ?? ""]?.[1], at_property: at, total: props.length, last_property: last?.id, last_state: last?.state });
  }
  await st.saveRun("running");

  const save = async (p: Property, stage: string) => {
    await st.save(p);
    logger.change(stage, p);
  };

  // scout: once per run.
  let functions = st.functions;
  if (functions) {
    logger.event("Scout", "skip", `Skipped: ${functions.length} functions were already found in an earlier run.`);
  } else {
    functions = await st.saveFunctions(await scout(target));
    logger.event("Scout", "functions_found", `Found ${functions.length} functions to check: ${functions.map((f) => f.target).join(", ")}`, {
      functions: functions.map((f) => f.target),
    });
  }

  // spec_writer: functions that have no properties yet.
  for (const fn of functions) {
    if (all().some((p) => p.target === fn.target)) continue;
    for (const p of await specWriter(fn)) await save(p, "SpecWriter");
  }

  // prover rounds, with triage sending rewrites back to PROPOSED.
  while (st.pick("PROPOSED", "ATTACKING").length || st.pick("BROKEN").some((p) => !triaged(p))) {
    for (const p of st.pick("PROPOSED", "ATTACKING")) {
      const attacking = p.state === "ATTACKING" ? p : move(p, "ATTACKING", "Hypothesis and CrossHair are trying to break it");
      if (attacking !== p) await save(attacking, "Prover");
      await save(await prover(attacking), "Prover");
    }
    for (const p of st.pick("BROKEN").filter((p) => !triaged(p))) await save(await triage(p), "Triage");
  }

  for (const p of st.pick("HELD", "INCONCLUSIVE")) await save(await vacuity(p), "Vacuity");
  for (const p of st.pick("VACUITY_CHECKED")) await save(await shipper(p), "Shipper");
  await reporter(all(), target);
  logger.event("Reporter", "report_written", `Report written to runs/${name}/report.md`);

  const count = (f: (p: Property) => boolean) => all().filter(f).length;
  const shipped = count((p) => p.state === "SHIPPED");
  const rejected = count((p) => p.state === "REJECTED");
  const bugs = count((p) => p.state === "BROKEN" && triaged(p));
  const secs = Math.round((Date.now() - started) / 1000);
  logger.event("Pipeline", "run_end", `Run finished in ${secs}s: ${all().length} properties, ${shipped} shipped, ${rejected} rejected, ${bugs} real bugs found.`, {
    total: all().length, shipped, rejected, real_bugs: bugs, seconds: secs,
  });
  await st.saveRun("finished");
} catch (e) {
  const error = e instanceof Error ? e.message : String(e);
  logger.event("Pipeline", "crash", `Run crashed: ${error}. All finished work is saved; run the same command again to resume.`, { error });
  process.exitCode = 1;
}
