# One command for the official night: checks, preflight, recorder, live page, then the supervised run in this window.
# Not Sundown source; it only wraps the documented start block (docs/runbook-night.md).
# Usage (from the Sundown folder):  .\scripts\start-night.ps1 [-Until HH:MM] [-Hours 6.5] [-Target grafana-go] [-RunId night-YYYY-MM-DD] [-DryRun]
#   -Until   end time, local HH:MM (default: now + -Hours). Under 6 hours of run time is refused unless -AllowShort.
#   -NightFile  a night file other than sundown.night.yml (for a rehearsal); passed to preflight and the run.
#   -NoPublish  passes --no-publish to the supervisor: no Pages publish, Slack post or log archive (for a rehearsal).
#   -DryRun  does the git, env and time checks, then prints what it would start. Starts nothing, runs no preflight.
param(
  [string]$Until,
  [double]$Hours = 6.5,
  [string]$Target = "grafana-go",
  [string]$RunId,
  [switch]$AllowShort,
  [string]$NightFile,
  [switch]$NoPublish,
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"

function Stop-Night([string]$Message) {
  Write-Host "NOT STARTED: $Message" -ForegroundColor Red
  exit 1
}
function Invoke-Git {
  # git writes progress to stderr; keep that from turning into a PowerShell error.
  $prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  $out = & git @args 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  [pscustomobject]@{ Code = $code; Out = (($out -join "`n").Trim()) }
}

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $root
$started = Get-Date
if (-not $RunId) { $RunId = "night-" + $started.ToString("yyyy-MM-dd") }
if ($RunId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Stop-Night "invalid run id '$RunId'" }

# 1. Clean tree, up to date with origin/main.
$st = Invoke-Git status --porcelain
if ($st.Code -ne 0) { Stop-Night "git status failed: $($st.Out)" }
if ($st.Out) { Stop-Night "the working tree is not clean. Commit or stash first:`n$($st.Out)" }
$fetch = Invoke-Git fetch origin main
if ($fetch.Code -ne 0) { Stop-Night "git fetch origin main failed: $($fetch.Out)" }
$behind = Invoke-Git rev-list --count HEAD..origin/main
if ($behind.Code -ne 0) { Stop-Night "could not compare with origin/main: $($behind.Out)" }
if ([int]$behind.Out -gt 0) { Stop-Night "this checkout is $($behind.Out) commit(s) behind origin/main. Run: git pull" }
$branch = (Invoke-Git rev-parse --abbrev-ref HEAD).Out
$ahead = (Invoke-Git rev-list --count origin/main..HEAD).Out
if ($ahead -and [int]$ahead -gt 0) { Write-Host "note: $ahead local commit(s) are not on origin/main yet (branch $branch)." -ForegroundColor Yellow }
$head = (Invoke-Git rev-parse --short HEAD).Out
Write-Host "tree clean, up to date with origin/main ($branch @ $head)"

# 2. Environment.
$env:TIRION_HOME = "C:\Coding Shuttle\.tirion-home-2"
$env:SUNDOWN_WORKSPACE_ROOT = $root
# Tirion's Windows process container can fail to start every command (HRESULT 0x80070003). This is Tirion's own
# switch back to the restricted token: writes stay confined to the checkout, but reads and network are not.
$env:TIRION_WINDOWS_SANDBOX_MXC = "off"
foreach ($name in "SONAR_TOKEN", "SLACK_WEBHOOK_URL") {
  if (-not [Environment]::GetEnvironmentVariable($name, "Process")) {
    $v = [Environment]::GetEnvironmentVariable($name, "User")
    if ($v) { [Environment]::SetEnvironmentVariable($name, $v, "Process"); Write-Host "$name loaded from the User environment" }
  }
}
if (-not $env:SONAR_TOKEN) { Write-Host "warning: SONAR_TOKEN is not set (preflight will say if it is needed)." -ForegroundColor Yellow }
if (-not $env:SLACK_WEBHOOK_URL) { Write-Host "warning: SLACK_WEBHOOK_URL is not set; the morning publish will skip Slack." -ForegroundColor Yellow }

# 3. End time: now + Hours, or -Until.
if ($Until) {
  if ($Until -notmatch '^([01]\d|2[0-3]):[0-5]\d$') { Stop-Night "-Until must be HH:MM (24h, local), got '$Until'" }
  $untilAt = [datetime]::ParseExact($started.ToString("yyyy-MM-dd") + " " + $Until, "yyyy-MM-dd HH:mm", $null)
  if ($untilAt -le $started) { $untilAt = $untilAt.AddDays(1) }
} else {
  $untilAt = $started.AddHours($Hours)
  $Until = $untilAt.ToString("HH:mm")
}
$runHours = ($untilAt - $started).TotalHours
if ($runHours -lt 6 -and -not $AllowShort) { Stop-Night ("end time {0} is only {1:N1} h away; the rules need at least 6 h. Use -AllowShort for a trial." -f $Until, $runHours) }
$clipDir = "media\clips\$RunId"
if ($NightFile -and -not (Test-Path -LiteralPath $NightFile)) { Stop-Night "night file not found: $NightFile" }
$ownArgs = @(); if ($NoPublish) { $ownArgs = @("--no-publish", "--no-archive") }
$nightFileArgs = @(); if ($NightFile) { $nightFileArgs = @("--night-file", $NightFile) }
$nightArgs = @("scripts\night.mjs", "--target", $Target, "--run-id", $RunId) + $ownArgs + @("--", "--night") + $nightFileArgs + @("--until", $Until)

if ($DryRun) {
  Write-Host ""
  Write-Host "DRY RUN: nothing started." -ForegroundColor Cyan
  Write-Host "start time : $($started.ToString('yyyy-MM-dd HH:mm'))"
  Write-Host "end time   : $Until ($([math]::Round($runHours,1)) h)"
  Write-Host "run id     : $RunId"
  Write-Host "TIRION_HOME: $env:TIRION_HOME"
  Write-Host "Tirion MXC : $env:TIRION_WINDOWS_SANDBOX_MXC"
  Write-Host "workspace  : $env:SUNDOWN_WORKSPACE_ROOT"
  Write-Host "would run  : node src\cli\preflight.ts --night $($nightFileArgs -join ' ')"
  Write-Host "would open : recorder (-OutDir $clipDir), watch.ts, http://127.0.0.1:4400/"
  Write-Host "would run  : node $($nightArgs -join ' ')"
  exit 0
}

# 4. Preflight: every check must pass.
Write-Host "running preflight..."
& node src\cli\preflight.ts --night @nightFileArgs
if ($LASTEXITCODE -ne 0) { Stop-Night "preflight failed (exit $LASTEXITCODE). Fix every FAIL line above and run this again." }

# 5. Recorder, live page, browser. Each in its own window.
Start-Process powershell -ArgumentList "-NoExit", "-File", "scripts\rec-screen.ps1", "-OutDir", $clipDir -WorkingDirectory $root
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node src\cli\watch.ts" -WorkingDirectory $root
Start-Sleep -Seconds 2
Start-Process "http://127.0.0.1:4400/"

# 6. The night, in this window.
Write-Host ""
Write-Host "NIGHT START $($started.ToString('yyyy-MM-dd HH:mm:ss')) | run id $RunId | ends $Until ($([math]::Round($runHours,1)) h)" -ForegroundColor Green
Write-Host "Check that the recorder window is saving files in $clipDir. Leave this window open all night."
& node @nightArgs
$code = $LASTEXITCODE
Write-Host "night.mjs exited with $code at $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))"
exit $code
