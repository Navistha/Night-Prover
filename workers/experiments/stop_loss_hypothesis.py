"""B2 part 1: a hand-written Hypothesis test for strategy/risk.py apply_stop_loss.

python -m workers.experiments.stop_loss_hypothesis [--examples 500]

Claim: once the stop-loss triggers, the position stays 0 until the input signal changes side.
The generated positions keep one sign for the whole series, so after a stop every later
position must be 0. Run from the repo root; the target is imported from a sandbox worktree.
"""
import argparse

from hypothesis import given, settings
from hypothesis import strategies as st

from workers.sandbox import activate, prepare


def main() -> None:
    ap = argparse.ArgumentParser(prog="python -m workers.experiments.stop_loss_hypothesis")
    ap.add_argument("--target", default="targets/quant-assistant.yaml")
    ap.add_argument("--work", default=".np-work")
    ap.add_argument("--examples", type=int, default=500)
    args = ap.parse_args()

    activate(*prepare(args.target, args.work, "b2-stop-loss"))
    import numpy as np
    import pandas as pd
    from strategy.risk import RiskLimits, apply_stop_loss

    day = st.tuples(st.floats(min_value=-0.3, max_value=0.3), st.floats(min_value=0.1, max_value=1.0))

    @settings(max_examples=args.examples, deadline=None, database=None)
    @given(days=st.lists(day, min_size=2, max_size=60), side=st.sampled_from([1.0, -1.0]), stop=st.floats(0.01, 0.3))
    def stays_flat_after_stop(days, side, stop):
        price = pd.Series(100 * np.cumprod([1 + r for r, _ in days]))
        positions = pd.Series([side * size for _, size in days])
        adjusted = apply_stop_loss(price, positions, RiskLimits(stop_loss_pct=stop))
        stops = [i for i in range(len(days)) if adjusted.iloc[i] == 0]
        if stops:
            reopened = [i for i in range(stops[0], len(days)) if adjusted.iloc[i] != 0]
            assert not reopened, (
                f"stopped out on day {stops[0]}, position back to {adjusted.iloc[reopened[0]]} "
                f"on day {reopened[0]} while the signal stayed {'long' if side > 0 else 'short'}"
            )

    try:
        stays_flat_after_stop()
        print(f"HELD: no counterexample in {args.examples} inputs")
    except AssertionError as e:
        print(f"BROKEN: {e}")
        print(*getattr(e, "__notes__", []), sep="\n")  # Hypothesis puts the minimal input here


if __name__ == "__main__":
    main()
