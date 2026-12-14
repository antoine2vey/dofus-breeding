# Handoff: Live Game Sync (Dofus 3 → breeding engine)

_Date: 2026-12-14 · Branch: `antoine2vey/leaffish` · Full plan: [`LIVE_SYNC_PLAN.md`](LIVE_SYNC_PLAN.md)_

## 1. Goal

Feed the existing breeding engine (`@dd/core` + `src/` backend + `web/`) with **live data observed
from the Dofus 3 client**, so the herd, enclos fuel, gauges, locations, names, births and succès stay
in sync **without manual entry**. The engine keeps planning, and the sync keeps it fed with real state.

## 2. Decisions taken (do not relitigate)

| Decision | Detail |
|---|---|
| **Read-only** | The live agent only *observes* traffic (passive packet copy). It never sends packets to the game server and never injects into the client. |
| **No in-game automation** | No bot. Moving, renaming, breeding, clonage and extraction are done by the player. The app decides each step, tells the player (web + Discord), and the sync auto-detects completion. |
| **Engine stays pure** | New logic (`reconcile`, `expectationsFor`) goes in `@dd/core` as pure functions; IO lives in the agent/backend. |
| **Game = source of truth** for observed facts | name, sex, colour, parents' colours, gauges, serenity, location, fuel, checked bars, existence. The app keeps `keeper`, settings, plan and parent links. |
| **Elapsed-time model kept** | Each observation re-anchors the enclos (`fuel`, stats, `ticked_at`); the existing projection/ticker extrapolates in between. |
| **Succès automatic** | First observation of a never-owned colour inserts its succès. Never removed. No Succès-window step, no capture for it. |
| **No capture step** | The herd is assumed large enough to start. `NextStep.capture` → informational note only. Parentless mounts that appear are ingested normally. |
| **Removals are flagged, not deleted** | A mount missing from N full snapshots is marked "gone?" for review. |
| **Recognise messages by structure** | Obfuscated type names (`hti`, `hsp`, …) will likely change each patch. Decoders use structural fingerprints and cache bindings per client build. |

## 3. Environment set up during this session

- **REA** (reverse-engineering toolkit, github.com/morluto/rea) v7.1.0, installed globally under a
  **portable Node 24.24**: `C:\Users\antoi\AppData\Local\Programs\node-v24.24.0-win-x64`
  (REA needs Node ≥ 24.22.1; the system Node is 24.18, and winget LTS would jump to 26, so it was left untouched).
  - MCP server `rea` registered in `~/.claude.json` (backup: `~/.claude.json.rea.backup`).
  - Skill: `~/.claude/skills/reverse-engineer-anything`.
  - CLI: `C:\Users\antoi\AppData\Local\Programs\node-v24.24.0-win-x64\rea.cmd`.
  - No Ghidra/IDA/tshark installed. `rea inspect-il2cpp-metadata` exceeds REA's 64 MiB report
    budget on this client, so metadata was parsed with our own script instead.
- **Dofus client:** `E:\Users\antoi\AppData\Local\Ankama\dofus` (Unity IL2CPP, `GameAssembly.dll`
  sha256 `c7f1b606…dc4b`, `global-metadata.dat` v39 sha256 `5539c3b4…77fd`).
- **Packet capture:** Windows built-in `pktmon` (needs admin; the script self-elevates via UAC).

## 4. Findings (protocol)

- Game socket: **TCP 5555, plaintext protobuf**. Frame = varint length + message; the payload wraps a
  `google.protobuf.Any` with type URL `type.ankama.com/<3-letter obfuscated name>`.
- Protocol assembly: `Ankama.Dofus.Protocol.Game` (Google.Protobuf). **No descriptors shipped**;
  about 17k obfuscated 3-letter identifiers.
- Message types seen (this build):

| Type | Dir | Meaning | Confidence |
|---|---|---|---|
| `hti` | S→C | full mount list (68 entries) | high |
| `hsp` | S→C | enclos tick every **10 s**: one mount record + 6 fuel bars + checked bars | high |
| `htw` | S→C | enclos fuel state: 6 bars `{1: kind 0..5, 3: value}` + field 4 = checked bars (bytes) | high |
| `hux` | S→C | mount moved `{1: uuid, 2: destination}` | medium |
| `hrk` | C→S | request by mount uuid | medium |
| `miu`, `mja` | S→C | maybe achievements/quests | low |
| `jsc`, `jrz`, `ixe`, `kpt`, `kuy`, `jsh` | S→C | map movement / chat, irrelevant | — |

- **Mount record** (`hti` entry, `hsp.1.2`):

| Field | Meaning | Verified with the player |
|---|---|---|
| `1` | UUID | — |
| `2.1` | level | |
| `2.4` | serenity (signed; −20/tick under Serenity−) | trend ✅ (player now sees −5000) |
| `2.5` | xp | |
| `2.6` | name | ✅ `ad-m-a-a` |
| `2.7` | sex (1 = male, absent = female) | ✅ |
| `2.8[]` | gauges `{2: kind 0..2, 3: value ≤ 20000}` | kind→stat ❓ |
| `2.10[]` | effects `{8: id, 2: value}`, e.g. 125 vitality; 3829–3835 unknown | |
| `2.11` | colour id | ✅ 33 = Amande et Dorée |
| `2.12` | parents' colour ids `{1, 2}`, absent for captured mounts | ✅ 20/20 = Amande/Amande |
| `2` (empty msg) | flag on some full-gauge mounts, maybe féconde | ❓ |

- **Colour ids (dragodinde)**, resolved via `codeToColor`: 3 Ebène · 10 Rousse · 16 Ivoire · 17 Indigo ·
  18 Dorée · 19 Pourpre · 20 Amande · 22 Orchidée · 33 Amande et Dorée · 38 Amande et Rousse ·
  46 Dorée et Rousse · 51 Ebène et Indigo · 53 Ebène et Orchidée · 65 Indigo et Pourpre ·
  76 Orchidée et Pourpre.
- The tick model matches `domain.ts`: active bar −20/tick at >40k fuel, the mount stat moves by the same amount.

## 5. Artifacts

| What | Where |
|---|---|
| Plan (phases, schema, API, reconcile rules, breeding loop) | `LIVE_SYNC_PLAN.md` |
| RE scripts | `scripts/live-re/` (see below) |
| First capture (contains other players' chat, **do not commit**) | `%USERPROFILE%\dofus-capture\dofus.pcapng` |

`scripts/live-re/` (Node ≥ 22, no deps):
- `capture-dofus.ps1`: self-elevating pktmon capture of TCP 5555 → `%USERPROFILE%\dofus-capture\dofus.pcapng`.
  Run: `powershell -ExecutionPolicy Bypass -File scripts\live-re\capture-dofus.ps1`.
- `pcap.mjs <pcapng> <outDir>`: pcapng → reassembled `c2s.bin` / `s2c.bin`.
- `frames.mjs <dir>`: frame split + `Any` unwrap + per-type counts (also a library: `pb`, `show`, `frames`, `unwrap`).
- `dump.mjs <dir> <type…>`: schemaless JSON dump of given message types.
- `mounts.mjs <dir>`: tabulates every mount in the `hti` snapshot.
- `meta.mjs <global-metadata.dat> <literals.json> <names.txt>`: IL2CPP v39 string literals + identifiers.

## 6. The breeding loop (what the player does; the sync verifies)

The engine decides, the app instructs, the player acts in game, the sync observes the outcome, the step
completes and the engine recomputes. Each step = a pure `Expectation` checked by `reconcile`.

1. **Place** fertile mounts étable → enclos (max 10). Done when `MountMoved` to the target enclos.
2. **Fuel & focus** bars (≤ 2 checked). Done when `EnclosFuel` / `EnclosFocus` match.
3. **Ripen** to 20k ×3 (serenity in band if focused). Done when the observed gauges are full / status is féconde (Discord ping).
4. **Pair** the planned féconde M + F in one enclos. Done when both UUIDs are in the same enclos.
5. **Breed**. Done on `MountBorn` (new UUID, parents' colours = the pair's) and both parents → stérile.
6. **Name the newborn** with `buildName()`. Done on `MountRenamed` with that exact name.
7. **Rename** any mount outside the convention. Same check.
8. **Return** stériles/finished mounts to the étable. Done on `MountMoved`.
9. **Clonage** of two same-gen stériles. Done when the consumed UUID disappears and the survivor is fertile with gauges reset.
10. **Extraction** of surplus done colours. Done when the UUIDs disappear.
11. **Recompute** with `assistantPlan`, then the next batch.

Automatic (no step): **succès** (from the first observed mount of a colour). Removed: **capture**.
Rules: batches complete in any order; deviations are recorded and the engine re-plans; stale
expectations re-ping once and never block.

## 7. Next steps (in order)

1. **Phase 0 captures** (one in-game action each, run `capture-dofus.ps1`, note what the UI shows):
   - 0.1 repro status: open details of 1 stérile, 1 fertile, 1 féconde (**do this first**).
   - 0.2 one bar checked at a time: gauge kind → stat; the 6 game bars → our 5 `FuelKey`s.
   - 0.3 move étable → enclos → inventory: location encoding, enclos identity, scope of `hti`.
   - 0.9 fresh login: initial snapshot sequence.
   - Later: 0.4 rename, 0.5 birth, 0.6 clonage, 0.8 fuel/focus change, 0.10 muldo/volkorne.
2. `packages/protocol` (pure decoders + fingerprints + fixture tests).
3. Backend: schema (`game_uuid`, `game_id`, `live_token`), `POST /api/live/events`, `reconcile` in `@dd/core`.
4. `packages/live` agent (file replay first, then realtime capture).
5. Web: live pill, sync badges, unmatched-mounts panel, Expected/Done checklist.

## 8. Open questions for the owner

- Capture backend: elevated `pktmon` (no install) vs Npcap (one-time install, unelevated)?
- Multiple characters/accounts: one enclos set per character?
- Full snapshot missing an app mount: flag only (current default) or remove?
