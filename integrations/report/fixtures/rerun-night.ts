// A clean run, then a ship-only rerun nine minutes after it ended: one night, as on humanize
// (main run 14:27-18:05, rerun 18:14). Two rules held and got a deeper round in the first run; the rerun shipped them.
import type { ReportInput } from "../report.js";
import { firstRound, functionsFound, heldNote, merged, rule, runEnd, runStart, shippedRecord, TARGET, withChanges } from "./build.js";

const RULES = [
  ["shop/cart.py::total", "never-negative", "The cart total is never negative"],
  ["shop/tax.py::vat", "never-negative", "VAT is never negative"],
];

const RERUN = 227; // the first run ends at 218 (3h 38m)

const props = RULES.map(([target, slug, claim], index) =>
  rule(target, slug, claim, [
    ...firstRound(index, "HELD", heldNote("2,000")),
    [120 + 10 * index, "ATTACKING", "deeper round 2: up to 4,000 inputs, aimed at untested inputs"],
    [128 + 10 * index, "HELD", heldNote("4,000")],
    [150 + index, "VACUITY_CHECKED", "killed 4 of 4 planted bugs; passed 5 reruns"],
    [RERUN + 30 + 20 * index, "SHIPPED", merged(41 + index)],
  ], { round: 2, examples_run: 6000, bins_hit: { typical: 2500, empty: 80 } }),
);

export const rerunNight: ReportInput = {
  target: TARGET,
  props,
  events: withChanges(props, [
    runStart(0, 0),
    functionsFound(1, props.map((p) => p.target)),
    runEnd(218, 2),
    runStart(RERUN, 2),
    runEnd(RERUN + 88, 2), // 1h 28m, all the old report saw
  ]),
  ships: props.map((p, index) => shippedRecord(p, RERUN + 30 + 20 * index, 41 + index, 0.25)),
  verdicts: {},
};
