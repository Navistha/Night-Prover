# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 00:55
- **Duration:** 1h 55m
- **Status:** finished

☀️ Good morning. While you slept: 8,000 inputs tried, 4 rules turned into tests, 0 bugs confirmed (0 awaiting review).

> **In one minute**
>
> **All quiet: nothing broke tonight.**
>
> - 4 rules written
> - 4 tests merged (gate passed)
> - 16 of 16 planted bugs caught (100%)
> - no bugs flagged
> - 8,000 inputs tried
> - 1h 55m unattended

## What each agent did

| Agent | What it did | Output |
| --- | --- | --- |
| Scout | Ranks the target's functions by Sonar measures and git churn | 3 functions picked (of 3 found), top: `total`, `add_item`, `vat` |
| Spec Writer | Writes rules (properties) from each function's code and docstring | 4 rules for 3 functions |
| Prover | Tries to break each rule with Hypothesis, and proves it with CrossHair where it can | 4 rounds (0 deeper), 8,000 inputs tried; 4 held · 0 broken · 0 inconclusive |
| Triage | Decides whether a broken rule is a real bug or a bad rule | no rule broke, so there was nothing to decide |
| Vacuity | Plants bugs with mutmut to check that each rule can fail | 4 rules checked: 4 passed · 0 vacuous (thrown away); 16 of 16 planted bugs caught (100%) |
| Shipper | Turns rules into pytest PRs and real bugs into issues | 4 test PRs opened · 4 merged (gate passed) · 0 gate failed; 0 issues filed |
| Reporter | Writes this report from the saved state and the logs | this report |

## Bugs found

None.

## What we can now vouch for

| Function | Rules | Inputs tried | Planted bugs caught | Tests |
| --- | --- | --- | --- | --- |
| `total` (shop/cart.py) | 1 | 2,000 | 4 of 4 (100%) | [PR #31](https://github.com/example/demo-shop/pull/31) |
| `add_item` (shop/cart.py) | 1 | 2,000 | 4 of 4 (100%) | [PR #32](https://github.com/example/demo-shop/pull/32) |
| `vat` (shop/tax.py) | 2 | 4,000 | 8 of 8 (100%) | PR #33–#34 |

<details><summary>All 4 rules, one per line</summary>

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #31](https://github.com/example/demo-shop/pull/31), gate passed |
| `add_item` (shop/cart.py) | Adding an item leaves the other items alone | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #32](https://github.com/example/demo-shop/pull/32), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #33](https://github.com/example/demo-shop/pull/33), gate passed |
| `vat` (shop/tax.py) | Twice the price gives twice the VAT | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #34](https://github.com/example/demo-shop/pull/34), gate passed |

</details>

## Rules we threw away

None.

## What we couldn't verify, and why

Nothing: every rule we wrote got a clear answer.

## Coverage holes

None: every kind of input we named was tried at least once.

## Night shift log

- **Hours unattended:** 1h 55m (time the pipeline was running, in 1 run)
- **Crashes recovered:** 0
- **Deeper rounds:** 0
- **AI calls:** 4 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $1.00 for the Shipper (covered by the plan, billed $0)
- **Plan-limit pauses:** 0

☕ While you slept: 8,000 inputs tried, 4 rules turned into tests. Have a good day.
