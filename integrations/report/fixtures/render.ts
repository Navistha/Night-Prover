// Writes each fixture's report next to it as <name>.md and <name>.html, to read on GitHub. Run it after changing the report:
// npx --prefix orchestrator tsx integrations/report/fixtures/render.ts
import { writeFileSync } from "node:fs";
import { buildHtml, buildReport } from "../report.js";
import { badNight } from "./bad-night.js";
import { busyNight } from "./busy-night.js";
import { quietNight } from "./quiet-night.js";
import { rerunNight } from "./rerun-night.js";

process.env.TZ = "Asia/Kolkata"; // reports show local time; the files must not depend on the machine

for (const [name, night] of Object.entries({ "bad-night": badNight, "busy-night": busyNight, "quiet-night": quietNight, "rerun-night": rerunNight })) {
  writeFileSync(new URL(`./${name}.md`, import.meta.url), buildReport(night));
  writeFileSync(new URL(`./${name}.html`, import.meta.url), buildHtml(night));
}
