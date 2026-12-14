# Capture script — unblocking the write path

Every line below is one short recording (~20 s) of **one** action. I decode the request bytes from it
and turn them into a golden fixture + a byte-exact encoder. Nothing is ever sent to the game before
0.3 and 0.4 are decoded and byte-matched.

Run each capture exactly like this (the script self-elevates through UAC):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\live-re\capture-dofus.ps1
# … do the single action below, then Ctrl-C the capture …
Copy-Item "$env:USERPROFILE\dofus-capture\dofus.pcapng" "test\fixtures\raw\<n>-<name>.pcapng"
```

`capture-dofus.ps1` writes `%USERPROFILE%\dofus-capture\dofus.pcapng`; copying it into
`test/fixtures/raw/` keeps the others intact. **Do not commit the raw pcaps** (chat + other players).

Then, in order:

| # | Do exactly this, once | What it unlocks | Notes |
|---|---|---|---|
| **0.1a** | Open the details window of **one stérile** mount, close it | the `2.2` status flag (stérile side) | note the status the UI shows |
| **0.1b** | Same with **one féconde** mount | the flag's other side | |
| **0.2** | In one enclos, check **one non-serenity bar**, let 3 ticks pass, uncheck | gauge kind → stat, the 6th bar kind, **real drain rates** | note the bar's label |
| **0.3** | Move **one** mount étable → enclos → étable | move request, destination encoding, roster scope, real enclos cap | do it on a throwaway mount |
| **0.4** | Rename **one** mount twice (`a-f`, then `a-f-q-q`) | rename request + its confirmation | keep it short |
| **0.5** | Breed a féconde pair | breed request + the birth event | one pair only |
| **0.6** | Clone two same-generation stériles | clone request, survivor semantics | |
| **0.7** | Sacrifice one surplus mount | sacrifice request + reward | |
| **0.8** | Add **one** feed item to a bar, then toggle one check | item-use + focus request | one item only |
| **0.9** | Log in fresh to the étable screen, do nothing for 15 s | initial sequence + proxy bring-up | |
| **0.10** | Open details of a muldo or volkorne if you own one | the species field | |

Order matters only for `0.1` → `0.2` (the flag decides how status is written before the gauge map
matters). Everything else is independent.

## After each capture

```powershell
node scripts\live-re\pcap.mjs test\fixtures\raw\<n>-<name>.pcapng $env:TEMP\dd-cap
node scripts\live-re\frames.mjs $env:TEMP\dd-cap          # per-type counts: spot the new request type
```

The new client→server type is the one to decode. Send me the type letter plus the numeric values you
saw in the UI (fuel values, level, coordinates, item name) — that is what turns a guess into a
fixture. Expected new type: a request whose body carries the mount UUID plus a value string.

## What already works without any capture

- `hti`/`hsp`/`htw`/`htb`/`hux` decoding, herd import, births, moves, fuel/focus, succès — the app
  already self-updates from a replay (`npm run live:build`, then `node packages/live/dist/cli.js --dir <dir>`).
- The command queue fills with rename/move/breed/clone commands; the replay agent prints them and
  ticks them off when the observed stream proves them done.
- Only the actual `write()` into the socket needs the captures above.
