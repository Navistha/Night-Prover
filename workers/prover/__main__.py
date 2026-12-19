"""python -m workers.prover --job job.json --out result.json [--bins-first]

Same job_id twice returns the saved result from <work_dir>/results/ instead of running again.
Bin hits of every finished job are kept per property in <work_dir>/bins/, keyed by job_id so a
rerun never double-counts; --bins-first steers the search toward bins with no hits there yet.
"""
import argparse
import json
from pathlib import Path

from workers.prover import run_job, safe_name
from workers.sandbox import TARGETS, inside, write_json


def main() -> None:
    ap = argparse.ArgumentParser(prog="python -m workers.prover")
    ap.add_argument("--job", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--bins-first", action="store_true", help="bias generation toward bins no earlier job hit")
    args = ap.parse_args()

    # Every path must stay inside this repo (the target yaml inside targets/). The worker changes
    # into the worktree later, so relative paths are made absolute here.
    out = Path(inside(args.out))
    job = json.loads(Path(inside(args.job)).read_text(encoding="utf-8"))
    job["work_dir"] = inside(job["work_dir"])
    job["target"] = inside(job["target"], TARGETS)
    saved = Path(job["work_dir"]) / "results" / f"{safe_name(job['job_id'])}.json"
    ledger_path = Path(job["work_dir"]) / "bins" / f"{safe_name(job['property']['id'])}.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}

    if saved.exists():
        result = json.loads(saved.read_text(encoding="utf-8"))
    else:
        unhit = frozenset()
        if args.bins_first:
            earlier = [hits for job_id, hits in ledger.items() if job_id != job["job_id"]]
            unhit = frozenset(b["name"] for b in job["property"]["bins"] if not any(h.get(b["name"]) for h in earlier))
        result = run_job(job, unhit)
        if result["status"] != "ERROR":
            write_json(saved, result)
    if result["status"] != "ERROR":
        ledger[job["job_id"]] = result["bins_hit"]
        write_json(ledger_path, ledger)
    write_json(out, result)


if __name__ == "__main__":
    main()
