"""python -m workers.vacuity --job job.json --out result.json

Same job_id twice returns the saved result from <work_dir>/results/ instead of running again.
"""
import argparse
import json
from pathlib import Path

from workers.prover import safe_name
from workers.sandbox import TARGETS, inside, write_json
from workers.vacuity import run_job


def main() -> None:
    ap = argparse.ArgumentParser(prog="python -m workers.vacuity")
    ap.add_argument("--job", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    # Every path must stay inside this repo (the target yaml inside targets/).
    out = Path(inside(args.out))
    job = json.loads(Path(inside(args.job)).read_text(encoding="utf-8"))
    job["work_dir"] = inside(job["work_dir"])
    job["target"] = inside(job["target"], TARGETS)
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
