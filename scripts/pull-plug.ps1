# The real unplug for the video and the log: hard-kills ONLY the `run.ts start` (or `resume`) process tree of this checkout. The supervisor (night.mjs) and Docker stay up,
# so the supervisor restarts the run with `resume`. Not Sundown source. Run it from a NEW PowerShell window while a Surgeon or Court step is running.
# Usage:  .\scripts\pull-plug.ps1 [-WaitSec 60] [-RunId night-YYYY-MM-DD] [-DryRun]
#   -DryRun  lists the processes it would kill and the supervisor log it would read; kills nothing (safe to test any time).
param(
  [int]$WaitSec = 60,
  [string]$RunId,
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$taskkill = Join-Path ($(if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" })) "System32\taskkill.exe"

function Get-RunProcess {
  # Only node.exe running this checkout's src/cli/run.ts. The supervisor starts it with an absolute path under $root, so another
  # checkout's run is left alone. A path with spaces is quoted on the command line (run.ts" start), so the closing quote is allowed,
  # and a restarted worker runs `resume`, not `start`.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'src[\\/]cli[\\/]run\.ts"?\s+(start|resume)(\s|$)' -and $_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
}
function Get-SupervisorLog {
  $runs = Join-Path $root "runs"
  if (-not (Test-Path $runs)) { return $null }
  $pattern = if ($RunId) { "$RunId.supervisor.log" } else { "*.supervisor.log" }
  Get-ChildItem $runs -Recurse -Filter $pattern -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

$targets = @(Get-RunProcess)
if ($targets.Count -eq 0) {
  Write-Host "No 'run.ts start|resume' process found. Is the night running?" -ForegroundColor Red
  exit 1
}
$sup = Get-SupervisorLog
Write-Host ("found {0} run.ts start process(es):" -f $targets.Count)
$targets | ForEach-Object { Write-Host ("  pid {0}  {1}" -f $_.ProcessId, $_.CommandLine) }
if ($sup) { Write-Host "supervisor log: $($sup.FullName)" } else { Write-Host "supervisor log: not found yet" -ForegroundColor Yellow }

if ($DryRun) {
  Write-Host "DRY RUN: nothing killed. A real run would taskkill /T /F the pid(s) above, wait $WaitSec s, then show the log tail." -ForegroundColor Cyan
  exit 0
}

$before = @($targets | ForEach-Object { $_.ProcessId })
$killedAt = Get-Date
foreach ($p in $targets) {
  Write-Host ("killing process tree of pid {0} at {1}" -f $p.ProcessId, (Get-Date).ToString("HH:mm:ss")) -ForegroundColor Yellow
  & $taskkill /PID $p.ProcessId /T /F
}
Write-Host "killed pid(s): $($before -join ', ') at $($killedAt.ToString('yyyy-MM-dd HH:mm:ss')). Waiting $WaitSec s for the supervisor to restart the run..."
Start-Sleep -Seconds $WaitSec

$after = @(Get-RunProcess | Where-Object { $before -notcontains $_.ProcessId })
$sup = Get-SupervisorLog
if ($sup) {
  Write-Host "--- tail of $($sup.FullName)"
  Get-Content $sup.FullName -Tail 8
}
if ($after.Count -gt 0) {
  Write-Host ("RESTARTED: new run.ts start process pid {0}" -f (($after | ForEach-Object { $_.ProcessId }) -join ", ")) -ForegroundColor Green
  exit 0
}
Write-Host "NOT restarted yet: no new run.ts start process. Check the supervisor log above and wait a little longer before assuming it is stuck." -ForegroundColor Red
exit 2
