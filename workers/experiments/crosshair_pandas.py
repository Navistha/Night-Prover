"""B2 part 2: CrossHair contract for a pandas function. Run from the repo root (after the sandbox
command in crosshair_targets.py):

crosshair check workers.experiments.crosshair_pandas.momentum_in_range --report_all --per_condition_timeout 120 --unblock os.add_dll_directory socket.gethostname

Both events go after one --unblock (a second --unblock replaces the first). They let pandas and numpy import on Windows (DLL folder setup, hostname lookup).
"""
from pathlib import Path

from workers.sandbox import activate

WORK = Path(".np-work").resolve()
activate(WORK / "worktrees" / "b2-crosshair", WORK / "stubs")

import pandas as pd  # noqa: E402
from strategy.signals import momentum_signal  # noqa: E402


def momentum_in_range(closes: list[float], lookback: int) -> bool:
    """The momentum signal stays within [-1, 1].

    pre: 1 <= lookback <= 5
    pre: 1 <= len(closes) <= 10
    pre: all(c > 0 for c in closes)
    post: __return__
    """
    signal = momentum_signal(pd.DataFrame({"Close": closes}), lookback=lookback)
    return bool(signal.between(-1, 1).all())
