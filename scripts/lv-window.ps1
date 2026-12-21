$env:TIRION_HOME = "C:\Coding Shuttle\.tirion-home-2"
Set-Location "C:\Coding Shuttle\Sundown"
powershell -NoProfile -File scripts\tirion-run.ps1 -Task live-view-2-page -PromptFile prompts\lv2.txt -Timeout 1500 -Live
