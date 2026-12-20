"""python -m pytest workers/test_src_layout.py

Runs the real sandbox, prover and vacuity workers on a small local git repo, with its code in the root and in src/.
"""
import os
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

from workers import prover, sandbox, vacuity

CODE = "def double(x):\n    return x * 2\n"


@pytest.fixture
def make_target(monkeypatch):
    """Returns a function that commits CODE to a new repo and gives (target yaml, work dir)."""
    base = Path(sandbox.REPO) / ".np-work" / "tmp"  # every path must be inside the repo
    base.mkdir(parents=True, exist_ok=True)
    tmp = Path(os.path.realpath(tempfile.mkdtemp(prefix="src-layout-", dir=base)))
    monkeypatch.setattr(sandbox, "TARGETS", str(tmp))
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.chdir(Path.cwd())  # the prover changes it; this puts it back

    def make(folder: str, setting: str) -> tuple[Path, Path]:
        repo = tmp / "work" / "repo"  # where the sandbox keeps its clone, so nothing is cloned
        package = repo / folder / "np_demo"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("", encoding="utf-8")
        (package / "maths.py").write_text(CODE, encoding="utf-8")
        sandbox.git("init", "--quiet", cwd=repo)
        sandbox.git("add", ".", cwd=repo)
        sandbox.git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "code", cwd=repo)
        target = tmp / "demo.yaml"
        target.write_text(f"repo: already-cloned\nstubs: []\n{setting}", encoding="utf-8")
        return target, tmp / "work"

    yield make
    for name in [n for n in sys.modules if n.split(".")[0] == "np_demo"]:
        del sys.modules[name]
    os.chdir(sandbox.REPO)  # Windows cannot delete the current folder
    shutil.rmtree(tmp, ignore_errors=True)


@pytest.mark.parametrize(("folder", "setting"), [(".", ""), ("src", "python_path: src\n")])
def test_prover_and_vacuity_import_the_target(make_target, folder, setting):
    target, work = make_target(folder, setting)
    path = "np_demo/maths.py" if folder == "." else f"{folder}/np_demo/maths.py"
    prop = {
        "id": f"{path.removesuffix('.py').replace('/', '.')}.double#adds-itself",
        "target": f"{path}::double",
        "strategy": "from hypothesis import strategies as st\nstrategies = {'x': st.integers()}\n",
        "check": "from np_demo.maths import double\n\ndef check(x):\n    assert double(x) == x + x\n",
        "bins": [{"name": "zero", "predicate": "x == 0"}],
    }
    job = {
        "job_id": "demo", "property": prop, "round": 1, "budget": {"max_examples": 20, "timeout_s": 300},
        "target": str(target), "work_dir": str(work),
    }
    held = prover.run_job(job)
    assert held["status"] == "HELD", held["error"]
    checked = vacuity.run_job(job)
    assert checked["status"] == "VACUITY_CHECKED", checked["error"]
    assert checked["mutants_killed"] > 0


def test_activate_order(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "path", ["before"])
    wt, stubs = tmp_path / "wt", tmp_path / "stubs"
    sandbox.activate(wt, stubs, "src")
    assert sys.path == [str(stubs), str(wt / "src"), str(wt), "before"]
    sandbox.activate(wt, stubs)
    assert sys.path[:2] == [str(stubs), str(wt)]


@pytest.mark.parametrize("bad", ["../x", "src/../..", "/etc", "C:/x", "'a\\b'"])
def test_python_path_stays_inside_the_target(make_target, bad):
    target, _ = make_target(".", f"python_path: {bad}\n")
    with pytest.raises(ValueError, match="python_path"):
        sandbox.python_path(target)
