# Passive capture of the Dofus game socket (TCP 5555) with Windows' built-in pktmon.
# Read-only: nothing is injected into the game. Relaunches itself elevated (UAC prompt) if needed.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Start-Process powershell -Verb RunAs -ArgumentList '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
  exit
}
$out = Join-Path $env:USERPROFILE 'dofus-capture'
$etl = Join-Path $out 'dofus.etl'
$pcap = Join-Path $out 'dofus.pcapng'
New-Item -ItemType Directory -Force $out | Out-Null

function Invoke-Step($label, [scriptblock]$cmd) {
  Write-Host "> $label" -ForegroundColor Cyan
  & $cmd
  if ($LASTEXITCODE -ne 0) { Write-Host "FAILED ($label), exit $LASTEXITCODE" -ForegroundColor Red; pktmon stop 2>$null; exit 1 }
}

pktmon stop 2>$null | Out-Null
Invoke-Step 'clear filters' { pktmon filter remove }
Invoke-Step 'add filter TCP 5555' { pktmon filter add DofusGame -t TCP -p 5555 }
Invoke-Step 'start capture' { pktmon start --capture --pkt-size 0 --file-name $etl }

Write-Host ''
Write-Host 'Capturing now. In game, please:' -ForegroundColor Green
Write-Host '  1. Open your enclos (paddock)'
Write-Host '  2. Open your etable'
Write-Host '  3. Move a dragodinde between them'
Write-Host '  4. Open one dragodinde''s details'
Write-Host '  5. If you can, open the Succes window'
Read-Host 'Press Enter here when done'

Invoke-Step 'stop capture' { pktmon stop }
Invoke-Step 'convert to pcapng' { pktmon etl2pcap $etl --out $pcap }
pktmon filter remove | Out-Null
Get-Item $pcap | Select-Object FullName, Length
Write-Host 'Done.' -ForegroundColor Green
