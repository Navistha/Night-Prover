import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReport, type GhCall, reportInput } from "../../../integrations/report/report.js";
import type { Target } from "../state/store.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// Writes runs/<target>/report.md: the morning report, built from the same input as the report CLI
// (integrations/report/report.ts), so the two are the same. Rewriting it is harmless, so it always runs.
// Run it after run_end is logged, or the report says the run stopped early.
export async function reporter(target: Pick<Target, "yaml" | "runDir">, root = REPO_ROOT, gh?: GhCall): Promise<string> {
  const path = join(target.runDir, "report.md");
  writeFileSync(path, buildReport(await reportInput(target.yaml, root, gh)));
  return path;
}
