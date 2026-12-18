# Runs Tirion headless with a prompt file and logs prompt + reply to docs/tirion-log/ (evidence for the "Tirion is the main coding tool" rule).
# Usage: powershell -File scripts\tirion-run.ps1 -Task T3-spike -PromptFile path\to\prompt.txt [-Resume sess_xxx] [-Timeout 900]
param(
  [Parameter(Mandatory=$true)][string]$Task,
  [Parameter(Mandatory=$true)][string]$PromptFile,
  [string]$Resume = "",
  [int]$Timeout = 900,
  [switch]$Live   # show Tirion progress (stderr) on the console, for terminal clips
)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "docs\tirion-log"
New-Item -ItemType Directory -Force $logDir | Out-Null
$ts = Get-Date -Format "yyyyMMdd-HHmmss"
$logFile = Join-Path $logDir "$ts-$Task.md"
$prompt = Get-Content -Raw $PromptFile
$tirionArgs = @("--prompt", ("@" + (Resolve-Path $PromptFile).Path), "--prompt-permission-mode", "fail-on-ask", "--format", "result-json", "--timeout", "$Timeout", "--cd", $root)
if ($Resume) { $tirionArgs += @("--resume", $Resume) }
$started = Get-Date
if ($Live) { $json = & tirion @tirionArgs } else { $json = & tirion @tirionArgs 2>$null }
$code = $LASTEXITCODE
$res = $null
try { $res = $json | ConvertFrom-Json } catch {}
$sid = if ($res) { $res.session_id } else { "unknown" }
$final = if ($res) { $res.final_text } else { ($json | Out-String) }
$cost = if ($res -and $res.usage) { $res.usage.turn.estimated_usd_micros } else { "n/a" }
@"
# Tirion call: $Task
- time: $($started.ToString("o"))
- finished: $((Get-Date).ToString("o"))
- session_id: $sid
- resumed_from: $Resume
- exit_code: $code
- estimated_usd_micros: $cost

## Prompt
$prompt

## Reply
$final
"@ | Set-Content -Encoding utf8 $logFile
Write-Output "session_id=$sid exit=$code log=$logFile"
Write-Output $final
