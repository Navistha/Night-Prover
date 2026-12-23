<#
.SYNOPSIS
  Runs Night Prover on one target overnight, then writes the HTML morning report.

.DESCRIPTION
  night.ps1 <target> [hours]

  <target> is a name in targets/ (quant-assistant) or a path to its yaml (targets/quant-assistant.yaml).
  [hours] is the time budget of the run (the pipeline's --hours, default 7).

  Checks that tirion, gh, node and .np-work/venv are there, asks for the SonarCloud token without showing it,
  and keeps it only in this process's environment: it is never written to disk. The pipeline is restarted after a
  crash, up to 20 times, 60 seconds apart; a restart resumes where the run stopped. Ctrl+C stops it for good.
  At the end it writes reports/<date>-<target>.md and .html.

  If PowerShell refuses to run scripts, start it with:
    powershell -ExecutionPolicy Bypass -File scripts\night.ps1 <target> [hours]
#>
param(
  [Parameter(Position = 0)][string]$Target,
  [Parameter(Position = 1)][string]$Hours
)

$ErrorActionPreference = 'Stop'
$MaxRestarts = 20
$PauseSeconds = 60

function Fail([string]$Message) {
  Write-Host "night: $Message" -ForegroundColor Red
  exit 1
}

if (-not $Target) { Fail 'usage: night.ps1 <target> [hours]   for example: night.ps1 quant-assistant 7' }

$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  # The target yaml, as a path relative to the repo root (the pipeline only accepts files inside targets/).
  $yaml = if ($Target -match '\.ya?ml$') { $Target -replace '\\', '/' } else { "targets/$Target.yaml" }
  if (-not (Test-Path -LiteralPath $yaml -PathType Leaf)) {
    $names = (Get-ChildItem targets -Filter *.yaml | ForEach-Object { $_.BaseName }) -join ', '
    Fail "no target file $yaml. Targets: $names"
  }
  $hoursArgs = @()
  if ($Hours) {
    $value = 0.0
    if (-not [double]::TryParse($Hours, [ref]$value) -or $value -le 0) { Fail "hours must be a number above 0, not $Hours" }
    $hoursArgs = @('--hours', $Hours)
  }

  # Everything the run needs, checked before the token is asked for.
  $tirion = Get-Command tirion -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $tirion) { Fail 'tirion was not found on PATH. Install Tirion, or add the folder that holds tirion.exe to PATH.' }
  if (-not (Get-Command gh -CommandType Application -ErrorAction SilentlyContinue)) {
    Fail 'gh (GitHub CLI) was not found on PATH. Install it from https://cli.github.com and run: gh auth login'
  }
  if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) { Fail 'node was not found on PATH. Install Node.js 22 or later.' }
  if (-not (Test-Path orchestrator/node_modules)) { Fail 'orchestrator/node_modules is missing. Run: npm --prefix orchestrator install' }
  $python = Join-Path $root '.np-work\venv\Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    Fail "the workers' Python is missing: $python. Create it with: py -3.11 -m venv .np-work\venv; .np-work\venv\Scripts\pip install -r workers\requirements.txt"
  }

  # The token lives only in this process's environment, for the pipeline it starts.
  $secure = Read-Host 'SonarCloud token (not shown)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $env:SONAR_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if (-not $env:SONAR_TOKEN) { Fail 'no token given' }

  $env:NP_PYTHON = $python
  $env:TIRION_BIN = $tirion.Source

  # npx.cmd, not npx: PowerShell's execution policy can block npx.ps1.
  $runs = 0
  while ($true) {
    $runs++
    Write-Host "night: run $runs on $yaml" -ForegroundColor Cyan
    & npx.cmd --prefix orchestrator tsx orchestrator/src/pipeline.ts $yaml @hoursArgs
    $code = $LASTEXITCODE
    if ($code -eq 0) { Write-Host 'night: the run finished' -ForegroundColor Green; break }
    if ($code -eq 130) { Write-Host 'night: stopped with Ctrl+C; run the same command again to resume' -ForegroundColor Yellow; break }
    if ($runs -gt $MaxRestarts) { Write-Host "night: gave up after $MaxRestarts restarts (last exit code $code)" -ForegroundColor Red; break }
    Write-Host "night: the run stopped with exit code $code; restarting in $PauseSeconds s ($runs of $MaxRestarts restarts)" -ForegroundColor Yellow
    Start-Sleep -Seconds $PauseSeconds
  }

  Write-Host 'night: writing the morning report' -ForegroundColor Cyan
  & npx.cmd --prefix orchestrator tsx integrations/report/report.ts $yaml --html
  if ($LASTEXITCODE -ne 0) { Fail 'the report could not be written' }
}
finally {
  Remove-Item Env:SONAR_TOKEN -ErrorAction SilentlyContinue
  Pop-Location
}
