# 🌙 Night Prover

**Fall asleep with green tests. Wake up with proof.**

Night Prover is a team of AI agents that works the night shift on a Python repo. While you sleep, it writes rules your code must always obey, attacks them with millions of generated inputs, **checks that each rule can actually catch bugs**, ships the survivors as pytest PRs that merge only through the SonarCloud quality gate, files real bugs as GitHub issues, and leaves you a plain-English morning report.

Built for the WeMakeDevs **Night Shift** hackathon (Dec 2026) by Mohammad Zeeshan, Mridul Bajpai, Nehal Ajmal and Navistha Pandey.

📺 **Demo video (3 min):** _add link_  ·  📄 **Morning reports:** [`reports/`](reports/)

- **quant-assistant:** [2026-12-22](reports/2026-12-22-quant-assistant.md) · [2026-12-21](reports/2026-12-21-quant-assistant.md) · [2026-12-20](reports/2026-12-20-quant-assistant.md)
- **python-humanize:** no report committed yet

---

## Why

A green test suite doesn't mean much on its own. Coverage counts the lines that ran, not the bugs that would be caught, and AI now writes tests faster than anyone can review them. A test like `assert isinstance(chunk_text("hello world", 5), list)` passes, and it would still pass if `chunk_text` silently dropped half the text.

Night Prover only ships a test after it has shown the test can fail on broken code.

## How it works

Seven agents run in sequence, overnight and unattended:

| # | Agent | What it does |
|---|---|---|
| 1 | **Scout** | Ranks functions by risk from SonarCloud measures and issues plus git churn, and picks the ones worth checking. |
| 2 | **Spec Writer** | Reads the code and docstrings and writes *properties*: rules the code must always obey, each with a Hypothesis strategy and a check. |
| 3 | **Prover** | Attacks every rule with thousands of generated inputs (Hypothesis) and symbolic checks (CrossHair). Rules that hold get deeper rounds aimed at input kinds not yet tried. |
| 4 | **Triage** | When a rule breaks, decides: real bug, bad rule (rewritten), or unsure, and explains why in plain English. |
| 5 | **Vacuity** | Plants bugs in the function with mutmut and reruns the rule. A rule that catches none of them can never fail, so it's thrown away. |
| 6 | **Shipper** | Turns each surviving rule into a pytest test, opens a PR on the target repo and merges it **only if the SonarCloud quality gate passes**. Real bugs become GitHub issues. |
| 7 | **Reporter** | Writes the morning report (Markdown and HTML): what's proven, what broke, what couldn't be verified, and why. |

Every property moves through a fixed set of states (`PROPOSED → ATTACKING → HELD / BROKEN / INCONCLUSIVE → VACUITY_CHECKED → SHIPPED / REJECTED`), defined in [`contracts/states.md`](contracts/states.md). State is saved after every step, so a crash or a pulled plug resumes where it stopped.

## Results

### quant-assistant: our own RAG + trading app ([fork](https://github.com/Navistha/quant-assistant))

| | |
|---|---|
| Rules written | 90 for 17 functions |
| Tests merged through the Sonar gate | **80** |
| Inputs tried | ~11 million |
| Bugs confirmed by hand | **3** (issues #3, #4, #5); 1 more dismissed after review (#6) |
| Known benchmark bugs found | **2 of 3**, without being shown them |
| Rules thrown away as vacuous | 2 |

- **Found:** `chunk_text` loops forever on `size=0`, `chunk_text` drops text between chunks, and `apply_stop_loss` re-enters a stopped-out position on the next bar.
- **Missed:** a lookahead bug in the paper trader. Its `no-lookahead` rule caught 114 of 117 planted bugs, but its check fed a test signal that never reads prices, so a signal peeking at tomorrow's price couldn't show up. A rule is only as good as its check; the report says so.

### python-humanize: a real open-source library ([fork](https://github.com/Navistha/humanize))

| | |
|---|---|
| Rules written | 60 for 11 functions |
| Tests merged through the Sonar gate | **46** |
| Inputs tried | ~22.8 million |
| Bugs confirmed by hand | **13** issues, **8 distinct root causes**; 1 dismissed (#9) |

Examples, each reproduced by a person before being labelled `confirmed`:

```python
>>> ordinal(-1)
'-1th'                                    # should be '-1st'
>>> intword(10**100 - 1)
'9999999999999999827367757839...0 decillion'   # should round to '1.0 googol'
>>> metric(9.996e30, precision=3)
'10.00 Q'                                 # 4 digits, asked for 3
>>> intcomma(str(10**400))
'+Inf'                                    # intcomma(10**400) formats correctly
```

We file issues only on our fork. Nothing has been reported upstream without a team review.

## Hackathon requirements

| Requirement | Where |
|---|---|
| **Built with Tirion** | Tirion, Sonar's coding agent, wrote and reviewed the code through PRs. It also runs every AI call the agents make (Spec Writer, Triage, Shipper) headless, on a Claude plan. |
| **Agents on Omega** | The orchestrator keeps each run's state in Omega memory (`@future-agi/omega-memory`, [`orchestrator/src/state/`](orchestrator/src/state/)). That's what makes resume work. |
| **SonarCloud gate passing on main** | `main` is protected and needs the SonarCloud check. Every test PR on the target forks also merges only through its gate. |
| **6+ hours unattended, timestamped log** | Night 1 on quant-assistant ran **22:45 → 05:41 (6h 56m)**: [`runs/2026-12-20-quant-assistant/run.log`](runs/2026-12-20-quant-assistant/run.log) and [`runs/2026-12-21-quant-assistant/run.log`](runs/2026-12-21-quant-assistant/run.log). |
| **Pull-the-plug resume** | The same night crashed at 01:07:25 (a Windows file lock on `state.json`) and resumed at 01:08:27 from the saved state, with nothing redone or lost. Both lines are in the logs above. |
| **AI cost** | $0 billed. All AI calls ran on a Claude plan through Tirion; no API keys, usage credits off. |

## Running it

**Needs:** Node 22+, Python 3.11, the Tirion CLI signed in, `gh` logged in with push access to the target repo, and a SonarCloud token for the target's project.

One-time setup:

```bash
npm install --prefix orchestrator
py -3.11 -m venv .np-work/venv            # python3.11 on macOS/Linux
.np-work/venv/Scripts/pip install -r workers/requirements.txt   # .np-work/venv/bin/pip on macOS/Linux
```

Then one command runs a night: `night <target> [hours]`.

```powershell
.\scripts\night.ps1 quant-assistant 7     # Windows; if scripts are blocked: powershell -ExecutionPolicy Bypass -File scripts\night.ps1 quant-assistant 7
```

```bash
scripts/night.sh quant-assistant 7       # macOS / Linux
```

The launcher checks that `tirion`, `gh`, `node`, `orchestrator/node_modules` and `.np-work/venv` are there, asks for the SonarCloud token without showing it (it is never written to disk), sets `NP_PYTHON` and `TIRION_BIN`, runs the pipeline and restarts it after a crash (up to 20 times, 60 s apart; each restart resumes), then writes the morning report as Markdown and HTML.

### Without the launcher

```bash
npm install --prefix orchestrator
py -3.11 -m venv .np-work/venv            # python3.11 on macOS/Linux
.np-work/venv/Scripts/pip install -r workers/requirements.txt

# one night on a target (see targets/*.yaml)
export SONAR_TOKEN=...                    # PowerShell: Read-Host -AsSecureString, never paste it
npx --prefix orchestrator tsx orchestrator/src/pipeline.ts targets/quant-assistant.yaml --hours 7 --reserve-min 150

# the morning report (Markdown + HTML)
npx --prefix orchestrator tsx integrations/report/report.ts targets/quant-assistant.yaml --html
```

Run the pipeline command again after a crash; it resumes. `--retry-vacuity` re-checks rules that were rejected only because the vacuity check couldn't run.

A target is one YAML file: the repo URL, the SonarCloud project, which files or functions to include, and optionally `known_bugs` for a benchmark ([example](targets/quant-assistant.yaml)).

## Repo layout

```
orchestrator/   the pipeline (TypeScript): stages, Omega state, Tirion calls, time budget
agents/         Spec Writer and Triage prompts and examples
workers/        Python workers: prover (Hypothesis, CrossHair), vacuity (mutmut), sandbox
integrations/   sonar/ (Scout), github/ (Shipper), report/ (morning report)
scripts/        night launcher (night.ps1, night.sh)
contracts/      property schema and state machine
targets/        one YAML per target repo
runs/           timestamped run logs (evidence)
reports/        morning reports
```

## Limitations

- **A rule is only as good as its check.** Vacuity proves a rule reacts to changes in the function under test, not that the check covers every way the code can go wrong (see the missed lookahead bug).
- **Triage over-calls bugs.** It flagged 14 on humanize and 4 on quant-assistant; we confirmed 13 and 3 by hand. That's why every issue gets a human review before it counts.
- Functions that need a heavy optional dependency (e.g. matplotlib) are stubbed and can't be verified; the report lists them with the fix.
- The vacuity check expects code at the repo root or in `src/`.
- humanize needed a committed `_version.py` on our fork to import from source.

## Team

| Role | |
|---|---|
| Orchestrator | Mohammad Zeeshan ([@CoDx-ZeesH](https://github.com/CoDx-ZeesH)) |
| Workers | Mridul Bajpai ([@mridul-afk](https://github.com/mridul-afk)) |
| Agents | Nehal Ajmal ([@NehalAjmal](https://github.com/NehalAjmal)) |
| Integrations, targets, CI, report | Navistha Pandey ([@Navistha](https://github.com/Navistha)) |
