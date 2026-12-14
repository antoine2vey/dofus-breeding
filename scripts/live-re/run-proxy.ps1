# Start the injection proxy (WinDivert) elevated. Ctrl-C in that window stops it.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Start-Process powershell -Verb RunAs -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
  exit
}
Set-Location (Resolve-Path (Join-Path $PSScriptRoot '..\..'))
# A stale elevated proxy would keep its WinDivert handle and fight the new one.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like '*proxy.py*' -and $_.ProcessId -ne $PID } |
  ForEach-Object { Write-Host "stopping stale proxy $($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500
python scripts\live-re\proxy.py
