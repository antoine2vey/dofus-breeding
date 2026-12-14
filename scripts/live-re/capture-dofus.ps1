# Passive capture of the Dofus game socket (TCP 5555) with Windows' built-in pktmon.
# Read-only: nothing is injected into the game. Relaunches itself elevated (UAC prompt) if needed.
#
#   powershell -ExecutionPolicy Bypass -File scripts\live-re\capture-dofus.ps1 -Name 0.1a-sterile
#
# `-Name` keeps each recording: the pcapng lands in %USERPROFILE%\dofus-capture\<Name>.pcapng and in
# test\fixtures\raw\<Name>.pcapng (raw captures are not committed - they contain chat).
param([string]$Name = '')
$psName = $Name

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  if ($psName) {
    Start-Process powershell -Verb RunAs -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Name', "`"$psName`""
  } else {
    Start-Process powershell -Verb RunAs -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
  }
  exit
}
$out = Join-Path $env:USERPROFILE 'dofus-capture'
$etl = Join-Path $out 'dofus.etl'
$pcap = if ($psName) { Join-Path $out "$psName.pcapng" } else { Join-Path $out 'dofus.pcapng' }
New-Item -ItemType Directory -Force $out | Out-Null

function Invoke-Step($label, [scriptblock]$cmd) {
  Write-Host "> $label" -ForegroundColor Cyan
  & $cmd
  if ($LASTEXITCODE -ne 0) {
    Write-Host "FAILED ($label), exit $LASTEXITCODE" -ForegroundColor Red
    pktmon stop 2>$null | Out-Null
    Read-Host 'Press Enter to close'
    exit 1
  }
}
function Try-Step($label, [scriptblock]$cmd) {
  Write-Host "> $label" -ForegroundColor DarkGray
  try { & $cmd } catch { }
}

# Cleanup steps are best-effort: `pktmon stop` / `filter remove` exit non-zero when there is nothing
# to stop or remove, which must not abort the capture.
Try-Step 'stop any previous capture' { pktmon stop }
Try-Step 'clear filters' { pktmon filter remove }
Invoke-Step 'add filter TCP 5555' { pktmon filter add DofusGame -t TCP -p 5555 }
Invoke-Step 'start capture' { pktmon start --capture --pkt-size 0 --file-name $etl }

Write-Host ''
if ($psName) { Write-Host "Capture: $psName" -ForegroundColor Yellow }
Write-Host 'Do ONE action in game, then come back to this window.' -ForegroundColor Green
Read-Host 'Press Enter to stop and convert'

Invoke-Step 'stop capture' { pktmon stop }
Try-Step 'remove filter' { pktmon filter remove }
Invoke-Step 'convert to pcapng' { pktmon etl2pcap $etl --out $pcap }

if ($psName) {
  $repo = Join-Path $PSScriptRoot '..\..\test\fixtures\raw'
  if (Test-Path $repo) {
    Copy-Item $pcap (Join-Path $repo "$psName.pcapng") -Force
    Write-Host "Copied to $repo" -ForegroundColor Green
  }
}
Get-Item $pcap | Select-Object FullName, Length
Write-Host 'Done.' -ForegroundColor Green
