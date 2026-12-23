# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 01:05
- **Duration:** 2h 5m
- **Status:** stopped early (stopped by hand with Ctrl+C)

☀️ Good morning. While you slept: 4,000 inputs tried, 0 rules turned into tests, 0 bugs confirmed (0 awaiting review).

> **In one minute**
>
> **Nothing broke, but the work is not finished: 6 of 6 rules still need checking.**
>
> - 6 rules written
> - 0 tests merged (gate passed)
> - planted bugs caught: none, no rule passed the vacuity check
> - no bugs flagged
> - 4,000 inputs tried
> - 43m unattended

## What each agent did

| Agent | What it did | Output |
| --- | --- | --- |
| Scout | Ranks the target's functions by Sonar measures and git churn | 3 functions picked (of 3 found), top: `total`, `vat`, `slugify` |
| Spec Writer | Writes rules (properties) from each function's code and docstring | 6 rules for 3 functions |
| Prover | Tries to break each rule with Hypothesis, and proves it with CrossHair where it can | 2 rounds (0 deeper), 4,000 inputs tried; 2 held · 0 broken · 0 inconclusive |
| Triage | Decides whether a broken rule is a real bug or a bad rule | no rule broke, so there was nothing to decide |
| Vacuity | Plants bugs with mutmut to check that each rule can fail | — |
| Shipper | Turns rules into pytest PRs and real bugs into issues | — |
| Reporter | Writes this report from the saved state and the logs | this report |

## Bugs found

None.

## What we can now vouch for

Nothing yet.

## Rules we threw away

None.

## What we couldn't verify, and why

- Held, but the run stopped before checking that the rule can fail at all (2 rules, all `total`)
- The run stopped in the middle of the Prover's round (1 rule, `vat`)
- The run stopped before the Prover tried this rule (3 rules, `vat`, `slugify`)

<details><summary>All 6 rules, one per line</summary>

- `total` (shop/cart.py), "The cart total is never negative": held, but the run stopped before checking that the rule can fail at all
- `total` (shop/cart.py), "The order of the items does not change the total": held, but the run stopped before checking that the rule can fail at all
- `vat` (shop/tax.py), "VAT is never negative": the run stopped in the middle of the Prover's round
- `vat` (shop/tax.py), "Twice the price gives twice the VAT": the run stopped before the Prover tried this rule
- `slugify` (shop/text.py), "A slug only has letters, digits and dashes": the run stopped before the Prover tried this rule
- `slugify` (shop/text.py), "Making a slug of a slug changes nothing": the run stopped before the Prover tried this rule

</details>

## Coverage holes

None found, but input coverage is not recorded for 4 of 6 rules.

## Night shift log

- **Hours unattended:** 43m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 1
  - crashed 2026-12-19 23:08; resumed 2026-12-20 00:30 after the SpecWriter step
- **Deeper rounds:** 0
- **AI calls:** not recorded
- **Estimated AI cost:** not recorded
- **Plan-limit pauses:** 1
  - hit 2026-12-19 23:08, back to work 2026-12-20 00:30 (1h 22m)

☕ While you slept: 4,000 inputs tried. Have a good day.
