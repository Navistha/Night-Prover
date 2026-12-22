"""python -m pytest workers/test_vacuity.py

Methods and decorated functions: finding them, taking their decorators off, and a real mutmut run on each kind.
"""
import ast

import pytest

from workers import sandbox, vacuity
from workers.test_src_layout import make_target  # noqa: F401 - a fixture

CODE = '''\
import functools


def twice(times):
    def wrap(f):
        @functools.wraps(f)
        def inner(*args):
            return f(*args) * times
        return inner
    return wrap


@functools.lru_cache(maxsize=None)
@twice(
    times=2,  # doubles the result
)
def cached(x):
    return x + 1


def double(x):
    return x * 2


class Other:
    def double(self, x):
        return x


class Maths:
    def double(self, x):
        return x * 2

    @staticmethod
    def static(x):
        return x * 2

    @classmethod
    @functools.wraps(double)
    def both(cls, x):
        return x * 2

    @property
    def three(self):
        return 1 + 2'''


def test_locate_names_functions_and_methods_like_mutmut(tmp_path):
    (tmp_path / "m.py").write_text(CODE, encoding="utf-8")
    assert vacuity.locate(tmp_path, "m.py::double")[:2] == ("m.py", "x_double")
    path, mangled, node = vacuity.locate(tmp_path, "m.py::Maths.double")
    assert (path, mangled) == ("m.py", "x\u01c1Maths\u01c1double")
    assert ast.unparse(node.body[0]) == "return x * 2"  # not Other.double
    for missing in ["m.py::static", "m.py::Maths.nope", "m.py::Nope.double", "m.py::double.x", "n.py::double"]:
        with pytest.raises(RuntimeError, match="not found"):
            vacuity.locate(tmp_path, missing)


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("@a\n@b.c(1)\ndef f():\n    return 1\n\nx = 1\n", "def f():\n    return 1\nf = a(b.c(1)(f))\n\nx = 1\n"),
        ("@a\nasync def f():\n    pass", "async def f():\n    pass\nf = a(f)"),
        ("@(lambda g: g)\ndef f(): pass\n", "def f(): pass\nf = (lambda g: g)(f)\n"),
        ("@staticmethod\ndef f(): pass\n", None),
        ("@classmethod\ndef f(): pass\n", None),
        ("def f(): pass\n", None),
    ],
)
def test_undecorate(tmp_path, before, after):
    file = tmp_path / "m.py"
    file.write_text(before, encoding="utf-8")
    vacuity.undecorate(file, vacuity.locate(tmp_path, "m.py::f")[2])
    assert file.read_text(encoding="utf-8") == (after or before)


@pytest.mark.parametrize(
    ("name", "call", "expected"),
    [
        ("cached", "maths.cached(x)", "(x + 1) * 2"),
        ("Maths.double", "maths.Maths().double(x)", "x + x"),
        ("Maths.static", "maths.Maths.static(x)", "x + x"),
        ("Maths.both", "maths.Maths.both(x)", "x + x"),
        ("Maths.three", "maths.Maths().three", "3"),
    ],
)
def test_vacuity_checks_methods_and_decorated_functions(make_target, name, call, expected):  # noqa: F811
    target, work = make_target(".", "", code=CODE)
    prop = {
        "id": f"np_demo.maths.{name}#value",
        "target": f"np_demo/maths.py::{name}",
        "strategy": "from hypothesis import strategies as st\nstrategies = {'x': st.integers()}\n",
        "check": f"from np_demo import maths\n\ndef check(x):\n    assert {call} == {expected}\n",
        "bins": [],
    }
    job = {
        "job_id": "demo", "property": prop, "round": 1, "budget": {"max_examples": 20, "timeout_s": 300},
        "target": str(target), "work_dir": str(work),
    }
    checked = vacuity.run_job(job)
    assert checked["status"] == "VACUITY_CHECKED", checked["error"]
    assert checked["mutants_killed"] > 0
    # Only the worktree was rewritten, and it is clean again.
    wt, _ = sandbox.prepare(target, work, prop["id"] + "@vacuity")
    assert (wt / "np_demo" / "maths.py").read_text(encoding="utf-8") == CODE


GLOBALS_CODE = '''\
def helper():
    return 1


def total(x):
    return x + helper()
'''


def test_vacuity_keeps_the_target_modules_globals(make_target):  # noqa: F811
    # mutmut wraps the target in a function from its own module; a check that swaps a collaborator
    # through `target.__globals__` must still reach the target's module, as it does in the prover.
    target, work = make_target(".", "", code=GLOBALS_CODE)
    check = (
        "from np_demo.maths import total\n\n"
        "def check(x):\n"
        "    g = total.__globals__\n"
        "    old = g['helper']\n"
        "    g['helper'] = lambda: 10\n"
        "    try:\n"
        "        assert total(x) == x + 10\n"
        "    finally:\n"
        "        g['helper'] = old\n"
    )
    prop = {
        "id": "np_demo.maths.total#adds-helper",
        "target": "np_demo/maths.py::total",
        "strategy": "from hypothesis import strategies as st\nstrategies = {'x': st.integers()}\n",
        "check": check,
        "bins": [],
    }
    job = {
        "job_id": "globals", "property": prop, "round": 1, "budget": {"max_examples": 20, "timeout_s": 300},
        "target": str(target), "work_dir": str(work),
    }
    checked = vacuity.run_job(job)
    assert checked["status"] == "VACUITY_CHECKED", checked["error"]
    assert checked["mutants_killed"] > 0


def test_matplotlib_is_stubbed_by_default():
    assert "matplotlib" in sandbox.DEFAULT_STUBS
