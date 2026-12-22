// Four rules, all held and shipped, with every kind of input tried.
import type { ReportInput } from "../report.js";
import { firstRound, functionsFound, heldNote, merged, rule, runEnd, runStart, shippedRecord, TARGET, withChanges } from "./build.js";

const RULES = [
  ["shop/cart.py::total", "never-negative", "The cart total is never negative"],
  ["shop/cart.py::add_item", "keeps-other-items", "Adding an item leaves the other items alone"],
  ["shop/tax.py::vat", "never-negative", "VAT is never negative"],
  ["shop/tax.py::vat", "scales-with-price", "Twice the price gives twice the VAT"],
];

const props = RULES.map(([target, slug, claim], index) =>
  rule(target, slug, claim, [
    ...firstRound(index, "HELD", heldNote("2,000")),
    [70 + index, "VACUITY_CHECKED", "killed 4 of 4 planted bugs; passed 5 reruns"],
    [80 + 10 * index, "SHIPPED", merged(31 + index)],
  ], { examples_run: 2000, bins_hit: { typical: 900, empty: 41 } }),
);

export const quietNight: ReportInput = {
  target: TARGET,
  props,
  events: withChanges(props, [runStart(0, 0), functionsFound(1, [...new Set(props.map((p) => p.target))]), runEnd(115, 4)]),
  ships: props.map((p, index) => shippedRecord(p, 80 + 10 * index, 31 + index, 0.25)),
  verdicts: {},
};
