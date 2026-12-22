# Night Prover · Morning report · 2026-12-22

- **Target:** https://github.com/Navistha/quant-assistant
- **Run:** 2026-12-22 18:22 → 2026-12-22 19:47
- **Duration:** 1h 25m
- **Status:** finished

> **In one minute**
>
> - 90 rules written
> - 80 tests merged (gate passed)
> - 1,414 of 2,468 planted bugs caught (57%)
> - 3 of 4 flagged bugs confirmed
> - 2 of 3 known bugs found
> - at least 11,120,874 inputs tried
> - 1h 23m unattended

**3 confirmed bugs tonight:** `chunk_text` ×2, `apply_stop_loss`.

## At a glance

|  | Count | Details |
| --- | --- | --- |
| Functions checked | 17 |  |
| Rules written | 90 |  |
| Shipped as tests | 80 | PR #7–#86 |
| Planted bugs caught | 1,414 of 2,468 | 57%, over 80 shipped rules |
| Bugs flagged | 4 | 3 confirmed · 1 not a bug · 0 awaiting review |
| Couldn't verify | 6 | details below |
| Inputs tried | at least 11,120,874 |  |

80 rules did not change in this run; the results are from an earlier one.

## Bugs found

### `chunk_text` (rag/ingest.py)

**Rule it breaks:** chunk_text returns a list for every text and every non-negative size and overlap, since the code rejects none of them, including size 0 and overlap greater than or equal to size.

Smallest failing input:

```text
text = "a"
size = 0
overlap = 0
```

**Why it matters:** chunk_text is documented as an "overlapping character-window chunker" that returns list[str]. Its code accepts any int size and overlap, and it has no check that raises an error for size 0. Its own comment calls the shrunk-window fallback a guard against degenerate progress.

**Report:** [issue #3](https://github.com/Navistha/quant-assistant/issues/3) · confirmed

**Rule it breaks:** When size is at least 1 and 0 <= overlap < size, every non-whitespace character of text lies inside some chunk, so no content falls into a gap between windows.

Smallest failing input:

```text
text = "aaaaaaaaaa\n\naaaaaaaaaaaaaaaa\naaaaaaaaaaaaaaaaaaaaaaaaa\na\n"
size = 54
overlap = 24
```

**Why it matters:** The docstring calls `chunk_text` an "overlapping character-window chunker", and the code's own comment says it advances by "window length minus overlap". Both mean each chunk should start inside the previous chunk, so no text is left out between chunks.

**Report:** [issue #4](https://github.com/Navistha/quant-assistant/issues/4) · confirmed

### `apply_stop_loss` (strategy/risk.py)

**Rule it breaks:** Once the stop zeroes a position, the output stays zero for every later bar of the same unbroken same-sign input position, and the first bar of a new position (after going flat or flipping side) is never zeroed.

Smallest failing input:

```text
rows = [[1,-2],[50,-2],[50,-2]]
stop_loss_pct = 0
```

**Why it matters:** The docstring says the function "Zeroes out a position once it has drawn down more than stop_loss_pct from the price at which the position was entered." Here the input holds one unbroken short position of -2, entered at price 1.

**Report:** [issue #5](https://github.com/Navistha/quant-assistant/issues/5) · confirmed

**Dismissed after review (1)**

- `volatility_target_weight` (strategy/risk.py), "Every position before the first full lookback window, and every position whose lookback window holds identical returns (zero realized vol), gets weight exactly 0.": Not a bug: the docstring says lower volatility gives a larger weight (up to the max); exactly zero volatility is deliberately the no-data case.

## Known bugs (benchmark)

Found 2 of 3 known bugs without being shown them.

| Known bug | Function | Result |
| --- | --- | --- |
| stop-loss re-arms the next day | `apply_stop_loss` (strategy/risk.py) | found: [issue #5](https://github.com/Navistha/quant-assistant/issues/5) |
| paper trader uses tomorrow's price (lookahead) | `run_paper_trading` (paper_trading/simulator.py) | missed |
| loops forever when overlap >= size | `chunk_text` (rag/ingest.py) | found: [issue #3](https://github.com/Navistha/quant-assistant/issues/3), [issue #4](https://github.com/Navistha/quant-assistant/issues/4) |

A known bug counts as found when a bug was flagged on its function and not dismissed after review.

## What we can now vouch for

| Function | Rule | Evidence | Pull request |
| --- | --- | --- | --- |
| `run_paper_trading` (paper_trading/simulator.py) | The returned frame has exactly one 'equity' column, one row per date that every ticker has, in ascending order even when input rows are reversed, and every equity value is finite. | no counterexample in 19,537 inputs · caught 70 of 117 planted bugs | [PR #78](https://github.com/Navistha/quant-assistant/pull/78), gate passed |
| `run_paper_trading` (paper_trading/simulator.py) | Changing prices and raw signals from date k on, date k included, never changes any equity value before date k. | no counterexample in 16,000 inputs · caught 114 of 117 planted bugs | [PR #79](https://github.com/Navistha/quant-assistant/pull/79), gate passed |
| `run_paper_trading` (paper_trading/simulator.py) | Once the kill switch fires it never fires again, equity stays frozen at its halt-date value on every later date, and no fill is logged after the halt date. | no counterexample in 16,000 inputs · caught 67 of 117 planted bugs | [PR #80](https://github.com/Navistha/quant-assistant/pull/80), gate passed |
| `run_paper_trading` (paper_trading/simulator.py) | The kill switch never fires on any of the first five common dates, even after a deep early crash, and never fires at all when there are five dates or fewer. | no counterexample in 16,000 inputs · caught 69 of 117 planted bugs | [PR #81](https://github.com/Navistha/quant-assistant/pull/81), gate passed |
| `run_paper_trading` (paper_trading/simulator.py) | When every ticker's price never changes, equity never rises above initial_capital and never goes up from one date to the next, however the signal trades. | no counterexample in 16,000 inputs · caught 69 of 117 planted bugs | [PR #82](https://github.com/Navistha/quant-assistant/pull/82), gate passed |
| `chunk_text` (rag/ingest.py) | When size is at least 1 and 0 <= overlap < size, no chunk is longer than size characters. | no counterexample in 58,949 inputs · caught 20 of 41 planted bugs | [PR #46](https://github.com/Navistha/quant-assistant/pull/46), gate passed |
| `chunk_text` (rag/ingest.py) | Every chunk is a contiguous substring of text, and when text is longer than size every chunk is non-empty with no leading or trailing whitespace. | no counterexample in 58,490 inputs · caught 19 of 41 planted bugs | [PR #47](https://github.com/Navistha/quant-assistant/pull/47), gate passed |
| `chunk_text` (rag/ingest.py) | When size is at least 1 and 0 <= overlap < size, the stripped text starts with the first non-blank chunk and ends with the last non-blank chunk, and there is no non-blank chunk exactly when the text is blank. | no counterexample in 58,723 inputs · caught 25 of 41 planted bugs | [PR #48](https://github.com/Navistha/quant-assistant/pull/48), gate passed |
| `apply_stop_loss` (strategy/risk.py) | The result has the same length and index as positions, every value is either the original position or 0.0, and the input positions series is not changed. | no counterexample in 16,000 inputs · caught 9 of 27 planted bugs | [PR #25](https://github.com/Navistha/quant-assistant/pull/25), gate passed |
| `apply_stop_loss` (strategy/risk.py) | A nonzero position is zeroed at bar i only if, during the same unbroken same-sign position, the price at i has moved against the position by more than stop_loss_pct from the price at some bar at or before i. | no counterexample in 16,000 inputs · caught 10 of 27 planted bugs | [PR #26](https://github.com/Navistha/quant-assistant/pull/26), gate passed |
| `apply_stop_loss` (strategy/risk.py) | Within each unbroken same-sign position, by the first bar where the price has moved against the position by clearly more than stop_loss_pct from its entry price, the position has been zeroed at that bar or earlier. | no counterexample in 16,000 inputs · caught 17 of 27 planted bugs | [PR #27](https://github.com/Navistha/quant-assistant/pull/27), gate passed |
| `apply_stop_loss` (strategy/risk.py) | Replacing the prices and positions from bar k on, bar k included, never changes any output before bar k. | no counterexample in 16,000 inputs · caught 8 of 27 planted bugs | [PR #28](https://github.com/Navistha/quant-assistant/pull/28), gate passed |
| `SimulatedBroker.submit_order` (paper_trading/simulator.py) | After the order, the ticker's holding times price equals target_weight times equity when price is positive, the holding is zero when price is zero or negative, and no other ticker's holding changes. | no counterexample in 16,000 inputs · caught 16 of 50 planted bugs | [PR #49](https://github.com/Navistha/quant-assistant/pull/49), gate passed |
| `SimulatedBroker.submit_order` (paper_trading/simulator.py) | An instant fill with no slippage conserves value: cash plus the ticker's holding times price is the same before and after the order. | no counterexample in 16,000 inputs · caught 17 of 50 planted bugs | [PR #50](https://github.com/Navistha/quant-assistant/pull/50), gate passed |
| `SimulatedBroker.submit_order` (paper_trading/simulator.py) | Each order appends exactly one fill record whose shares_delta equals the change in holdings, whose action matches that change's sign, and whose cash_after, date, ticker, price and target_weight match the order and the broker's new state. | no counterexample in 16,000 inputs · caught 44 of 50 planted bugs | [PR #51](https://github.com/Navistha/quant-assistant/pull/51), gate passed |
| `SimulatedBroker.submit_order` (paper_trading/simulator.py) | Submitting the same order twice in a row leaves holdings and cash unchanged on the second call and logs it as a hold with zero shares_delta. | no counterexample in 16,000 inputs · caught 27 of 50 planted bugs | [PR #52](https://github.com/Navistha/quant-assistant/pull/52), gate passed |
| `SimulatedBroker.submit_order` (paper_trading/simulator.py) | Starting with no position in the ticker, negating target_weight negates the resulting holding, swaps buy and sell (hold stays hold), and moves cash by the same amount in the opposite direction. | no counterexample in 16,000 inputs · caught 32 of 50 planted bugs | [PR #53](https://github.com/Navistha/quant-assistant/pull/53), gate passed |
| `run_backtest` (strategy/backtest.py) | Changing prices and signal values from position k on never changes any position, strategy return or equity value before position k. | no counterexample in 16,000 inputs · caught 38 of 88 planted bugs | [PR #54](https://github.com/Navistha/quant-assistant/pull/54), gate passed |
| `run_backtest` (strategy/backtest.py) | Changing the signal at position k and after, with prices kept the same, never changes any position, return or equity value at positions up to and including k, because a signal only takes effect the next day. | no counterexample in 16,000 inputs · caught 36 of 88 planted bugs | [PR #55](https://github.com/Navistha/quant-assistant/pull/55), gate passed |
| `run_backtest` (strategy/backtest.py) | Raising transaction_cost_bps never raises any daily strategy return or equity value, and leaves the trade count unchanged. | no counterexample in 16,000 inputs · caught 38 of 88 planted bugs | [PR #56](https://github.com/Navistha/quant-assistant/pull/56), gate passed |
| `run_backtest` (strategy/backtest.py) | The equity, return and position series keep the input's length and index, positions stay within [-1, 1], there is no trade on the first day so n_trades is at most len(df) - 1, win_rate is in [0, 1] and max_drawdown is in [-1, 0]. | no counterexample in 16,000 inputs · caught 49 of 88 planted bugs | [PR #57](https://github.com/Navistha/quant-assistant/pull/57), gate passed |
| `run_backtest` (strategy/backtest.py) | Negating the signal keeps the trade count the same and never makes the two daily returns sum above zero, and with zero cost it negates every daily return exactly. | no counterexample in 16,000 inputs · caught 36 of 88 planted bugs | [PR #58](https://github.com/Navistha/quant-assistant/pull/58), gate passed |
| `run_backtest` (strategy/backtest.py) | When the close never changes, every daily return is at most zero, equity never rises and stays at or below 1, sharpe and cagr are at most zero, and with zero cost the equity stays exactly 1. | no counterexample in 16,000 inputs · caught 48 of 88 planted bugs | [PR #59](https://github.com/Navistha/quant-assistant/pull/59), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | A broker with no holdings is worth exactly its cash, whatever prices are given. | no counterexample in 16,000 inputs · caught 2 of 9 planted bugs | [PR #60](https://github.com/Navistha/quant-assistant/pull/60), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | A held ticker with no price counts as price 0.0, and prices for tickers not held never change the value. | no counterexample in 16,000 inputs · caught 7 of 9 planted bugs | [PR #61](https://github.com/Navistha/quant-assistant/pull/61), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | Changing the price of one held ticker by some amount changes the value by that ticker's shares times the amount, within float tolerance. | no counterexample in 16,000 inputs · caught 9 of 9 planted bugs | [PR #62](https://github.com/Navistha/quant-assistant/pull/62), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | With the same holdings and prices, raising or lowering cash by d changes the value by d, within float tolerance. | no counterexample in 16,000 inputs · caught 6 of 9 planted bugs | [PR #63](https://github.com/Navistha/quant-assistant/pull/63), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | portfolio_value changes neither the broker's cash and holdings nor the prices dict, and calling it twice gives the same value. | no counterexample in 16,000 inputs · caught 6 of 9 planted bugs | [PR #64](https://github.com/Navistha/quant-assistant/pull/64), gate passed |
| `SimulatedBroker.portfolio_value` (paper_trading/simulator.py) | Reversing the insertion order of the holdings dict leaves the value unchanged, within float tolerance. | no counterexample in 16,000 inputs · caught 6 of 9 planted bugs | [PR #65](https://github.com/Navistha/quant-assistant/pull/65), gate passed |
| `get_signal` (strategy/signals.py) | For any name that is not registered, get_signal raises ValueError, and the message contains the requested name and every registered name. | no counterexample in 16,000 inputs · caught 3 of 3 planted bugs | [PR #29](https://github.com/Navistha/quant-assistant/pull/29), gate passed |
| `get_signal` (strategy/signals.py) | For every registered name, get_signal returns a callable without raising, and calling it again with the same name returns the identical object. | no counterexample in 201 inputs · caught 3 of 3 planted bugs | [PR #30](https://github.com/Navistha/quant-assistant/pull/30), gate passed |
| `get_signal` (strategy/signals.py) | Lookup is an exact key match: a case-changed, padded or otherwise altered version of a registered name that is not itself registered raises ValueError. | no counterexample in 357 inputs · caught 3 of 3 planted bugs | [PR #31](https://github.com/Navistha/quant-assistant/pull/31), gate passed |
| `get_signal` (strategy/signals.py) | Any sequence of get_signal calls, successful or failing, leaves the set of registered names and the object returned for each registered name unchanged. | no counterexample in 16,000 inputs · caught 3 of 3 planted bugs | [PR #32](https://github.com/Navistha/quant-assistant/pull/32), gate passed |
| `print_report` (strategy/backtest.py) | print_report returns None and prints a blank line, then a header, then exactly five lines in this order: CAGR, Sharpe ratio, Max drawdown, Win rate and # of trades, each ending with a newline. | no counterexample in 16,000 inputs · caught 6 of 6 planted bugs | [PR #66](https://github.com/Navistha/quant-assistant/pull/66), gate passed |
| `print_report` (strategy/backtest.py) | The output starts with a newline and then a header holding the ticker and signal name exactly as given, ticker first, for any text, including empty, non-ASCII and multi-line text. | no counterexample in 16,000 inputs · caught 1 of 6 planted bugs | [PR #67](https://github.com/Navistha/quant-assistant/pull/67), gate passed |
| `print_report` (strategy/backtest.py) | The CAGR, Max drawdown and Win rate lines each show their value as a percentage ending in '%' that, divided by 100, is within half a basis point of the value, with the sign kept. | no counterexample in 16,000 inputs · caught 3 of 6 planted bugs | [PR #68](https://github.com/Navistha/quant-assistant/pull/68), gate passed |
| `print_report` (strategy/backtest.py) | The Sharpe ratio line shows a plain number, not a percentage, within 0.005 of result.sharpe, with the sign kept. | no counterexample in 16,000 inputs · caught 1 of 6 planted bugs | [PR #69](https://github.com/Navistha/quant-assistant/pull/69), gate passed |
| `print_report` (strategy/backtest.py) | The '# of trades' line shows result.n_trades as an exact integer, with no rounding, scaling or percent sign, including zero, negative and large counts. | no counterexample in 16,000 inputs · caught 1 of 6 planted bugs | [PR #70](https://github.com/Navistha/quant-assistant/pull/70), gate passed |
| `apply_position_limits` (strategy/risk.py) | Every output weight lies in [-max_position_weight, max_position_weight], and the result keeps the input's length and index labels in the same order. | no counterexample in 16,000 inputs · caught 4 of 5 planted bugs | [PR #33](https://github.com/Navistha/quant-assistant/pull/33), gate passed |
| `apply_position_limits` (strategy/risk.py) | A weight already inside the band [-cap, cap] comes back unchanged, and a weight outside it comes back exactly equal to the nearer bound, cap or -cap. | no counterexample in 16,000 inputs · caught 5 of 5 planted bugs | [PR #34](https://github.com/Navistha/quant-assistant/pull/34), gate passed |
| `apply_position_limits` (strategy/risk.py) | Negating every input weight negates every output weight, so long and short positions get the same limit. | no counterexample in 16,000 inputs · caught 5 of 5 planted bugs | [PR #35](https://github.com/Navistha/quant-assistant/pull/35), gate passed |
| `apply_position_limits` (strategy/risk.py) | Applying the limit with a larger cap and then with a smaller cap gives the same result as applying only the smaller cap, and applying the same cap twice changes nothing. | no counterexample in 16,000 inputs · caught 1 of 5 planted bugs | [PR #36](https://github.com/Navistha/quant-assistant/pull/36), gate passed |
| `check_kill_switch` (strategy/risk.py) | If the kill switch fires on an equity curve, it still fires after any further equity values are appended, and the result is always a plain bool. | no counterexample in 16,000 inputs · caught 2 of 8 planted bugs | [PR #37](https://github.com/Navistha/quant-assistant/pull/37), gate passed |
| `check_kill_switch` (strategy/risk.py) | For the same equity curve, if the kill switch fires with a larger max_portfolio_drawdown it also fires with any smaller one. | no counterexample in 16,000 inputs · caught 3 of 8 planted bugs | [PR #38](https://github.com/Navistha/quant-assistant/pull/38), gate passed |
| `check_kill_switch` (strategy/risk.py) | A positive equity curve that never goes down has no drawdown, so it never fires for any max_portfolio_drawdown of zero or more. | no counterexample in 16,000 inputs · caught 6 of 8 planted bugs | [PR #39](https://github.com/Navistha/quant-assistant/pull/39), gate passed |
| `check_kill_switch` (strategy/risk.py) | If some equity value lies clearly below (1 - max_portfolio_drawdown) times an earlier peak, the kill switch fires, whatever comes before or after. | no counterexample in 16,000 inputs · caught 5 of 8 planted bugs | [PR #40](https://github.com/Navistha/quant-assistant/pull/40), gate passed |
| `check_kill_switch` (strategy/risk.py) | Multiplying every equity value by a power of two does not change whether the kill switch fires, because drawdown is relative to the running peak. | no counterexample in 16,000 inputs · caught 3 of 8 planted bugs | [PR #41](https://github.com/Navistha/quant-assistant/pull/41), gate passed |
| `size_position` (strategy/risk.py) | size_position returns a pandas Series with exactly the same index and length as the raw signal and price it is given, empty input included. | no counterexample in 16,000 inputs · caught 18 of 22 planted bugs | [PR #42](https://github.com/Navistha/quant-assistant/pull/42), gate passed |
| `size_position` (strategy/risk.py) | For positive prices and finite signals, every position size_position returns is a finite number (no NaN or infinity), including when the price never moves and volatility is zero. | no counterexample in 16,000 inputs · caught 19 of 22 planted bugs | [PR #43](https://github.com/Navistha/quant-assistant/pull/43), gate passed |
| `size_position` (strategy/risk.py) | Every non-NaN position returned has absolute value at most limits.max_position_weight, even after the stop-loss step and for any cap from 0 up. | no counterexample in 16,000 inputs · caught 19 of 22 planted bugs | [PR #44](https://github.com/Navistha/quant-assistant/pull/44), gate passed |
| `size_position` (strategy/risk.py) | No position points the opposite way from its raw signal, and a zero raw signal always gives a zero position (NaN positions are skipped). | no counterexample in 16,000 inputs · caught 18 of 22 planted bugs | [PR #45](https://github.com/Navistha/quant-assistant/pull/45), gate passed |
| `size_position` (strategy/risk.py) | Changing price and raw signal from position k onward, position k itself included, never changes any position before k. | no counterexample in 16,000 inputs · caught 19 of 22 planted bugs | [PR #71](https://github.com/Navistha/quant-assistant/pull/71), gate passed |
| `size_position` (strategy/risk.py) | Multiplying every price by the same positive power of two leaves all positions unchanged, because the pipeline only works with percentage returns and a percentage stop. | no counterexample in 16,000 inputs · caught 18 of 22 planted bugs | [PR #72](https://github.com/Navistha/quant-assistant/pull/72), gate passed |
| `volatility_target_weight` (strategy/risk.py) | The output has the input's index, contains no NaN, never exceeds 1.0, and is never negative when target_annual_vol is non-negative. | no counterexample in 16,000 inputs · caught 11 of 18 planted bugs | [PR #73](https://github.com/Navistha/quant-assistant/pull/73), gate passed |
| `volatility_target_weight` (strategy/risk.py) | Changing returns from position k on, including position k itself, never changes any weight before position k. | no counterexample in 16,000 inputs · caught 9 of 18 planted bugs | [PR #74](https://github.com/Navistha/quant-assistant/pull/74), gate passed |
| `volatility_target_weight` (strategy/risk.py) | For non-negative targets, a larger target_annual_vol never gives a smaller weight at any position. | no counterexample in 16,000 inputs · caught 9 of 18 planted bugs | [PR #75](https://github.com/Navistha/quant-assistant/pull/75), gate passed |
| `volatility_target_weight` (strategy/risk.py) | Multiplying every return by a factor above 1 (raising realized vol) never increases any weight, keeps zero weights at zero, and divides any uncapped positive weight by that factor. | no counterexample in 16,000 inputs · caught 10 of 18 planted bugs | [PR #76](https://github.com/Navistha/quant-assistant/pull/76), gate passed |
| `volatility_target_weight` (strategy/risk.py) | Negating every return leaves every weight unchanged, because realized vol does not depend on the sign of returns. | no counterexample in 16,000 inputs · caught 9 of 18 planted bugs | [PR #77](https://github.com/Navistha/quant-assistant/pull/77), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | The result has the same index as the input frame, contains no NaN, and every value is -1, 0 or 1, for any window sizes including ones longer than the data. | no counterexample in 16,000 inputs · caught 13 of 24 planted bugs | [PR #7](https://github.com/Navistha/quant-assistant/pull/7), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | Before the longer of the two windows has filled (the first max(fast, slow) - 1 rows) the position is always 0. | no counterexample in 16,000 inputs · caught 16 of 24 planted bugs | [PR #8](https://github.com/Navistha/quant-assistant/pull/8), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | Changing the closes from position k on, including position k itself, never changes any position before k. | no counterexample in 16,000 inputs · caught 13 of 24 planted bugs | [PR #9](https://github.com/Navistha/quant-assistant/pull/9), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | Swapping the fast and slow windows negates every position, so equal windows always give 0. | no counterexample in 16,000 inputs · caught 17 of 24 planted bugs | [PR #10](https://github.com/Navistha/quant-assistant/pull/10), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | Negating every close negates every position. | no counterexample in 16,000 inputs · caught 16 of 24 planted bugs | [PR #11](https://github.com/Navistha/quant-assistant/pull/11), gate passed |
| `dual_moving_average_signal` (strategy/signals.py) | With fast < slow, a strictly rising close series is long (+1) and a strictly falling one is short (-1) at every row from slow - 1 on, because the fast MA is above or below the slow MA there. | no counterexample in 16,000 inputs · caught 15 of 24 planted bugs | [PR #12](https://github.com/Navistha/quant-assistant/pull/12), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | The result is a pandas Series on exactly the same index as df, and every value is -1.0, 0.0 or 1.0 with no NaN left over, for any window and any finite z_entry. | no counterexample in 16,000 inputs · caught 22 of 39 planted bugs | [PR #13](https://github.com/Navistha/quant-assistant/pull/13), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | The first window-1 positions are always 0, because no full rolling window exists yet, and with window 1 every position is 0, because the sample std of one price is undefined. | no counterexample in 16,000 inputs · caught 21 of 39 planted bugs | [PR #14](https://github.com/Navistha/quant-assistant/pull/14), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | Changing Close from position k on, position k included, never changes any position before k. | no counterexample in 16,000 inputs · caught 20 of 39 planted bugs | [PR #15](https://github.com/Navistha/quant-assistant/pull/15), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | For any non-negative z_entry, negating every Close negates every position, so long and short swap and flat stays flat. | no counterexample in 16,000 inputs · caught 27 of 39 planted bugs | [PR #16](https://github.com/Navistha/quant-assistant/pull/16), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | With z_entry >= 0, a short (-1) only appears when Close is strictly above the mean of its trailing window, a long (+1) only when strictly below, and a Close exactly equal to its trailing mean is always flat. | no counterexample in 16,000 inputs · caught 24 of 39 planted bugs | [PR #17](https://github.com/Navistha/quant-assistant/pull/17), gate passed |
| `mean_reversion_signal` (strategy/signals.py) | For non-negative thresholds lo <= hi, every nonzero position at z_entry=hi also appears with the same sign at z_entry=lo, so raising the threshold never adds or flips a position. | no counterexample in 16,000 inputs · caught 22 of 39 planted bugs | [PR #18](https://github.com/Navistha/quant-assistant/pull/18), gate passed |
| `momentum_signal` (strategy/signals.py) | The result is a Series with the same index as df, and every value is exactly -1.0, 0.0 or 1.0, never NaN, even when prices are zero or negative. | no counterexample in 16,000 inputs · caught 8 of 19 planted bugs | [PR #19](https://github.com/Navistha/quant-assistant/pull/19), gate passed |
| `momentum_signal` (strategy/signals.py) | For any threshold, the first min(lookback, len(df)) positions are 0 because there is not yet a full lookback window of history. | no counterexample in 16,000 inputs · caught 11 of 19 planted bugs | [PR #20](https://github.com/Navistha/quant-assistant/pull/20), gate passed |
| `momentum_signal` (strategy/signals.py) | Changing Close prices from position k on, including position k itself, never changes any position before k. | no counterexample in 16,000 inputs · caught 8 of 19 planted bugs | [PR #21](https://github.com/Navistha/quant-assistant/pull/21), gate passed |
| `momentum_signal` (strategy/signals.py) | With threshold 0 and positive prices, once there is a full lookback window the position is 1 when Close went up over the lookback days, -1 when it went down, and 0 when it is unchanged. | no counterexample in 16,000 inputs · caught 9 of 19 planted bugs | [PR #22](https://github.com/Navistha/quant-assistant/pull/22), gate passed |
| `momentum_signal` (strategy/signals.py) | Raising the threshold never makes any position larger: for t1 <= t2 the position with t1 is at least the position with t2 at every date. | no counterexample in 16,000 inputs · caught 9 of 19 planted bugs | [PR #23](https://github.com/Navistha/quant-assistant/pull/23), gate passed |
| `momentum_signal` (strategy/signals.py) | Multiplying every Close price by the same positive power of two leaves every position unchanged, because the signal depends only on returns. | no counterexample in 16,000 inputs · caught 8 of 19 planted bugs | [PR #24](https://github.com/Navistha/quant-assistant/pull/24), gate passed |
| `register` (strategy/signals.py) | After decorating, SIGNAL_REGISTRY maps the exact given name, with no stripping or case change, to the decorated object itself. | no counterexample in 16,000 inputs · caught 1 of 1 planted bug | [PR #83](https://github.com/Navistha/quant-assistant/pull/83), gate passed |
| `register` (strategy/signals.py) | Registering under a name adds only that key: every other registry entry, including one registered just before, keeps the same object, and no other keys appear. | no counterexample in 16,000 inputs · caught 1 of 1 planted bug | [PR #84](https://github.com/Navistha/quant-assistant/pull/84), gate passed |
| `register` (strategy/signals.py) | Registering a second object under a name that is already registered replaces the entry with the second object and does not change how many entries there are. | no counterexample in 16,000 inputs · caught 1 of 1 planted bug | [PR #85](https://github.com/Navistha/quant-assistant/pull/85), gate passed |
| `register` (strategy/signals.py) | Calling register(name) by itself leaves the registry unchanged, and the decorator it returns later registers under its own name, even when another decorator was created in between. | no counterexample in 16,000 inputs · caught 1 of 1 planted bug | [PR #86](https://github.com/Navistha/quant-assistant/pull/86), gate passed |

## Coverage holes

- `apply_stop_loss` (strategy/risk.py): never tried "drop then hold long"
- `plot_equity_curve` (strategy/backtest.py): never tried "constant curve"

The rules were never tried on these kinds of input, so treat those cases as untested.

## What we couldn't verify, and why

**Vacuous (2)**

- `apply_position_limits` (strategy/risk.py), "Calling the function leaves the input weight Series' values and index unchanged, even when some weights are clipped.": the rule noticed none of the 5 bugs we planted to test it
- `register` (strategy/signals.py), "Applying the decorator from register(name) to any object returns that exact object, not a copy or wrapper.": the rule noticed none of the 1 bug we planted to test it

**Triage unsure (4)**

- `plot_equity_curve` (strategy/backtest.py), "The returned path is a .png file directly inside OUTPUT_DIR whose name starts with the ticker and contains the signal name, and the file exists after the call.": Neither the function nor the property caused this failure. The test environment is missing a dependency. plot_equity_curve imports matplotlib on its first line, and the check raised ModuleNotFoundError before any plotting ran. matplotlib is declared in requirements.txt (`matplotlib>=3.8.0`), so the function is right to expect it. The property's logic also holds for this input: with ticker='' and signal_name='' the code builds OUTPUT_DIR / '__equity.png'. That path's parent is OUTPUT_DIR, its suffix is '.png', it starts with '', '' is in the rest of the name, and fig.savefig creates the file. So no assertion would fail if matplotlib were installed. To settle it, re-run the property in an environment with requirements.txt installed. This counterexample shows no defect, so I can name no flaw in the property and no bug in the function.
- `plot_equity_curve` (strategy/backtest.py), "For any non-empty finite equity curve, including one point, a constant, negative values or a date index, the call writes a non-empty PNG file at the returned path, even when that file did not exist before.": The error is ModuleNotFoundError: No module named 'matplotlib', raised by the first line of plot_equity_curve (`import matplotlib`) before any plotting runs. So the counterexample says nothing about the input (values=[0], dated=false): any input would fail the same way. matplotlib is a declared dependency (requirements.txt line 8: `matplotlib>=3.8.0`), so this is a gap in the test environment, not a bug in the function. It is also not a flaw in the property: the claim, strategy and check look fair for this input. What would settle it: rerun the property in an environment where requirements.txt is installed, so matplotlib can be imported, and see whether the PNG check passes for a single-point, all-zero, non-dated curve.
- `plot_equity_curve` (strategy/backtest.py), "Plotting leaves result.equity_curve unchanged: same values, index, dtype and name.": The counterexample does not test the claim at all. plot_equity_curve stopped at its first line, `import matplotlib`, with ModuleNotFoundError. It never reached result.equity_curve.plot(...), so no mutation of the series was observed. This is not a function bug: matplotlib is a declared dependency (requirements.txt line 8: `matplotlib>=3.8.0`), and the function never promises to work without it. It is not a flaw in the property either: the inputs are valid (a one-point float series with a RangeIndex and no name), the claim is reasonable, and the check is correct. The failure comes from the test environment, which is missing a required package. One fact would settle it: rerun the property in an environment with requirements.txt installed. Then the claim gets tested for real. For the record, nothing in the function obviously mutates the series (Series.plot does not change its data, index, dtype or name), so a pass is the likely outcome.
- `plot_equity_curve` (strategy/backtest.py), "Each call closes the figure it creates, so the number of open matplotlib figures is the same before and after the call.": This counterexample says nothing about whether the function closes its figure. The check failed with `ModuleNotFoundError: No module named 'matplotlib'` on its first `plot_equity_curve` call, at the function's `import matplotlib` line, before any figure existed or any count was taken. matplotlib is a declared dependency (`requirements.txt` line 8: `matplotlib>=3.8.0`), so the function's code is fine and so is the property's claim, strategy and check. The real fault is that the test environment does not have the dependency installed. Reading the code, the function looks correct: it creates exactly one figure with `plt.subplots` and closes it with `plt.close(fig)` before returning, so the figure count should match before and after. That cannot be confirmed until the property is run again in an environment with matplotlib installed. That rerun would settle the verdict.

## Night shift log

- **Hours unattended:** 1h 23m (time the pipeline was running, in 3 runs)
- **Crashes recovered:** 2
  - crashed 2026-12-22 18:22; resumed 2026-12-22 18:23 in the Vacuity step, at rule 81 of 90
  - crashed 2026-12-22 18:23; resumed 2026-12-22 18:24 in the Vacuity step, at rule 81 of 90
- **Deeper rounds:** 1
- **AI calls:** 9 by the Shipper; Spec Writer and Triage not recorded
- **Estimated AI cost:** $1.28 for the Shipper (covered by the plan, billed $0)
- **Plan-limit pauses:** 0

☕ While you slept: at least 11,120,874 inputs tried, 80 rules turned into tests, 3 bugs flagged. Good morning.
