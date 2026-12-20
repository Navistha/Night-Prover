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
import sys
from pathlib import Path

# Relative to this file: mutmut runs a copy of it that sits next to the mutated code.
root = Path(__file__).resolve().parents[1]
sys.path[:0] = [{stubs!r}, str(root / {python_path!r}), str(root)]
from hypothesis import given, settings

ns = {{}}
exec({strategy!r}, ns)
exec({check!r}, ns)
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


def locate(wt: Path, target: str) -> tuple[str, str, bool]:
    """Find `path/file.py::function` in the worktree; return (file path, function name, decorated).

    The returned names are read from the repo's own files (the job's text is only compared with
    them), so nothing from the job file reaches a command line.
    """
    path, _, function = target.partition("::")
    for file in wt.rglob("*.py"):
        rel = file.relative_to(wt).as_posix()
        if rel != path:
            continue
        for node in ast.parse(file.read_text(encoding="utf-8")).body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == function:
                return rel, node.name, bool(node.decorator_list)
    raise RuntimeError(f"{target} not found in the target repo")


def count_mutants(wt: Path, path: str, function: str, deadline: float) -> tuple[int, int]:
    """Run mutmut on the function's mutants only; return (caught, total).

    (0, total) also when the property never runs any mutated code: mutmut then stops early.
    """
    # mutmut names mutants after the import name, for which it only knows the repo root and src/.
    module = path.removesuffix(".py").replace("/", ".").removeprefix("src.")
    pattern = f"{module}.x_{function}__mutmut_*"
    done = run([*MUTMUT, "run", pattern], wt, deadline - time.monotonic())
    output = done.stdout + done.stderr
    if done.returncode != 0 and "could not find any test case for any mutant" not in output:
        raise RuntimeError(f"mutmut run failed (exit {done.returncode}):\n{output[-1500:]}")
    listing = run([*MUTMUT, "results", "--all", "true"], wt, deadline - time.monotonic())
    statuses = re.findall(rf"^\s*{re.escape(module)}\.x_{re.escape(function)}__mutmut_\d+: (.+?)\s*$", listing.stdout, re.M)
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
        path, function, is_decorated = locate(wt, prop["target"])
        if is_decorated:
            raise RuntimeError(f"{prop['target']} is decorated; mutmut does not mutate decorated functions, so vacuity cannot be checked")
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

        result["mutants_killed"], result["mutants_total"] = count_mutants(wt, path, function, deadline)
        if result["mutants_killed"] == 0:
            result["status"] = "REJECTED"
            result["error"] = f"vacuous: killed 0 of {result['mutants_total']} mutants of {function}"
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
