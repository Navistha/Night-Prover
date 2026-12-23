# night-prover

Automated property proving and verification pipeline for target codebases.

## Running it

One command runs a target overnight and writes the morning report:

```powershell
# Windows
.\scripts\night.ps1 quant-assistant 7
# if PowerShell refuses to run scripts:
powershell -ExecutionPolicy Bypass -File scripts\night.ps1 quant-assistant 7
```

```bash
# macOS / Linux
scripts/night.sh quant-assistant 7
```

`night <target> [hours]` takes a name in `targets/` (or a path to its yaml) and an optional time budget in hours (default 7). It:

1. checks that `tirion`, `gh`, `node`, `orchestrator/node_modules` and the workers' Python in `.np-work/venv` exist, and says how to fix whatever is missing;
2. asks for your SonarCloud token without showing it, and keeps it only in its own environment, never on disk;
3. sets `NP_PYTHON` to `.np-work/venv`'s Python and `TIRION_BIN` to the `tirion` found on `PATH`;
4. runs the pipeline, and after a crash restarts it up to 20 times, 60 seconds apart. Each restart resumes where the run stopped. Ctrl+C stops it for good, and running the same command again resumes;
5. writes `reports/<date>-<target>.md` and `reports/<date>-<target>.html`.

To run the steps by hand instead:

```bash
npx --prefix orchestrator tsx orchestrator/src/pipeline.ts targets/<name>.yaml [--hours 7]
npx --prefix orchestrator tsx integrations/report/report.ts targets/<name>.yaml --html
```
