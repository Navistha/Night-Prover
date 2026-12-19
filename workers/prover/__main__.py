"""python -m workers.prover --job job.json --out result.json

Same job_id twice returns the saved result from <work_dir>/results/ instead of running again.
"""
import argparse
import json
import os
from pathlib import Path

from workers.prover import run_job, safe_name


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, allow_nan=False), encoding="utf-8")
    os.replace(tmp, path)


def main() -> None:
    ap = argparse.ArgumentParser(prog="python -m workers.prover")
    ap.add_argument("--job", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    out = Path(args.out).resolve()
    job = json.loads(Path(args.job).read_text(encoding="utf-8"))
    # The worker changes into the worktree, so fix relative paths first.
    job["work_dir"] = str(Path(job["work_dir"]).resolve())
    job["target"] = str(Path(job["target"]).resolve())
    saved = Path(job["work_dir"]) / "results" / f"{safe_name(job['job_id'])}.json"

    if saved.exists():
        result = json.loads(saved.read_text(encoding="utf-8"))
    else:
        result = run_job(job)
        if result["status"] != "ERROR":
            write_json(saved, result)
    write_json(out, result)


if __name__ == "__main__":
    main()
