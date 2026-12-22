# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 01:05
- **Duration:** 2h 5m
- **Status:** stopped early (stopped by hand with Ctrl+C)

> **In one minute**
>
> - 6 rules written
> - 0 tests merged (gate passed)
> - planted bugs caught: none, no rule was shipped
> - 0 of 0 flagged bugs confirmed
> - 4,000 inputs tried
> - 43m unattended

**Nothing broke, but the work is not finished: 6 of 6 rules still need checking.**

## At a glance

|  | Count | Details |
| --- | --- | --- |
| Functions checked | 1 | of 3 found |
| Rules written | 6 |  |
| Shipped as tests | 0 |  |
| Planted bugs caught | none | no rule was shipped |
| Bugs flagged | 0 |  |
| Couldn't verify | 0 |  |
| Still in progress | 6 |  |
| Inputs tried | 4,000 |  |

## Bugs found

None.

## What we can now vouch for

Nothing yet.

## Coverage holes

None found, but input coverage is not recorded for 4 of 6 rules.

## What we couldn't verify, and why

**Not finished (6)**

- `total` (shop/cart.py), "The cart total is never negative": held, but the run stopped before checking that the rule can fail at all
- `total` (shop/cart.py), "The order of the items does not change the total": held, but the run stopped before checking that the rule can fail at all
- `vat` (shop/tax.py), "VAT is never negative": the run stopped in the middle of the Prover's round
- `vat` (shop/tax.py), "Twice the price gives twice the VAT": the run stopped before the Prover tried this rule
- `slugify` (shop/text.py), "A slug only has letters, digits and dashes": the run stopped before the Prover tried this rule
- `slugify` (shop/text.py), "Making a slug of a slug changes nothing": the run stopped before the Prover tried this rule

## Night shift log

- **Hours unattended:** 43m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 1
  - crashed 2026-12-19 23:08; resumed 2026-12-20 00:30 after the SpecWriter step
- **Deeper rounds:** 0
- **AI calls:** not recorded
- **Estimated AI cost:** not recorded
- **Plan-limit pauses:** 1
  - hit 2026-12-19 23:08, back to work 2026-12-20 00:30 (1h 22m)

☕ While you slept: 4,000 inputs tried. Good morning.
