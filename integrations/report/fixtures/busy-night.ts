// 15 rules covering every outcome. The process is killed during the tenth rule's first round and resumes.
import type { ReportInput } from "../report.js";
import { event, firstRound, functionsFound, heldNote, issueUrl, merged, prUrl, rule, runEnd, runStart, shippedRecord, shipRecord, TARGET, withChanges } from "./build.js";

const HELD = heldNote("2,000");
const PASSED = "killed 17 of 18 planted bugs; passed 5 reruns";
const hit = { typical: 900, empty: 41 };

const DISCOUNT = "apply_discount promises a price of zero or more, but a discount above 100% gives a negative price. The last line subtracts without a lower limit.";
const RESERVE = "reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock. The comparison uses <= where it needs <.";

const total = rule("shop/cart.py::total", "never-negative", "The cart total is never negative", [
  ...firstRound(0, "HELD", HELD), [230, "VACUITY_CHECKED", PASSED], [255, "SHIPPED", merged(21)],
], { examples_run: 2000, bins_hit: hit });

const addItem = rule("shop/cart.py::add_item", "keeps-other-items", "Adding an item leaves the other items alone", [
  ...firstRound(1, "HELD", HELD), [231, "VACUITY_CHECKED", PASSED], [265, "SHIPPED", merged(22)],
], { examples_run: 2000, bins_hit: hit });

const discountBug = rule("shop/pricing.py::apply_discount", "never-below-zero", "A discounted price is never below zero", [
  ...firstRound(2, "BROKEN", "after 37 inputs, fails on {'price': 1, 'percent': 101} with AssertionError: -0.01"),
  [170, "BROKEN", `REAL_BUG: ${DISCOUNT}`],
  [250, "BROKEN", `REAL_BUG: ${DISCOUNT}; issue filed: ${issueUrl(8)}`],
], {
  examples_run: 37, bins_hit: hit, verdict_path: ".np-work/verdicts/discount.json", issue_url: issueUrl(8),
  counterexample: { input: { price: 1, percent: 101 }, error: "AssertionError: -0.01", repr: "{'price': 1, 'percent': 101}" },
});

const roundPrice = rule("shop/pricing.py::round_price", "two-decimals", "A rounded price has at most two decimals", [
  ...firstRound(3, "BROKEN", "after 12 inputs, fails on {'price': nan} with ValueError: not a price"),
  [172, "PROPOSED", "rewritten by triage: the strategy generated NaN, which the docstring rules out"],
  [180, "ATTACKING", "Hypothesis is trying to break it with up to 4,000 inputs"],
  [188, "HELD", heldNote("4,000")],
  [232, "VACUITY_CHECKED", PASSED],
  [275, "SHIPPED", merged(23)],
], { round: 2, rewrites: 1, examples_run: 4000, bins_hit: hit });

const reserveBug = rule("shop/stock.py::reserve", "never-oversells", "Reserving never takes more than is in stock", [
  ...firstRound(4, "BROKEN", "after 54 inputs, fails on {'stock': 0, 'wanted': 1} with AssertionError: -1"),
  [174, "BROKEN", `REAL_BUG: ${RESERVE}`],
  [252, "BROKEN", `REAL_BUG: ${RESERVE}; issue filed: ${issueUrl(9)}`],
], { examples_run: 54, bins_hit: hit, verdict_path: ".np-work/verdicts/reserve.json", issue_url: issueUrl(9) });

const slugTwice = rule("shop/text.py::slugify", "same-when-repeated", "Making a slug of a slug changes nothing", [
  ...firstRound(5, "HELD", "proven (CrossHair exhaustive)"), [233, "VACUITY_CHECKED", PASSED], [285, "SHIPPED", merged(24)],
], { examples_run: 2000, bins_hit: hit });

const slugSafe = rule("shop/text.py::slugify", "safe-characters", "A slug only has letters, digits and dashes", [
  ...firstRound(6, "HELD", "no counterexample in 2,000 inputs; covered 1 of 2 input categories (never hit: non-latin-letters)"),
  [234, "VACUITY_CHECKED", PASSED],
  [295, "SHIPPED", merged(25)],
], { examples_run: 2000, bins_hit: { typical: 900, "non-latin-letters": 0 } });

const vatScales = rule("shop/tax.py::vat", "scales-with-price", "Twice the price gives twice the VAT", [
  ...firstRound(7, "INCONCLUSIVE", "timed out after 300s; no counterexample in 812 inputs; covered 2 of 2 input categories"),
  [235, "VACUITY_CHECKED", PASSED],
], { examples_run: 812, bins_hit: hit });

const vatPositive = rule("shop/tax.py::vat", "never-negative", "VAT is never negative", [
  ...firstRound(8, "HELD", HELD), [236, "VACUITY_CHECKED", PASSED],
], { examples_run: 2000, bins_hit: hit });

const totalOrder = rule("shop/cart.py::total", "any-order", "The order of the items does not change the total", [
  ...firstRound(9, "BROKEN", "after 21 inputs, fails on {'prices': [0.1, 0.2, 0.3]} with AssertionError: 0.6 != 0.6000000000000001"),
  [176, "BROKEN", "UNSURE: the docstring does not say whether tiny rounding differences are fine"],
], { examples_run: 21, bins_hit: hit });

const release = rule("shop/stock.py::release", "never-negative", "Releasing stock never makes it negative", [
  ...firstRound(10, "HELD", HELD), [237, "REJECTED", "vacuous: killed 0 of 6 mutants of release"],
], { examples_run: 2000, bins_hit: hit });

const reserveAnswer = rule("shop/stock.py::reserve", "yes-or-no", "Reserving always answers yes or no", [
  ...firstRound(11, "HELD", HELD),
  [238, "VACUITY_CHECKED", PASSED],
  [305, "REJECTED", `sonar gate failed: new_coverage: 61 (fails if < 80); PR closed: ${prUrl(26)}`],
], { examples_run: 2000, bins_hit: hit });

const discountOrder = rule("shop/pricing.py::apply_discount", "bigger-is-cheaper", "A bigger discount never gives a higher price", [
  ...firstRound(12, "BROKEN", "after 9 inputs, fails on {'price': -1} with AssertionError"),
  [178, "PROPOSED", "rewritten by triage: prices cannot be negative"],
  [190, "ATTACKING", "Hypothesis is trying to break it with up to 4,000 inputs"],
  [198, "BROKEN", "after 88 inputs, fails on {'price': 0.01} with AssertionError"],
  [200, "PROPOSED", "rewritten by triage: the check compared unrounded prices"],
  [205, "ATTACKING", "Hypothesis is trying to break it with up to 8,000 inputs"],
  [215, "BROKEN", "after 140 inputs, fails on {'price': 0.02} with AssertionError"],
  [217, "REJECTED", "rewrite limit"],
], { round: 3, rewrites: 2, examples_run: 140, bins_hit: hit });

const truncate = rule("shop/text.py::truncate", "within-limit", "Truncated text is never longer than the limit", [
  ...firstRound(13, "HELD", HELD), [239, "REJECTED", "flaky: failed 2 of 5 reruns on the unmutated code"],
], { examples_run: 2000, bins_hit: hit });

const truncatePrefix = rule("shop/text.py::truncate", "keeps-the-start", "Truncated text starts like the original", [
  ...firstRound(14, "INCONCLUSIVE", "the prover failed twice: ImportError: no module named emoji"),
  [240, "VACUITY_CHECKED", PASSED],
], { examples_run: 0, bins_hit: {} });

const props = [
  total, addItem, discountBug, roundPrice, reserveBug, slugTwice, slugSafe, vatScales,
  vatPositive, totalOrder, release, reserveAnswer, discountOrder, truncate, truncatePrefix,
];

const functions = [...new Set(props.map((p) => p.target))];
// The Spec Writer asks once per function, Triage once per broken rule (not at the rewrite limit).
const aiCall = (minute: number, stage: string, costUsd: number) =>
  event(minute, stage, "ai_call", `Asked Tirion (session sess_${minute}), estimated cost $${costUsd.toFixed(4)}.`, { cost_usd: costUsd, session_id: `sess_${minute}` });

export const busyNight: ReportInput = {
  target: TARGET,
  props,
  events: withChanges(props, [
    runStart(0, 0),
    functionsFound(1, [...functions, "shop/mail.py::send", "shop/mail.py::render"]),
    ...functions.map((_, index) => aiCall(1.5 + index / 20, "SpecWriter", 0.15)),
    ...[170, 172, 174, 176, 178, 200].map((minute) => aiCall(minute - 0.5, "Triage", 0.1)),
    // Killed here: no crash event, the log just goes quiet after the tenth rule's round started at minute 110.
    runStart(112, 15),
    event(112.1, "Pipeline", "resume", "Resumed after crash during the Prover step, at property 10 of 15: 9 of 15 had already finished that step.", {
      step: "Prover", at_property: 10, finished: 9, total: 15, last_property: totalOrder.id, last_state: "ATTACKING",
    }),
    event(112.2, "Scout", "skip", "Skipped: 11 functions were already found in an earlier run."),
    runEnd(310, 15),
  ]),
  ships: [
    shippedRecord(total, 255, 21, 0.31),
    shippedRecord(addItem, 265, 22, 0.28),
    shippedRecord(roundPrice, 275, 23, 0.35),
    shippedRecord(slugTwice, 285, 24, 0.22),
    { ...shippedRecord(slugSafe, 295, 25, 0.24), sessionIds: ["sess_lost", "sess_retry"] },
    shipRecord(reserveAnswer, 305, {
      status: "REJECTED", pr: { number: 26, url: prUrl(26) }, costUsd: 0.3,
      gate: { status: "ERROR", failedConditions: ["new_coverage: 61 (fails if < 80)"] },
    }),
    shipRecord(vatScales, 307, {
      status: "INCONCLUSIVE", reason: "no gate result in time", pr: { number: 27, url: prUrl(27) }, costUsd: 0.2,
      gate: { status: "NO_RESULT", failedConditions: [] },
    }),
    shipRecord(vatPositive, 308, { status: "failed", reason: "Tirion: exit 1" }), // no cost known
    shipRecord(discountBug, 250, { status: "REAL_BUG", sessionIds: [], issue: { number: 8, url: issueUrl(8) } }),
    shipRecord(reserveBug, 252, { status: "REAL_BUG", sessionIds: [], issue: { number: 9, url: issueUrl(9) } }),
  ],
  verdicts: {
    [discountBug.id]: { verdict: "REAL_BUG", explanation: DISCOUNT, failing_input: { price: 1, percent: 101 } },
    [reserveBug.id]: { verdict: "REAL_BUG", explanation: RESERVE, failing_input: { stock: 0, wanted: 1 } },
  },
  reviews: { 8: { status: "confirmed" } }, // #9 is awaiting review
  knownBugs: [
    { function: "shop/pricing.py::apply_discount", description: "a discount above 100% gives a negative price" },
    { function: "shop/mail.py", description: "a retry sends the mail twice" },
  ],
};
