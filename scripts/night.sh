#!/usr/bin/env bash
# Runs Night Prover on one target overnight, then writes the HTML morning report.
#
#   scripts/night.sh <target> [hours]
#
# <target> is a name in targets/ (quant-assistant) or a path to its yaml (targets/quant-assistant.yaml).
# [hours] is the time budget of the run (the pipeline's --hours, default 7).
#
# Checks that tirion, gh, node and .np-work/venv are there, asks for the SonarCloud token without showing it, and
# keeps it only in this process's environment: it is never written to disk. The pipeline is restarted after a crash,
# up to 20 times, 60 seconds apart; a restart resumes where the run stopped. Ctrl+C stops it for good.
# At the end it writes reports/<date>-<target>.md and .html.
set -u

MAX_RESTARTS=20
PAUSE_SECONDS=60

fail() {
  printf 'night: %s\n' "$1" >&2
  exit 1
}

[[ $# -ge 1 && -n "$1" ]] || fail "usage: night.sh <target> [hours]   for example: night.sh quant-assistant 7"
target=$1
hours=${2:-}

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root" || fail "cannot enter $root"
trap 'unset SONAR_TOKEN' EXIT

# The target yaml, as a path relative to the repo root (the pipeline only accepts files inside targets/).
case $target in
  *.yaml|*.yml) yaml=$target ;;
  *) yaml="targets/$target.yaml" ;;
esac
if [[ ! -f "$yaml" ]]; then
  names=$(for f in targets/*.yaml; do basename "$f" .yaml; done | paste -sd ',' - | sed 's/,/, /g')
  fail "no target file $yaml. Targets: $names"
fi
hours_args=()
if [[ -n "$hours" ]]; then
  case $hours in
    ''|*[!0-9.]*|*.*.*|.) fail "hours must be a number above 0, not $hours" ;;
  esac
  awk -v h="$hours" 'BEGIN { exit !(h > 0) }' || fail "hours must be a number above 0, not $hours"
  hours_args=(--hours "$hours")
fi

# Everything the run needs, checked before the token is asked for.
tirion=$(command -v tirion) || fail "tirion was not found on PATH. Install Tirion, or add the folder that holds it to PATH."
command -v gh >/dev/null || fail "gh (GitHub CLI) was not found on PATH. Install it from https://cli.github.com and run: gh auth login"
command -v node >/dev/null || fail "node was not found on PATH. Install Node.js 22 or later."
[[ -d orchestrator/node_modules ]] || fail "orchestrator/node_modules is missing. Run: npm --prefix orchestrator install"
python="$root/.np-work/venv/bin/python"
[[ -x "$python" ]] || fail "the workers' Python is missing: $python. Create it with: python3.11 -m venv .np-work/venv && .np-work/venv/bin/pip install -r workers/requirements.txt"
case $tirion in /*) ;; *) tirion="$(cd "$(dirname "$tirion")" && pwd)/$(basename "$tirion")" ;; esac

# The token lives only in this process's environment, for the pipeline it starts.
printf 'SonarCloud token (not shown): '
IFS= read -rs token || true
printf '\n'
token=$(printf '%s' "$token" | tr -d '[:space:]')
[[ -n "$token" ]] || fail "no token given"
export SONAR_TOKEN=$token
unset token

export NP_PYTHON=$python
export TIRION_BIN=$tirion

runs=0
while true; do
  runs=$((runs + 1))
  printf 'night: run %d on %s\n' "$runs" "$yaml"
  npx --prefix orchestrator tsx orchestrator/src/pipeline.ts "$yaml" ${hours_args[@]+"${hours_args[@]}"}
  code=$?
  if [[ "$code" -eq 0 ]]; then echo "night: the run finished"; break; fi
  if [[ "$code" -eq 130 ]]; then echo "night: stopped with Ctrl+C; run the same command again to resume"; break; fi
  if [[ "$runs" -gt "$MAX_RESTARTS" ]]; then echo "night: gave up after $MAX_RESTARTS restarts (last exit code $code)" >&2; break; fi
  echo "night: the run stopped with exit code $code; restarting in ${PAUSE_SECONDS}s ($runs of $MAX_RESTARTS restarts)"
  sleep "$PAUSE_SECONDS"
done

echo "night: writing the morning report"
npx --prefix orchestrator tsx integrations/report/report.ts "$yaml" --html || fail "the report could not be written"
