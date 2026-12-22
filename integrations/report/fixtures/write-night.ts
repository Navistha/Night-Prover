// Writes a fixture to a folder laid out like the repo root, as the pipeline and ship.ts would have left it.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stamp } from "../../../orchestrator/src/log/log.js";
import type { ReportInput } from "../report.js";

export async function writeNight(root: string, { target, props, events, ships, verdicts, knownBugs = [] }: ReportInput): Promise<void> {
  const file = (...parts: string[]) => {
    const path = join(root, ...parts);
    mkdirSync(dirname(path), { recursive: true });
    return path;
  };
  const known = knownBugs.map((bug) => `  - { function: ${bug.function}, description: "${bug.description}" }\n`).join("");
  writeFileSync(
    file("targets", `${target.name}.yaml`),
    `repo: ${target.repo}\nsonar_organization: example\nsonar_project_key: example\n${known ? `known_bugs:\n${known}` : ""}`,
  );

  const { openState } = await import("../../../orchestrator/src/state/store.js"); // not static, as in report.ts
  const state = await openState(file("runs", target.name, "state.json"), target.name);
  for (const p of props) {
    await state.save(p);
    if (p.verdict_path && verdicts[p.id]) writeFileSync(file(p.verdict_path), JSON.stringify(verdicts[p.id]));
  }
  for (const event of events) {
    appendFileSync(file("runs", stamp(new Date(event.at)).slice(0, 10), "events.jsonl"), `${JSON.stringify(event)}\n`);
  }
  ships.forEach((ship, index) => writeFileSync(file(".np-work", "ship", `${index}.json`), JSON.stringify(ship)));
}
