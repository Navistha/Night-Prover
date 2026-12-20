# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 04:10
- **Duration:** 5h 10m
- **Status:** finished

**2 real bugs tonight:** `apply_discount` lets a discounted price be below zero ([#8](https://github.com/example/demo-shop/issues/8)), and `reserve` hands out more than is in stock ([#9](https://github.com/example/demo-shop/issues/9)).

## At a glance

|  | Count | Details |
| --- | --- | --- |
| Functions checked | 9 | of 11 found |
| Rules written | 15 |  |
| Shipped as tests | 5 | [PR #21](https://github.com/example/demo-shop/pull/21), [PR #22](https://github.com/example/demo-shop/pull/22), [PR #23](https://github.com/example/demo-shop/pull/23), [PR #24](https://github.com/example/demo-shop/pull/24), [PR #25](https://github.com/example/demo-shop/pull/25) |
| Real bugs | 2 | [issue #8](https://github.com/example/demo-shop/issues/8), [issue #9](https://github.com/example/demo-shop/issues/9) |
| Couldn't verify | 7 | details below |
| Still in progress | 1 |  |
| Inputs tried | 21,173 |  |

## Bugs found

### `apply_discount` (shop/pricing.py)

**Rule it breaks:** A discounted price is never below zero

Smallest failing input:

```text
price = 1
percent = 101
```

**Why it matters:** apply_discount promises a price of zero or more, but a discount above 100% gives a negative price.

**Report:** [issue #8](https://github.com/example/demo-shop/issues/8)

### `reserve` (shop/stock.py)

**Rule it breaks:** Reserving never takes more than is in stock

Smallest failing input:

```text
stock = 0
wanted = 1
```

**Why it matters:** reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock.

**Report:** [issue #9](https://github.com/example/demo-shop/issues/9)

## What we can now vouch for

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 2,000 inputs | [PR #21](https://github.com/example/demo-shop/pull/21), gate passed |
| `add_item` (shop/cart.py) | Adding an item leaves the other items alone | no counterexample in 2,000 inputs | [PR #22](https://github.com/example/demo-shop/pull/22), gate passed |
| `round_price` (shop/pricing.py) | A rounded price has at most two decimals | no counterexample in 4,000 inputs | [PR #23](https://github.com/example/demo-shop/pull/23), gate passed |
| `slugify` (shop/text.py) | Making a slug of a slug changes nothing | proven (CrossHair, every path checked) | [PR #24](https://github.com/example/demo-shop/pull/24), gate passed |
| `slugify` (shop/text.py) | A slug only has letters, digits and dashes | no counterexample in 2,000 inputs | [PR #25](https://github.com/example/demo-shop/pull/25), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 2,000 inputs | PR not opened: Tirion failed; not retried automatically (rerun ship.ts for this rule) |

## Coverage holes

- `slugify` (shop/text.py): never tried "non latin letters"

The rules passed, but never on these kinds of input, so treat those cases as untested.

## What we couldn't verify, and why

**Inconclusive (2)**

- `vat` (shop/tax.py), "Twice the price gives twice the VAT": ran out of time after 300 seconds; no counterexample in 812 inputs ([PR #27](https://github.com/example/demo-shop/pull/27), no gate result yet)
- `truncate` (shop/text.py), "Truncated text starts like the original": couldn't run: the target needs the 'emoji' package

**Vacuous (1)**

- `release` (shop/stock.py), "Releasing stock never makes it negative": the rule noticed none of the 6 bugs we planted to test it

**Flaky (1)**

- `truncate` (shop/text.py), "Truncated text is never longer than the limit": its test failed 2 of 5 reruns although the code had not changed

**Rejected by Sonar gate (1)**

- `reserve` (shop/stock.py), "Reserving always answers yes or no": test coverage on new code was 61% (Sonar needs 80%) ([PR #26](https://github.com/example/demo-shop/pull/26), closed)

**Triage unsure (1)**

- `total` (shop/cart.py), "The order of the items does not change the total": the docstring does not say whether tiny rounding differences are fine

**Rewrite limit (1)**

- `apply_discount` (shop/pricing.py), "A bigger discount never gives a higher price": still broken after 2 rewrites

Rules Triage rewrote because the rule itself was wrong: 2 (each is counted by how it ended).

## Night shift log

- **Hours unattended:** 5h 8m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 1
  - killed, last sign of life 2026-12-20 00:50; resumed 2026-12-20 00:52 in the Prover step, at rule 10 of 15
- **Deeper rounds:** 0
- **AI calls:** 9 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $1.90 for the Shipper (covered by the plan, billed $0); cost not recorded for 1 of 8 rules
- **Plan-limit pauses:** 0

☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 2 bugs found. Good morning.
