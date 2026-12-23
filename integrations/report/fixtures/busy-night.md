# Night Prover · Morning report · 2026-12-19

- **Target:** https://github.com/example/demo-shop
- **Run:** 2026-12-19 23:00 → 2026-12-20 04:10
- **Duration:** 5h 10m
- **Status:** finished

☀️ Good morning. While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review).

> **In one minute**
>
> **1 confirmed bug tonight:** `apply_discount`, plus 1 more awaiting review.
>
> - 15 rules written
> - 5 tests merged (gate passed)
> - 153 of 162 planted bugs caught (94%)
> - 1 of 2 flagged bugs confirmed
> - 1 of 2 known bugs found
> - 21,173 inputs tried
> - 5h 8m unattended

## What each agent did

| Agent | What it did | Output |
| --- | --- | --- |
| Scout | Ranks the target's functions by Sonar measures and git churn | 9 functions picked (of 11 found), top: `total`, `add_item`, `apply_discount` |
| Spec Writer | Writes rules (properties) from each function's code and docstring | 15 rules for 9 functions |
| Prover | Tries to break each rule with Hypothesis, and proves it with CrossHair where it can | 18 rounds (0 deeper), 21,173 inputs tried; 9 held · 4 broken · 2 inconclusive; 1 proven by CrossHair |
| Triage | Decides whether a broken rule is a real bug or a bad rule | 2 real bugs · 3 bad rules (rewritten) · 1 unsure |
| Vacuity | Plants bugs with mutmut to check that each rule can fail | 11 rules checked: 9 passed · 1 vacuous (thrown away) · 1 flaky; 153 of 162 planted bugs caught (94%) |
| Shipper | Turns rules into pytest PRs and real bugs into issues | 7 test PRs opened · 5 merged (gate passed) · 1 gate failed; 2 issues filed |
| Reporter | Writes this report from the saved state and the logs | this report |

## Known bugs (benchmark)

Found 1 of 2 known bugs without being shown them.

| Known bug | Function | Result |
| --- | --- | --- |
| a discount above 100% gives a negative price | `apply_discount` (shop/pricing.py) | found: [issue #8](https://github.com/example/demo-shop/issues/8) |
| a retry sends the mail twice | `shop/mail.py` | missed |

A known bug counts as found when a bug was flagged on its function and not dismissed after review.

## Bugs found

### `apply_discount` (shop/pricing.py) · confirmed

- **Rule:** A discounted price is never below zero
- **Failing input:** `price=1, percent=101`
- **What goes wrong:** apply_discount promises a price of zero or more, but a discount above 100% gives a negative price. The last line subtracts without a lower limit.
- **Issue:** [issue #8](https://github.com/example/demo-shop/issues/8)

### `reserve` (shop/stock.py) · awaiting review

- **Rule:** Reserving never takes more than is in stock
- **Failing input:** `stock=0, wanted=1`
- **What goes wrong:** reserve promises never to hand out more than is in stock, but it accepts a request one larger than the stock. The comparison uses <= where it needs <.
- **Issue:** [issue #9](https://github.com/example/demo-shop/issues/9)

## What we can now vouch for

| Function | Rules | Inputs tried | Planted bugs caught | Tests |
| --- | --- | --- | --- | --- |
| `total` (shop/cart.py) | 1 | 2,000 | 17 of 18 (94%) | [PR #21](https://github.com/example/demo-shop/pull/21) |
| `add_item` (shop/cart.py) | 1 | 2,000 | 17 of 18 (94%) | [PR #22](https://github.com/example/demo-shop/pull/22) |
| `round_price` (shop/pricing.py) | 1 | 4,012 | 17 of 18 (94%) | [PR #23](https://github.com/example/demo-shop/pull/23) |
| `slugify` (shop/text.py) | 2 (1 proven) | 4,000 | 34 of 36 (94%) | PR #24–#25 |
| `vat` (shop/tax.py) | 1 | 2,000 | 17 of 18 (94%) | not shipped yet |

<details><summary>All 6 rules, one per line</summary>

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `total` (shop/cart.py) | The cart total is never negative | no counterexample in 2,000 inputs · caught 17 of 18 planted bugs | [PR #21](https://github.com/example/demo-shop/pull/21), gate passed |
| `add_item` (shop/cart.py) | Adding an item leaves the other items alone | no counterexample in 2,000 inputs · caught 17 of 18 planted bugs | [PR #22](https://github.com/example/demo-shop/pull/22), gate passed |
| `round_price` (shop/pricing.py) | A rounded price has at most two decimals | no counterexample in 4,000 inputs · caught 17 of 18 planted bugs | [PR #23](https://github.com/example/demo-shop/pull/23), gate passed |
| `slugify` (shop/text.py) | Making a slug of a slug changes nothing | proven (CrossHair, every path checked) · caught 17 of 18 planted bugs | [PR #24](https://github.com/example/demo-shop/pull/24), gate passed |
| `slugify` (shop/text.py) | A slug only has letters, digits and dashes | no counterexample in 2,000 inputs · caught 17 of 18 planted bugs | [PR #25](https://github.com/example/demo-shop/pull/25), gate passed |
| `vat` (shop/tax.py) | VAT is never negative | no counterexample in 2,000 inputs · caught 17 of 18 planted bugs | — |

</details>

## Rules we threw away

- `release` (shop/stock.py), "Releasing stock never makes it negative": caught 0 of 6 planted bugs

A rule that can't fail proves nothing, so it isn't shipped.

## What we couldn't verify, and why

- The Prover ran out of time after 300 seconds (1 rule, `vat`)
- **Missing module `emoji`** in the test environment (1 rule, `truncate`). Not a bug in the code or the rule. Fix: install emoji in the run's Python environment (.np-work/venv: pip install emoji) and remove it from the target's stubs if it's stubbed. These rules can then be checked for real.
- Its test gave different results on reruns of unchanged code (1 rule, `truncate`)
- Sonar's quality gate failed: test coverage on new code was 61% (Sonar needs 80%) (1 rule, `reserve`)
- Triage couldn't tell whether the code or the rule is wrong (1 rule, `total`)
- The rule was still wrong after Triage's rewrites (1 rule, `apply_discount`)

<details><summary>All 6 rules, one per line</summary>

- `vat` (shop/tax.py), "Twice the price gives twice the VAT": the Prover ran out of time after 300 seconds; no counterexample in 812 inputs ([PR #27](https://github.com/example/demo-shop/pull/27), no gate result yet)
- `truncate` (shop/text.py), "Truncated text starts like the original": couldn't run: the target needs the 'emoji' package
- `truncate` (shop/text.py), "Truncated text is never longer than the limit": its test failed 2 of 5 reruns although the code had not changed
- `reserve` (shop/stock.py), "Reserving always answers yes or no": test coverage on new code was 61% (Sonar needs 80%) ([PR #26](https://github.com/example/demo-shop/pull/26), closed)
- `total` (shop/cart.py), "The order of the items does not change the total": the docstring does not say whether tiny rounding differences are fine
- `apply_discount` (shop/pricing.py), "A bigger discount never gives a higher price": still broken after 2 rewrites

</details>

Rules Triage rewrote because the rule itself was wrong: 2 (each is counted by how it ended).

## Coverage holes

- `slugify` (shop/text.py): never tried "non latin letters"

The rules passed, but never on these kinds of input, so treat those cases as untested.

## Night shift log

- **Hours unattended:** 5h 8m (time the pipeline was running, in 2 runs)
- **Crashes recovered:** 1
  - killed, last sign of life 2026-12-20 00:50; resumed 2026-12-20 00:52 in the Prover step, at rule 10 of 15
- **Deeper rounds:** 0
- **AI calls:** 9 by the Spec Writer, 6 by Triage, 9 by the Shipper
- **Estimated AI cost:** $1.35 for the Spec Writer, $0.60 for Triage, $1.90 for the Shipper, $3.85 in all (covered by the plan, billed $0); cost not recorded for 1 of 8 rules
- **Plan-limit pauses:** 0

☕ While you slept: 21,173 inputs tried, 5 rules turned into tests, 1 bug confirmed (1 awaiting review). Have a good day.
