# Start the local live stack as independent background processes: backend (:3000), web UI (:5174)
# and the bridge companion (moves, bars, renames, bar surveys every minute, refuel at 140000).
# They outlive the terminal that started them; the companion keeps retrying while the game is not
# injected and resumes on its own once it is. Logs go to $LogDir. Stop everything with -Stop.
#
#   powershell -File scripts\live-stack.ps1 -Database C:\path\live.db
#   powershell -File scripts\live-stack.ps1 -Stop
param(
  [string]$Database = $env:DATABASE_FILE,
  [string]$Token = 'local-token',
  [string]$LogDir = (Join-Path $env:TEMP 'dd-live'),
  [switch]$Stop
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$marks = @('src/main.ts', 'vite.js --port 5174', 'packages/live/dist/cli.js')

$running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $cl = $_.CommandLine; $cl -and ($marks | Where-Object { $cl -like "*$_*" }) }
if ($running) {
  $running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Output "stopped $(@($running).Count) process(es)"
}
if ($Stop) { return }
if (-not $Database) { throw 'pass -Database <sqlite file> (or set DATABASE_FILE)' }

New-Item -ItemType Directory -Force $LogDir | Out-Null
$node = (Get-Command node).Source
function Start-Logged($name, $dir, $nodeArgs, $envs) {
  foreach ($k in $envs.Keys) { Set-Item "env:$k" $envs[$k] }
  $p = Start-Process -FilePath $node -ArgumentList $nodeArgs -WorkingDirectory $dir -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $LogDir "$name.log") -RedirectStandardError (Join-Path $LogDir "$name.err.log")
  Write-Output "$name pid $($p.Id)"
}

Start-Logged 'backend' $root @('node_modules/tsx/dist/cli.mjs', 'src/main.ts') @{ DATABASE_FILE = $Database; PORT = '3000' }
Start-Logged 'web' (Join-Path $root 'web') @('../node_modules/vite/bin/vite.js', '--port', '5174', '--strictPort') @{ DEV_BEARER = $Token; BACKEND_URL = 'http://localhost:3000' }
Start-Sleep -Seconds 6
Start-Logged 'companion' $root @('packages/live/dist/cli.js', '--bridge', '--every', '5000', '--execute', '--survey', '600000', '--bar-survey', '60000', '--refuel') @{ DD_LIVE_TOKEN = $Token; DD_LIVE_BACKEND = 'http://localhost:3000' }
Write-Output "logs: $LogDir"
