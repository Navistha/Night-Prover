"""Vacuity worker: does a HELD property notice small bugs planted in its target function?

mutmut mutates only the property's target function, in a clean worktree, and the property itself
(written as a pytest file) is the test. The property is REJECTED when it kills no mutant
("vacuous"), or when it fails in any of RERUNS runs on the unmutated code ("flaky").
The worktree is cleaned afterwards, even when interrupted.
"""
import ast
import os
import re
import subprocess
import sys
import time
import traceback
from pathlib import Path

from workers.sandbox import clean, prepare, python_path

RERUNS = 5
TEST_FILE = "tests/test_night_prover_vacuity.py"
CAUGHT = {"killed", "timeout", "segfault", "caught by type check"}  # mutant statuses that count as noticed
# Not `python -m mutmut`: on Windows mutmut's spawned workers must import mutmut.__main__ by name,
# which fails when it is the main module.
MUTMUT = [sys.executable, "-c", "from mutmut.__main__ import cli; cli()"]

TEST_TEMPLATE = """\
# Written by workers.vacuity for one run; the worktree is cleaned afterwards.
import functools
import gc
import inspect
import sys
import types
from pathlib import Path

# Relative to this file: mutmut runs a copy of it that sits next to the mutated code.
root = Path(__file__).resolve().parents[1]
sys.path[:0] = [{stubs!r}, str(root / {python_path!r}), str(root)]
import pytest
from hypothesis import given, settings


@pytest.fixture(scope="module", autouse=True)
def forget_cached_results():
    # mutmut runs this test more than once per process; a result that the repo's own code cached would hide a planted bug.
    for f in gc.get_objects():
        if type(f) is functools._lru_cache_wrapper:
            code = getattr(inspect.unwrap(f), "__code__", None)
            if code and root in Path(code.co_filename).resolve().parents:
                f.cache_clear()


def _calls(f):
    def call(*args, **kwargs):
        return f(*args, **kwargs)
    return call


def module_globals(f):
    # mutmut replaces a mutated function with a wrapper defined in mutmut's own module, so a check that
    # reaches the target's module through `f.__globals__` (to swap a collaborator, say) would get mutmut's.
    # Give it a wrapper that calls mutmut's, so mutants still run, but has the target module's globals.
    module = sys.modules.get(getattr(f, "__module__", None) or "")
    file = getattr(module, "__file__", None)
    if not isinstance(f, types.FunctionType) or not file or f.__globals__ is vars(module):
        return f
    if root not in Path(file).resolve().parents:
        return f
    call = types.FunctionType(_calls(None).__code__, vars(module), f.__name__, None, (types.CellType(f),))
    return functools.update_wrapper(call, f)


ns = {{}}
exec({strategy!r}, ns)
exec({check!r}, ns)
for _name, _value in list(ns.items()):
    ns[_name] = module_globals(_value)
# Same inputs on every run, so a mutant's result and a rerun's result are reproducible.
test_property = settings(max_examples={examples}, deadline=None, database=None, derandomize=True)(
    given(**ns["strategies"])(ns["check"])
)
"""


def mutmut_config(wt: Path, source: str) -> str:
    """setup.cfg [mutmut] section: mutate one file, copy the rest of the repo, run only our test."""
    copy = sorted(p.name for p in wt.iterdir() if p.name not in {".git", "mutants", "setup.cfg"})
    lines = "\n    ".join
    return (
        "[mutmut]\n"
        f"source_paths =\n    {source}\n"
        f"also_copy =\n    {lines(copy)}\n"
        f"pytest_add_cli_args_test_selection =\n    {TEST_FILE}\n"
        "pytest_add_cli_args =\n    -p\n    no:cacheprovider\n"
    )


def run(cmd: list[str], wt: Path, timeout_s: float) -> subprocess.CompletedProcess:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    return subprocess.run(cmd, cwd=wt, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout_s)


def locate(wt: Path, target: str) -> tuple[str, str, ast.FunctionDef | ast.AsyncFunctionDef]:
    """Find `path/file.py::function` or `path/file.py::Class.method`; return (file path, mutmut's name for it, its node).

    The returned names are read from the repo's own files (the job's text is only compared with
    them), so nothing from the job file reaches a command line.
    """
    path, _, name = target.partition("::")
    class_name, _, function = name.rpartition(".")
    for file in wt.rglob("*.py"):
        rel = file.relative_to(wt).as_posix()
        if rel != path:
            continue
        scopes = [("x_", ast.parse(file.read_text(encoding="utf-8")).body)]
        if class_name:
            classes = [n for n in scopes[0][1] if isinstance(n, ast.ClassDef) and n.name == class_name]
            scopes = [(f"x\u01c1{c.name}\u01c1", c.body) for c in classes]
        for prefix, body in scopes:
            for node in body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == function:
                    return rel, prefix + node.name, node
    raise RuntimeError(f"{target} not found in the target repo")


def undecorate(file: Path, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    """Turn `@d1 @d2 def f` into `def f` followed by `f = d1(d2(f))`, which does the same.

    mutmut skips a decorated function, except one with only @staticmethod or @classmethod; those are left alone.
    """
    decorators = node.decorator_list
    if not decorators or (len(decorators) == 1 and isinstance(decorators[0], ast.Name) and decorators[0].id in {"staticmethod", "classmethod"}):
        return
    call = node.name
    for decorator in reversed(decorators):
        text = ast.unparse(decorator)
        if not isinstance(decorator, (ast.Name, ast.Attribute, ast.Call)):
            text = f"({text})"  # a lambda, say
        call = f"{text}({call})"
    lines = file.read_text(encoding="utf-8").split("\n")
    header = lines[node.lineno - 1]
    indent = header[: len(header) - len(header.lstrip())]
    lines.insert(node.end_lineno, f"{indent}{node.name} = {call}")
    del lines[decorators[0].lineno - 1 : node.lineno - 1]
    file.write_text("\n".join(lines), encoding="utf-8")


def count_mutants(wt: Path, path: str, mangled: str, deadline: float) -> tuple[int, int]:
    """Run mutmut on the mutants of one function, given by its name in mutmut; return (caught, total).

    (0, total) also when the property never runs any mutated code: mutmut then stops early.
    """
    # mutmut names mutants after the import name, for which it only knows the repo root and src/.
    module = path.removesuffix(".py").replace("/", ".").removeprefix("src.")
    pattern = f"{module}.{mangled}__mutmut_*"
    done = run([*MUTMUT, "run", pattern], wt, deadline - time.monotonic())
    output = done.stdout + done.stderr
    if done.returncode != 0 and "could not find any test case for any mutant" not in output:
        # Last line: the orchestrator quotes it as the reason.
        why = "\nthe property fails on the unmutated code under mutmut, so no planted bug was tried" if "failed to collect stats" in output else ""
        raise RuntimeError(f"mutmut run failed (exit {done.returncode}):\n{output[-1500:]}{why}")
    listing = run([*MUTMUT, "results", "--all", "true"], wt, deadline - time.monotonic())
    statuses = re.findall(rf"^\s*{re.escape(module)}\.{re.escape(mangled)}__mutmut_\d+: (.+?)\s*$", listing.stdout, re.M)
    return sum(s in CAUGHT for s in statuses), len(statuses)


def run_job(job: dict) -> dict:
    """Run one vacuity job (contracts/worker-io.schema.json, vacuity_result)."""
    prop, budget = job["property"], job["budget"]
    result = {
        "job_id": job["job_id"],
        "status": "ERROR",
        "mutants_killed": 0,
        "mutants_total": 0,
        "reruns_failed": 0,
        "duration_s": 0.0,
        "error": None,
    }
    start = time.monotonic()
    deadline = start + budget["timeout_s"]
    # Own worktree, so a prover job on the same property never sees the planted bugs.
    wt, stubs = prepare(job["target"], job["work_dir"], prop["id"] + "@vacuity")
    try:
        path, mangled, node = locate(wt, prop["target"])
        undecorate(wt / path, node)
        test = wt / TEST_FILE
        test.parent.mkdir(exist_ok=True)
        test.write_text(
            TEST_TEMPLATE.format(
                stubs=str(stubs),
                python_path=python_path(job["target"]),
                strategy=prop["strategy"],
                check=prop["check"],
                examples=budget["max_examples"],
            ),
            encoding="utf-8",
        )
        (wt / "setup.cfg").write_text(mutmut_config(wt, path), encoding="utf-8")

        result["mutants_killed"], result["mutants_total"] = count_mutants(wt, path, mangled, deadline)
        if result["mutants_killed"] == 0:
            result["status"] = "REJECTED"
            result["error"] = f"vacuous: killed 0 of {result['mutants_total']} mutants of {prop['target'].partition('::')[2]}"
        else:
            for _ in range(RERUNS):
                rerun = run([sys.executable, "-m", "pytest", TEST_FILE, "-q", "-p", "no:cacheprovider"], wt, deadline - time.monotonic())
                result["reruns_failed"] += rerun.returncode != 0
            if result["reruns_failed"]:
                result["status"] = "REJECTED"
                result["error"] = f"flaky: failed {result['reruns_failed']} of {RERUNS} reruns on the unmutated code"
            else:
                result["status"] = "VACUITY_CHECKED"
    except subprocess.TimeoutExpired:
        result["error"] = f"timed out after {budget['timeout_s']}s"
    except RuntimeError as e:
        result["error"] = str(e)
    except Exception:
        result["error"] = traceback.format_exc(limit=5)
    finally:
        clean(wt)
    result["duration_s"] = round(time.monotonic() - start, 3)
    return result
