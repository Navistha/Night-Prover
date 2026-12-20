// The plan limit crashes the run while rules are being written. It resumes, and is then stopped with Ctrl+C.
import type { ReportInput } from "../report.js";
import { event, functionsFound, heldNote, rule, runStart, type Step, TARGET, withChanges } from "./build.js";

const LIMIT = "tirion: Claude plan usage limit: usage limit reached, try again later";
const written = (minute: number): Step => [minute, "PROPOSED", "written by spec_writer"];
const started = (minute: number): Step => [minute, "ATTACKING", "Hypothesis is trying to break it with up to 2,000 inputs"];
const found = { examples_run: 2000, bins_hit: { typical: 900, empty: 41 } };

const props = [
  rule("shop/cart.py::total", "never-negative", "The cart total is never negative", [written(3), started(100), [108, "HELD", heldNote("2,000")]], found),
  rule("shop/cart.py::total", "any-order", "The order of the items does not change the total", [written(3), started(110), [118, "HELD", heldNote("2,000")]], found),
  rule("shop/tax.py::vat", "never-negative", "VAT is never negative", [written(5), started(120)]),
  rule("shop/tax.py::vat", "scales-with-price", "Twice the price gives twice the VAT", [written(5)]),
  rule("shop/text.py::slugify", "safe-characters", "A slug only has letters, digits and dashes", [written(95)]),
  rule("shop/text.py::slugify", "same-when-repeated", "Making a slug of a slug changes nothing", [written(95)]),
];

export const badNight: ReportInput = {
  target: TARGET,
  props,
  events: withChanges(props, [
    runStart(0, 0),
    functionsFound(1, ["shop/cart.py::total", "shop/tax.py::vat", "shop/text.py::slugify"]),
    event(8, "Pipeline", "crash", `Run crashed: ${LIMIT}. All finished work is saved; run the same command again to resume.`, { error: LIMIT }),
    runStart(90, 4),
    event(90.1, "Pipeline", "resume", "Resumed after crash before the Prover step: 4 properties were already written.", {
      step: "SpecWriter", total: 4, last_property: props[3].id, last_state: "PROPOSED",
    }),
    event(125, "Pipeline", "interrupted", "Run stopped by Ctrl+C. All finished work is saved; run the same command again to resume."),
  ]),
  ships: [],
  verdicts: {},
};
