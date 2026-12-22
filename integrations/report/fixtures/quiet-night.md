# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 00:55
- **Duration:** 1h 55m
- **Status:** finished

> **In one minute**
>
> - 4 rules written
> - 4 tests merged (gate passed)
> - 16 of 16 planted bugs caught (100%)
> - 0 of 0 flagged bugs confirmed
> - 8,000 inputs tried
> - 1h 55m unattended

**All quiet: nothing broke tonight.**

## At a glance

|  | Count | Details |
| --- | --- | --- |
| Functions checked | 3 | of 3 found |
| Rules written | 4 |  |
| Shipped as tests | 4 | PR #31–#34 |
| Planted bugs caught | 16 of 16 | 100%, over 4 shipped rules |
| Bugs flagged | 0 |  |
| Couldn't verify | 0 |  |
| Inputs tried | 8,000 |  |

## Bugs found

None.

## What we can now vouch for

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #31](https://github.com/example/demo-shop/pull/31), gate passed |
| `add_item` (shop/cart.py) | Adding an item leaves the other items alone | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #32](https://github.com/example/demo-shop/pull/32), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #33](https://github.com/example/demo-shop/pull/33), gate passed |
| `vat` (shop/tax.py) | Twice the price gives twice the VAT | no counterexample in 2,000 inputs · caught 4 of 4 planted bugs | [PR #34](https://github.com/example/demo-shop/pull/34), gate passed |

## Coverage holes

None: every kind of input we named was tried at least once.

## What we couldn't verify, and why

Nothing: every rule we wrote got a clear answer.

## Night shift log

- **Hours unattended:** 1h 55m (time the pipeline was running, in 1 run)
- **Crashes recovered:** 0
- **Deeper rounds:** 0
- **AI calls:** 4 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $1.00 for the Shipper (covered by the plan, billed $0)
- **Plan-limit pauses:** 0

☕ While you slept: 8,000 inputs tried, 4 rules turned into tests. Good morning.
