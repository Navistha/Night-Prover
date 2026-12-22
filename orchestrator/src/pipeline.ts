// Usage: npx tsx orchestrator/src/pipeline.ts targets/<name>.yaml [--hours 7] [--reserve-min 45] [--retry-vacuity]
// scout -> spec_writer -> prover (rounds) <-> triage -> deeper prover rounds -> vacuity -> shipper -> reporter.
// Deeper rounds run until --reserve-min minutes before the deadline, which is --hours after the start (budget.ts).
// --retry-vacuity checks properties again that were rejected only because their vacuity check could not run.
// State is saved after every property change; a rerun skips work already done (contracts/states.md).
// Every event is logged to runs/<date>/run.log and runs/<date>/events.jsonl (log/log.ts).
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { move, openState, type Property, type Target } from "./state/store.js";
import { addBins, deadlineFor, deepen, isDeeper, parseOptions, realClock, withPlanLimit } from "./budget.js";
import { openLog, stamp } from "./log/log.js";
import { resumeInfo } from "./log/resume.js";
import { scout } from "./stages/scout.js";
import { specsSaved, specWriter } from "./stages/spec_writer.js";
import { maxExamples, prover } from "./stages/prover.js";
import { triage, triaged } from "./stages/triage.js";
import { retryVacuity, vacuity } from "./stages/vacuity.js";
import { shipper } from "./stages/shipper.js";
import { reporter } from "./stages/reporter.js";
import { syncClone } from "../../integrations/sonar/scout.js";
import { onAiCall } from "./tirion.js";

const { target: arg, hours, reserveMin, retryVacuity: retry } = parseOptions(process.argv.slice(2));
// Only files inside the repo's targets/ folder are accepted (no ../ or absolute paths elsewhere).
const targetsDir = realpathSync(fileURLToPath(new URL("../../targets/", import.meta.url)));
const yamlPath = realpathSync(arg);
if (!yamlPath.startsWith(targetsDir + sep)) throw new Error(`target file '${arg}' must be inside ${targetsDir}`);
const cfg = parse(readFileSync(yamlPath, "utf8"));
const name = basename(yamlPath).replace(/\.ya?ml$/, "");
const runsRoot = fileURLToPath(new URL("../../runs/", import.meta.url));
const runDir = join(runsRoot, name);
mkdirSync(runDir, { recursive: true });
const target: Target = {
  name,
  yaml: relative(dirname(targetsDir), yamlPath).replaceAll("\\", "/"),
  repo: cfg.repo,
  include: cfg.include ?? [],
  exclude: cfg.exclude ?? [],
  runDir,
  // Optional keys in the target yaml.
  proverTimeoutS: cfg.prover_timeout_s ?? 300,
  proverMaxExamples: cfg.prover_max_examples ?? 16000,
};

const logger = openLog(runsRoot);
// Every Tirion call of the Spec Writer and Triage; ship.ts runs on its own and keeps its calls in its ship records.
onAiCall(({ stage, cost_usd, session_id }) =>
  logger.event(stage, "ai_call", `Asked Tirion (session ${session_id || "unknown"}), estimated cost $${cost_usd.toFixed(4)}.`, { cost_usd, session_id }),
);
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
    const { message, data } = resumeInfo(all());
    logger.event("Pipeline", "resume", message, data);
  }
  // Time budget: a resumed run keeps the deadline of the run it continues.
  const { deadline, reused } = deadlineFor(st.lastRun, started, hours);
  const stopAt = deadline - reserveMin * 60_000;
  logger.event("Pipeline", "time_budget", `Deadline ${stamp(new Date(deadline))}${reused ? ", kept from the run that did not finish" : ""}. Deeper rounds may start until ${stamp(new Date(stopAt))}.`, {
    deadline: new Date(deadline).toISOString(), reused, reserve_min: reserveMin,
  });
  await st.saveRun("running", deadline);

  // For every step that asks Claude: at the plan limit it pauses and retries, and gives undefined if the deadline passes first.
  const ai = <T>(stage: string, step: () => Promise<T>) =>
    withPlanLimit(step, deadline, realClock, (kind, m, data) => logger.event(stage, kind, m, data));

  const save = async (p: Property, stage: string) => {
    await st.save(p);
    logger.change(stage, p);
  };

  if (retry) {
    for (const p of st.pick("REJECTED")) {
      const held = retryVacuity(p);
      if (held) await save(held, "Vacuity");
    }
  }

  // scout: once per run.
  let functions = st.functions;
  if (functions) {
    logger.event("Scout", "skip", `Skipped: ${functions.length} functions were already found in an earlier run.`, {
      functions: functions.map((f) => f.target),
    });
  } else {
    functions = await st.saveFunctions(await scout(target));
    logger.event("Scout", "functions_found", `Found ${functions.length} functions to check: ${functions.map((f) => f.target).join(", ")}`, {
      functions: functions.map((f) => f.target),
    });
  }

  // Spec writer and triage run Tirion in the target checkout, never in Night-Rover, so the model cannot see the gold properties.
  const checkout = resolve(syncClone(target.repo));
  const sources = new Map(functions.map((f) => [f.target, f.source]));

  // spec_writer: written properties are saved per function in .np-work/specs/, so a resume adds any that were not stored yet.
  for (const fn of functions) {
    if (!specsSaved(fn) && all().some((p) => p.target === fn.target)) continue; // written before specs were saved
    const specs = await ai("SpecWriter", () => specWriter(fn, checkout, (m) => logger.event("SpecWriter", "warning", m, { function: fn.target })));
    for (const p of (specs ?? []).filter((p) => !st.props.has(p.id))) await save(p, "SpecWriter");
  }

  // prover rounds, with triage sending rewrites back to PROPOSED. Also runs each deeper round below.
  const notTriaged = new Set<string>(); // still at the plan limit at the deadline: they stay BROKEN for the next run
  const toTriage = () => st.pick("BROKEN").filter((p) => !triaged(p) && !notTriaged.has(p.id));
  const proveAndTriage = async () => {
    while (st.pick("PROPOSED", "ATTACKING").length || toTriage().length) {
      for (const p of st.pick("PROPOSED", "ATTACKING")) {
        let attacking = p;
        if (p.state === "PROPOSED") {
          // A rewritten property gets a new round, so its job_id never matches the old version's saved result.
          const round = p.history.some((h) => h.state === "ATTACKING") ? p.round + 1 : p.round;
          const budget = maxExamples(round, target.proverMaxExamples).toLocaleString("en-US");
          attacking = move({ ...p, round }, "ATTACKING", `Hypothesis is trying to break it with up to ${budget} inputs`);
          await save(attacking, "Prover");
        }
        const deeper = isDeeper(attacking); // only deeper rounds use --bins-first
        const found = await prover(attacking, target, (m) => logger.event("Prover", "retry", m, { property: p.id }), undefined, undefined, deeper);
        await save(deeper ? addBins(attacking, found) : found, "Prover");
      }
      for (const p of toTriage()) {
        const log = (m: string) => logger.event("Triage", "warning", m, { property: p.id });
        const verdict = await ai("Triage", () => triage(p, sources.get(p.target) ?? "", checkout, log));
        if (verdict) await save(verdict, "Triage");
        else notTriaged.add(p.id);
      }
    }
  };
  await proveAndTriage();

  // Use the time that is left for deeper rounds on what has not broken yet.
  await deepen({
    stopAt,
    clock: realClock,
    cap: target.proverMaxExamples,
    waiting: () => st.pick("HELD", "INCONCLUSIVE"),
    run: async (attacking) => {
      await save(attacking, "Prover");
      await proveAndTriage();
    },
    log: (kind, m, data) => logger.event("Prover", kind, m, data),
  });

  for (const p of st.pick("HELD", "INCONCLUSIVE")) {
    await save(await vacuity(p, target, (m) => logger.event("Vacuity", "retry", m, { property: p.id })), "Vacuity");
  }
  // Real bugs become GitHub issues, vetted properties become PRs. Properties without a final outcome stay as they are.
  const toShip = () => [...st.pick("BROKEN").filter((p) => p.verdict_path && !p.issue_url), ...st.pick("VACUITY_CHECKED")];
  for (const p of toShip()) {
    const shipped = await ai("Shipper", () => shipper(p, target, (m) => logger.event("Shipper", "not_settled", m, { property: p.id })));
    if (shipped && shipped !== p) await save(shipped, "Shipper");
  }

  const count = (f: (p: Property) => boolean) => all().filter(f).length;
  const shipped = count((p) => p.state === "SHIPPED");
  const rejected = count((p) => p.state === "REJECTED");
  const bugs = count((p) => p.state === "BROKEN" && p.verdict_path !== undefined);
  const waiting = toShip().length;
  const secs = Math.round((Date.now() - started) / 1000);
  logger.event("Pipeline", "run_end", `Run finished in ${secs}s: ${all().length} properties, ${shipped} shipped, ${rejected} rejected, ${bugs} real bugs found${waiting ? `, ${waiting} still waiting to be shipped or filed` : ""}.`, {
    total: all().length, shipped, rejected, real_bugs: bugs, waiting, seconds: secs,
  });
  await st.saveRun("finished", deadline);

  // After run_end, so the report sees a finished run; nothing is logged after it, so the report CLI writes the same report.
  // A failure here does not undo the finished run: it is only printed.
  try {
    console.log(`Report written to ${await reporter(target)}`);
  } catch (e) {
    console.error(`The report could not be written: ${e instanceof Error ? e.message : String(e)}. Run integrations/report/report.ts to write it.`);
  }
} catch (e) {
  const error = e instanceof Error ? e.message : String(e);
  logger.event("Pipeline", "crash", `Run crashed: ${error}. All finished work is saved; run the same command again to resume.`, { error });
  process.exitCode = 1;
}
