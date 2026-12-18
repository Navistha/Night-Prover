import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Property, Target } from "../state/store.js";

// Writes runs/<target>/report.md from the current states. Rewriting it is harmless, so it always runs.
export async function reporter(props: Property[], target: Target): Promise<Property[]> {
  const lines = props.map((p) => `| ${p.id} | ${p.state} | ${p.history.at(-1)?.note ?? ""} |`);
  const md = `# Night Prover report: ${target.name}\n\n| Property | State | Last note |\n|---|---|---|\n${lines.join("\n")}\n`;
  writeFileSync(join(target.runDir, "report.md"), md);
  return props;
}
