# Records the whole screen with ffmpeg (gdigrab) in crash-safe segments. Each segment is a Matroska file that plays on its own,
# so a crash or power cut loses at most the last segment (default 60 s; the open segment is empty until it closes), never the whole night.
# Usage: powershell -File scripts\rec-screen.ps1 -OutDir media\clips\night-2026-12-21 [-Seconds 0] [-SegmentSec 60] [-Fps 5] [-Width 1600]
# -Seconds 0 means record until stopped (press q in this window, or Ctrl+C). Join later: scripts\rec-screen.ps1 -Join <OutDir>
param(
  [Parameter(Mandatory=$true)][string]$OutDir,
  [int]$Seconds = 0,
  [int]$SegmentSec = 60,
  [int]$Fps = 5,
  [int]$Width = 1600,
  [switch]$Join
)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $OutDir | Out-Null
if ($Join) {
  $list = Join-Path $OutDir "list.txt"
  Get-ChildItem $OutDir -Filter "seg-*.mkv" | Where-Object { $_.Length -gt 0 } | Sort-Object Name | ForEach-Object { "file '" + $_.FullName.Replace("\", "/") + "'" } | Set-Content -Encoding ascii $list
  & ffmpeg -y -v error -f concat -safe 0 -i $list -c copy (Join-Path $OutDir "full.mp4")
  Write-Output "joined to $(Join-Path $OutDir 'full.mp4')"
  return
}
$args2 = @("-y", "-hide_banner", "-loglevel", "warning", "-f", "gdigrab", "-framerate", "$Fps", "-draw_mouse", "1", "-i", "desktop")
if ($Seconds -gt 0) { $args2 += @("-t", "$Seconds") }
$args2 += @("-vf", "scale=${Width}:-2,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-g", "$($Fps*2)",
  "-f", "segment", "-segment_time", "$SegmentSec", "-reset_timestamps", "1", "-segment_format", "matroska",
  (Join-Path $OutDir "seg-%04d.mkv"))
& ffmpeg @args2
