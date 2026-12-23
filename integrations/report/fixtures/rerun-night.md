# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 04:15
- **Duration:** 5h 15m
- **Status:** finished

☀️ Good morning. While you slept: 16,000 inputs tried, 2 rules turned into tests, 0 bugs confirmed (0 awaiting review).

> **In one minute**
>
> **All quiet: nothing broke tonight.**
>
> - 2 rules written
> - 2 tests merged (gate passed)
> - 8 of 8 planted bugs caught (100%)
> - no bugs flagged
> - 16,000 inputs tried
> - 5h 6m unattended

## What each agent did

| Agent | What it did | Output |
| --- | --- | --- |
| Scout | Ranks the target's functions by Sonar measures and git churn | 2 functions picked (of 2 found), top: `total`, `vat` |
| Spec Writer | Writes rules (properties) from each function's code and docstring | 2 rules for 2 functions |
| Prover | Tries to break each rule with Hypothesis, and proves it with CrossHair where it can | 4 rounds (2 deeper), 16,000 inputs tried; 2 held · 0 broken · 0 inconclusive |
| Triage | Decides whether a broken rule is a real bug or a bad rule | no rule broke, so there was nothing to decide |
| Vacuity | Plants bugs with mutmut to check that each rule can fail | 2 rules checked: 2 passed · 0 vacuous (thrown away); 8 of 8 planted bugs caught (100%) |
| Shipper | Turns rules into pytest PRs and real bugs into issues | 2 test PRs opened · 2 merged (gate passed) · 0 gate failed; 0 issues filed |
| Reporter | Writes this report from the saved state and the logs | this report |

## Bugs found

None.

## What we can now vouch for

| Function | Rules | Inputs tried | Planted bugs caught | Tests |
| --- | --- | --- | --- | --- |
| `total` (shop/cart.py) | 1 | 8,000 | 4 of 4 (100%) | [PR #41](https://github.com/example/demo-shop/pull/41) |
| `vat` (shop/tax.py) | 1 | 8,000 | 4 of 4 (100%) | [PR #42](https://github.com/example/demo-shop/pull/42) |

<details><summary>All 2 rules, one per line</summary>

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 6,000 inputs · caught 4 of 4 planted bugs | [PR #41](https://github.com/example/demo-shop/pull/41), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 6,000 inputs · caught 4 of 4 planted bugs | [PR #42](https://github.com/example/demo-shop/pull/42), gate passed |

</details>

## Rules we threw away

None.

## What we couldn't verify, and why

Nothing: every rule we wrote got a clear answer.

## Coverage holes

None: every kind of input we named was tried at least once.

## Night shift log

- **Hours unattended:** 5h 6m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 0
- **Deeper rounds:** 2
- **AI calls:** 2 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $0.50 for the Shipper (covered by the plan, billed $0)
- **Plan-limit pauses:** 0

☕ While you slept: 16,000 inputs tried, 2 rules turned into tests. Have a good day.
