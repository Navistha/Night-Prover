"""python -m pytest workers/test_src_layout.py

Runs the real sandbox, prover and vacuity workers on small local git repos, with their code in the root and in src/.
"""
import os
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

from workers import prover, sandbox, vacuity

CODE = "def double(x):\n    return x * 2\n"


def publish(repo: Path) -> Path:
    """Commits everything in the repo and returns a git bundle of it: a one-file remote that needs no network or shell."""
    sandbox.git("add", ".", cwd=repo)
    sandbox.git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "code", cwd=repo)
    bundle = repo.with_suffix(".bundle")
    sandbox.git("bundle", "create", "--quiet", str(bundle), "HEAD", "--branches", cwd=repo)
    return bundle


@pytest.fixture
def make_target(monkeypatch):
    """Returns a function that commits code to a new repo and gives (target yaml, work dir). All targets share the work dir."""
    base = Path(sandbox.REPO) / ".np-work" / "tmp"  # every path must be inside the repo
    base.mkdir(parents=True, exist_ok=True)
    tmp = Path(os.path.realpath(tempfile.mkdtemp(prefix="src-layout-", dir=base)))
    monkeypatch.setattr(sandbox, "TARGETS", str(tmp))
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.chdir(Path.cwd())  # the prover changes it; this puts it back

    def make(folder: str, setting: str, name: str = "demo", code: str = CODE) -> tuple[Path, Path]:
        repo = tmp / "origins" / name
        package = repo / folder / "np_demo"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("", encoding="utf-8")
        (package / "maths.py").write_text(code, encoding="utf-8")
        sandbox.git("init", "--quiet", "--initial-branch=main", cwd=repo)
        bundle = publish(repo)
        target = tmp / f"{name}.yaml"
        target.write_text(f"repo: {bundle.as_posix()}\nstubs: []\n{setting}", encoding="utf-8")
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


def test_each_target_gets_its_own_code(make_target):
    first, work = make_target(".", "", "first", "NAME = 'first'\n")
    second, _ = make_target("src", "python_path: src\n", "second", "NAME = 'second'\n")

    def code(target, job_id):
        wt, _ = sandbox.prepare(target, work, job_id)
        return (wt / sandbox.python_path(target) / "np_demo" / "maths.py").read_text(encoding="utf-8")

    assert code(first, "a") == "NAME = 'first'\n"
    assert code(second, "b") == "NAME = 'second'\n"
    # A worktree left under the same job id by another target's clone is replaced, not reused.
    assert code(second, "a") == "NAME = 'second'\n"
    assert code(first, "a") == "NAME = 'first'\n"


def test_reused_clone_and_worktree_get_the_latest_code(make_target, capsys):
    target, work = make_target(".", "", code="VERSION = 1\n")
    origin = work.parent / "origins" / "demo"
    source = origin / "np_demo" / "maths.py"

    def code(job_id):
        wt, _ = sandbox.prepare(target, work, job_id)
        return (wt / "np_demo" / "maths.py").read_text(encoding="utf-8")

    assert code("old") == "VERSION = 1\n"

    source.write_text("VERSION = 2\n", encoding="utf-8")
    bundle = publish(origin)
    assert code("new") == "VERSION = 2\n"
    assert code("old") == "VERSION = 2\n"  # a worktree from before the update moves along

    sandbox.git("checkout", "--quiet", "-b", "trunk", cwd=origin)  # the remote gets another default branch
    source.write_text("VERSION = 3\n", encoding="utf-8")
    publish(origin)
    assert code("old") == "VERSION = 3\n"
    assert "warning" not in capsys.readouterr().err

    bundle.unlink()  # the remote cannot be reached: warn and go on with the code we have
    assert code("old") == "VERSION = 3\n"
    assert "could not update" in capsys.readouterr().err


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
