import { existsSync, readFileSync, rmSync } from "node:fs";
import { contractProperty, move, type Property, type Target } from "../state/store.js";
import { PLAN_LIMIT, PlanLimitError } from "../tirion.js";
import { insideRepo, ROOT, runCommand, saveJson, WorkerTimeoutError, type Spawn } from "../worker.js";

// The fields used here of the record integrations/github/ship.ts saves in .np-work/ship/<slug>.json.
type ShipRecord = {
  property: string;
  status: string;
  reason?: string;
  pytest?: { result: "passed" | "failed" | "error"; summary: string };
  pr?: { url: string };
  gate?: { failedConditions: string[] };
  issue?: { url: string };
};

const SHIP = "integrations/github/ship.ts";
// Above the sum of ship.ts's own limits: two Tirion calls, pytest, the coverage run and the gate wait.
const TIMEOUT_S = 75 * 60;

// Same file name as slugOf() in ship.ts.
const slug = (id: string) => id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// The property after a final outcome, or undefined when the record is not final.
function settle(p: Property, r: ShipRecord): Property | undefined {
  if (p.state === "BROKEN") {
    if (r.status !== "REAL_BUG" || !r.issue) return undefined;
    // The last note is triage's "REAL_BUG: <explanation>".
    return move({ ...p, issue_url: r.issue.url }, "BROKEN", `${p.history.at(-1)?.note}; issue filed: ${r.issue.url}`);
  }
  if (r.status === "SHIPPED") return move(p, "SHIPPED", `quality gate passed, PR merged: ${r.pr?.url}`);
  if (r.status === "REJECTED") {
    return move(p, "REJECTED", `sonar gate failed: ${r.gate?.failedConditions.join("; ") || r.reason}; PR closed: ${r.pr?.url}`);
  }
  if (r.status.startsWith("rejected: ")) return move(p, "REJECTED", `${r.status.slice(10)} (${r.reason}); no PR was opened`);
  if (r.status === "tested" && r.pytest?.result === "failed") {
    return move(p, "REJECTED", `its pytest test failed: ${r.pytest.summary}; no PR was opened`);
  }
  return undefined;
}

// VACUITY_CHECKED -> SHIPPED | REJECTED, and BROKEN with a REAL_BUG verdict -> BROKEN with its issue filed.
// ship.ts exits 0 when it reached an outcome and 1 when it did not; its record says which, so the record decides.
// Without a final outcome the same property is returned and the reason is logged.
// A saved failure, or a test that pytest could not run, is run again if it published nothing (no PR, no issue).
// Any other saved record is used as it is.
export async function shipper(
  p: Property,
  target: Pick<Target, "yaml">,
  log: (message: string) => void,
  run: Spawn = runCommand,
  workDir = ".np-work",
): Promise<Property> {
  const bug = p.state === "BROKEN" && p.verdict_path !== undefined && !p.issue_url;
  if (!bug && p.state !== "VACUITY_CHECKED") return p;

  const recordPath = insideRepo(`${workDir}/ship/${slug(p.id)}.json`);
  const propertyPath = saveJson(workDir, "properties", p.id, contractProperty(p));
  const args = [SHIP, propertyPath, target.yaml, ...(bug ? [p.verdict_path!] : [])];

  const readRecord = (): ShipRecord | undefined => {
    if (!existsSync(recordPath)) return undefined;
    const record: ShipRecord = JSON.parse(readFileSync(recordPath, "utf8"));
    if (record.property !== p.id) throw new Error(`${recordPath} belongs to ${record.property}, not ${p.id}`);
    return record;
  };
  const unpublished = (r: ShipRecord) =>
    (r.status === "failed" || (r.status === "tested" && r.pytest?.result === "error")) && !r.pr && !r.issue;
  const planLimited = (r: ShipRecord) => r.status === "failed" && PLAN_LIMIT.test(r.reason ?? "");

  let ended = "";
  let record = readRecord();
  if (!record || (unpublished(record) && !planLimited(record))) {
    // ship.ts only notices this after it has paid for the test and saved a record.
    if (!bug && !process.env.SONAR_TOKEN?.trim()) {
      log(`${p.id}: not shipped, because SONAR_TOKEN is not set. Set it and run again.`);
      return p;
    }
    rmSync(recordPath, { force: true }); // or an old failure would pass for this attempt's result
    try {
      // The same as `npx tsx ship.ts ...`, but npx finds no tsx in the repo root and cannot be spawned directly on Windows.
      ended = `exit code ${await run(process.execPath, ["--import", import.meta.resolve("tsx"), ...args], ROOT, TIMEOUT_S * 1000)}`;
    } catch (e) {
      if (!(e instanceof WorkerTimeoutError)) throw e;
      ended = `timed out after ${TIMEOUT_S / 60} minutes`;
    }
    record = readRecord();
    if (!record) {
      log(`${p.id}: the ship script stopped without a result (${ended}). It will be tried again on the next run.`);
      return p;
    }
  }

  // ship.ts runs on its own, so a plan limit only shows in its record. That is no result: without the record it starts over.
  if (planLimited(record)) {
    rmSync(recordPath);
    throw new PlanLimitError(`ship.ts: Claude plan usage limit: ${record.reason}`);
  }
  const settled = settle(p, record);
  if (settled) return settled;

  const why = [record.status, record.reason, record.pytest && `pytest ${record.pytest.result}`, ended].filter(Boolean).join(", ");
  const link = record.pr ? ` PR: ${record.pr.url}.` : "";
  const next = unpublished(record)
    ? "Nothing was published, so it will be tried again on the next run."
    : `It is not retried automatically; to finish it, run npx --prefix orchestrator tsx ${args.map((a) => `"${a}"`).join(" ")} and then the pipeline again.`;
  log(`${p.id}: no final ${bug ? "issue" : "ship"} result yet (${why}).${link} ${next}`);
  return p;
}
