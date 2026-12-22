# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 04:15
- **Duration:** 5h 15m
- **Status:** finished

> **In one minute**
>
> - 2 rules written
> - 2 tests merged (gate passed)
> - 8 of 8 planted bugs caught (100%)
> - 0 of 0 flagged bugs confirmed
> - 16,000 inputs tried
> - 5h 6m unattended

**All quiet: nothing broke tonight.**

## At a glance

|  | Count | Details |
| --- | --- | --- |
| Functions checked | 2 | of 2 found |
| Rules written | 2 |  |
| Shipped as tests | 2 | PR #41–#42 |
| Planted bugs caught | 8 of 8 | 100%, over 2 shipped rules |
| Bugs flagged | 0 |  |
| Couldn't verify | 0 |  |
| Inputs tried | 16,000 |  |

## Bugs found

None.

## What we can now vouch for

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 6,000 inputs · caught 4 of 4 planted bugs | [PR #41](https://github.com/example/demo-shop/pull/41), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 6,000 inputs · caught 4 of 4 planted bugs | [PR #42](https://github.com/example/demo-shop/pull/42), gate passed |

## Coverage holes

None: every kind of input we named was tried at least once.

## What we couldn't verify, and why

Nothing: every rule we wrote got a clear answer.

## Night shift log

- **Hours unattended:** 5h 6m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 0
- **Deeper rounds:** 2
- **AI calls:** 2 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $0.50 for the Shipper (covered by the plan, billed $0)
- **Plan-limit pauses:** 0

☕ While you slept: 16,000 inputs tried, 2 rules turned into tests. Good morning.
