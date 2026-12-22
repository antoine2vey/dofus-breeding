# For development only: the desktop app (packages/desktop) runs all of this by itself.
#
# Start the local live stack as independent background processes: backend (:3000), web UI (:5174)
# and the bridge companion (moves, bars, renames, every paddock read each minute — every 30 s during
# a raising wave — and refuel at 140000).
# They outlive the terminal that started them; the companion injects the bridge itself whenever the
# game runs without it (game up 90 s+), expires whatever was queued before it lost the game, and
# resumes on its own. Logs go to $LogDir. Stop everything with -Stop.
#
#   powershell -File scripts\live-stack.ps1              (the app's own database; quit the app first)
#   powershell -File scripts\live-stack.ps1 -Database C:\path\copy.db
#   powershell -File scripts\live-stack.ps1 -Stop
param(
  [string]$Database = $(if ($env:DATABASE_FILE) { $env:DATABASE_FILE } else { Join-Path $env:LOCALAPPDATA 'dofus-breeding\live.db' }),
  [string]$Token = 'local-token',
  [string]$LogDir = (Join-Path $env:TEMP 'dd-live'),
  # The bridge host tool; the companion injects the bridge with it whenever the game runs without
  # it. Default: this checkout's build, else the newest build in a sibling workspace.
  [string]$BridgeHost = $env:DD_BRIDGE_HOST,
  # Refuel a bar read at or below RefuelAt, up to RefuelTo (defaults: the companion's 140000/180000).
  [int]$RefuelAt = 0,
  [int]$RefuelTo = 0,
  [switch]$Stop
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$marks = @('src/main.ts', 'vite.js --port 5174', 'packages/live/dist/cli.js')

$running = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe'" |
  Where-Object { $cl = $_.CommandLine; $cl -and ($marks | Where-Object { $cl -like "*$_*" }) }
if ($running) {
  $running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Output "stopped $(@($running).Count) process(es)"
}
if ($Stop) { return }
if (Get-Process -Name 'elevage-dofus' -ErrorAction SilentlyContinue) {
  throw 'the desktop app is running: quit it from its tray icon first (two companions would act in the same game)'
}
# Windows cleans the temp folder by itself: the live database was kept there until 2026-12-22.
$full = [IO.Path]::GetFullPath($Database)
foreach ($temp in @($env:TEMP, [IO.Path]::GetTempPath(), (Join-Path $env:LOCALAPPDATA 'Temp'))) {
  if ($full.StartsWith([IO.Path]::GetFullPath($temp).TrimEnd('\') + '\', 'OrdinalIgnoreCase')) {
    throw "$full is in a temp folder: move the database somewhere permanent"
  }
}
$backups = Join-Path (Split-Path -Parent $full) 'backups'

New-Item -ItemType Directory -Force $LogDir | Out-Null
# The companion runs from packages/live/dist: build it (and its project references) every start,
# so a restart never runs code older than the checkout.
Push-Location $root
try {
  & (Get-Command npx).Source tsc -b packages/live
  if ($LASTEXITCODE -ne 0) { throw 'companion build failed (tsc -b packages/live)' }
} finally { Pop-Location }
if (-not $BridgeHost) {
  $local = Join-Path $root 'packages\bridge\target\release\dofus-host.exe'
  $BridgeHost = if (Test-Path $local) { $local } else {
    Get-ChildItem (Split-Path -Parent $root) -Filter dofus-host.exe -Recurse -Depth 6 -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -like '*\packages\bridge\target\release\*' } |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
}
if ($BridgeHost) { Write-Output "bridge host: $BridgeHost" } else { Write-Output 'no bridge host found: the companion will wait for a manual inject' }
$node = (Get-Command node).Source
# Win32_Process.Create starts each process outside the caller's job object, so closing the
# terminal (or the agent session) that ran this script does not take the stack down with it.
function Start-Logged($name, $dir, $nodeArgs, $envs) {
  $sets = ($envs.Keys | ForEach-Object { "set `"$_=$($envs[$_])`"&&" }) -join ' '
  $argv = ($nodeArgs | ForEach-Object { "`"$_`"" }) -join ' '
  $out = Join-Path $LogDir "$name.log"; $err = Join-Path $LogDir "$name.err.log"
  $cmd = "cmd.exe /d /c $sets `"$node`" $argv > `"$out`" 2> `"$err`""
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmd; CurrentDirectory = $dir; ProcessStartupInformation = $startup }
  if ($r.ReturnValue -ne 0) { throw "$name failed to start ($($r.ReturnValue))" }
  Write-Output "$name pid $($r.ProcessId) (cmd wrapper)"
}

Start-Logged 'backend' $root @('node_modules/tsx/dist/cli.mjs', 'src/main.ts') @{ DATABASE_FILE = $full; BACKUP_DIR = $backups; PORT = '3000'; DD_LIVE_LOG_DIR = $LogDir }
Start-Logged 'web' (Join-Path $root 'web') @('../node_modules/vite/bin/vite.js', '--port', '5174', '--strictPort') @{ DEV_BEARER = $Token; BACKEND_URL = 'http://127.0.0.1:3000' }
Start-Sleep -Seconds 6
$companionArgs = @('packages/live/dist/cli.js', '--bridge', '--every', '5000', '--execute', '--survey', '60000', '--bar-survey', '60000', '--refuel')
if ($BridgeHost) { $companionArgs += @('--inject', $BridgeHost) }
if ($RefuelAt) { $companionArgs += @('--refuel-at', "$RefuelAt") }
if ($RefuelTo) { $companionArgs += @('--refuel-to', "$RefuelTo") }
Start-Logged 'companion' $root $companionArgs @{ DD_LIVE_TOKEN = $Token; DD_LIVE_BACKEND = 'http://127.0.0.1:3000' }
Write-Output "logs: $LogDir"
