#!/usr/bin/env bash
# Records a Tirion run as an asciinema clip (run inside WSL). Tirion itself runs on Windows through interop.
# Usage: bash scripts/rec-tirion.sh <task-name> <prompt-file relative to repo> <clip-name e.g. V2-s1>
# Clips go to media/clips/ (gitignored, kept locally). Never record secrets: prompts and repo files hold none.
set -eu
task="$1"; prompt="$2"; clip="$3"
repo="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$repo/media/clips"
winrepo="$(wslpath -w "$repo")"
export PATH="$HOME/.local/bin:$PATH"
asciinema rec --headless --overwrite --window-size 110x32 --idle-time-limit 3 \
  -c "powershell.exe -NoProfile -File \"$winrepo\\scripts\\tirion-run.ps1\" -Task $task -PromptFile \"$winrepo\\$prompt\" -Timeout 900 -Live" \
  "$repo/media/clips/$clip.cast"
echo "recorded media/clips/$clip.cast"
