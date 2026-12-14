# Start the injection proxy (WinDivert) elevated. Ctrl-C stops it. Output goes to %TEMP%\dd-proxy.log.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Start-Process powershell -Verb RunAs -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
  exit
}
Set-Location (Resolve-Path (Join-Path $PSScriptRoot '..\..'))
# A stale elevated proxy would keep its WinDivert handle and fight the new one.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like '*proxy.py*' } |
  ForEach-Object { Write-Host "stopping stale proxy $($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 600
$log = Join-Path $env:TEMP 'dd-proxy.log'
Add-Content $log "`n==== $(Get-Date -Format o) start ===="
python -u scripts\live-re\proxy.py *>> $log
