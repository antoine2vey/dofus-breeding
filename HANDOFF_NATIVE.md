# Handoff — native game bridge (Dofus ↔ breeding engine)

_2026-12-14 · branch `antoine2vey/live-game-backend-native` (forked from `-sync` at `b8e46cb`) · see `git log`_

Read this top to bottom before touching anything. It is deliberately blunt about what is proven,
what is guessed, and what is broken.

---

## 1. The goal, in one paragraph

The breeding engine (pure planner in `packages/core`, HTTP backend in `src/`, UI in `web/`) must be
fed from the **live game**, and must be able to perform the small set of in-game actions the planner
decides (rename a mount, move it to/from an enclosure, tick a fuel bar). One direction is
observation → engine state; the other is intent → in-game action. The engine stays the only planner;
plain code on the local machine does the talking to the game.

Names below are only names for the pieces:

- **companion** — the local helper process (observation + calls). Plain code, no AI.
- **native module** — an in-process DLL inside `Dofus.exe` exposing a JSON-RPC door. Preferred path
  now, because it needs no packet rewriting.

What it does not do: move, fight, follow a routine. Only three menu-level actions, and the app stays
fully usable with the player making those clicks — which is why `HANDOFF_CLAUDE.md` §5 (manual loop)
comes before §6 (calls).

Style note for future prompts: describe the *pieces* with those names and the whole plainly — it
reads state and calls a few client methods, nothing more.

---

## 2. Two transports exist. Use the second.

| | A — packet relay | B — native module |
|---|---|---|
| What | WinDivert/pydivert retargets the game socket to a local listener, relays bytes, writes crafted frames | Rust DLL injected into the client, exposes JSON-RPC on `127.0.0.1:47777` |
| State | **removed** (2026-12-23) | **active**, the only one |
| Proven | 6 crafted moves accepted, then an in/out demo | transfer call accepted, entry registered server-side |
| Weakness | dies with the client, revives need a relog, eats packets when it dies | needs re-inject after every client launch |

The relay code (`scripts/live-re`) was removed on 2026-12-23; it is in the git history before that
date. The client's login server changes on every connection (plain IPs, no hostname), which is why a
hosts entry never worked.

The native module lives in this repo as `@dd/bridge`, at `packages/bridge` (Rust, `host/` + `plugin/`).

---

## 3. Native module: build and drive

No Rust toolchain was installed; it is now:

- `rustup` via winget, toolchain `stable-x86_64-pc-windows-gnu` (no Visual Studio on this machine).
- MinGW for the linker at `C:\tools\winlibs\mingw64\bin` (winget's hash check failed; the zip was
  fetched from the same release directly).
- Build needs both on PATH:

```powershell
$env:PATH = "C:\tools\winlibs\mingw64\bin;$env:USERPROFILE\.cargo\bin;$env:PATH"
cd packages\bridge
cargo build --release
```

Artifacts: `target\release\dofus-host.exe`, `target\release\dofus_plugin.dll`.

Lifecycle: the module is injected **after the client is running** and is lost when the client closes.
One injection per launch:

```powershell
cd packages\bridge
.\target\release\dofus-host.exe inject     # prints "plugin ready" with heartbeat state
.\target\release\dofus-host.exe ping       # liveness check; refused = not injected (relaunch + inject)
```

`dofus-host.exe eject` unloads. Logs go to `%TEMP%\dofus_plugin.log` (crash record included — read it
first when something disappears).

### RPC surface

Line-delimited JSON on `127.0.0.1:47777`, one command per connection:
`{"cmd": …}`. Useful commands:

| cmd | use |
|---|---|
| `classsearch {patterns:[…], limit}` | find classes by substring of the full name |
| `classinfo {klass}` | fields, methods, live `instances` count |
| `methodinfo {klass, name}` | overloads with parameter type names |
| `objdump {klass \| addr, depth, maxItems}` | read live objects/fields |
| `call {klass, method, args, argc, this?, sig?}` | invoke; `this` = instance address, `sig` = param types to disambiguate |
| `enumvalues {klass}` | enum constants |
| `newobj`, `readmem`, `instances` | extra tools |

`probe.py` in that folder is the reference client for the protocol.

### Two hard constraints of `call`

1. Arguments: integers, booleans, strings, null, **and object pointers as `{"obj": "0x…"}`**
   (verified 2026-12-14). Lists still need an existing object.
2. Passing `null` where the callee immediately dereferences **crashes the client** (we did this to
   `ConsumeDrag`; access violation at `0x135`). Prefer service methods with primitive parameters.

Calls run on the game's main thread through a hook with a panic guard returning
`{"ok": false, "error": …}` — a wrong *name* is cheap, a wrong *null* is not.

---

## 4. Confirmed game API (this build)

Mount transfers live on an obfuscated service, field `m_breedingService` (type `ffy`) of
`Core.UILogic.Breeding.PaddockUi` (exactly one live instance while the paddock window is open —
`classinfo` shows it). Field map of that service:

| field | type | meaning |
|---|---|---|
| `<dvbp>k__BackingField` | `List<int>` | ride ids currently in the stable (~41 entries) |
| `<dvbn>k__BackingField` | `Dictionary<int,int>` | ride/paddock bookkeeping — noisy, do not trust for state |
| `<dvbq>k__BackingField` | `Dictionary<int,int>` | ride id → data id (294 entries) |

**Superseded — see §4c: `bdva` is a local counter, not a move.** It was recorded as:

```
call ffy bdva [rideId, paddockId] argc 2      → (believed) mount into that paddock
call ffy bdva [rideId, 0]         argc 2      → (believed) mount back to the stable
```

`paddockId` is 1..4 on this account (keys of the same dictionary). Both return `{"ok": true}`; the
client-side lists refresh a few seconds later, so **verify with your eyes, not with the dictionary**.
`bduu(rideId)` also returns ok on the same service and may be a no-op alias — untested.

Reading ids: `objdump klass Core.UILogic.Breeding.PaddockUi depth 3` → follow `<dvbp>` to its
`_items` (`Int32[]`) — those are the ride ids. Mapping id → name is still missing (see §8).

Rename is solved too, on `Core.UILogic.Breeding.RideRenameUi` (the dialog instance carries
`m_rideId` = the mount uuid):

```
call Core.UILogic.Breeding.RideRenameUi Init <name> this=<dialog> argc 1 sig ["System.String"]
call Core.UILogic.Breeding.RideRenameUi Validate     this=<dialog> argc 0
```

Verified twice on a live mount. What still misses is *opening* the dialog for a given uuid (see
`HANDOFF_CLAUDE.md` §5–6). Bar/gauge calls are also missing; `PaddockUi.OnPaddockSelected(int)`
covers enclosure selection. Packets stay byte-exact for all of it (§6) as the fallback.

---

## 4b. Read path — wired into the app (2026-12-14)

The companion now reads the client's own objects (objdump only, **no `call`**) and the app ingests
them: `dd-live --bridge` → `POST /api/live/bridge` → `bridgeEvents` → `reconcile` →
`applyLivePatches`. One read of 68 rides takes < 1 s. `dd-live --bridge --print` dumps one read
without a backend (useful when the layout moves after a client update).

Where the state lives (all under `Core.UILogic.Breeding.PaddockUi`, 1 instance once the breeding
window has been opened this session):

| path | meaning | status |
|---|---|---|
| `m_stable.<initialList>` (`List<mj>`) | rides **in the stable** (a mount put in a paddock leaves it) | verified 68 → 67 |
| `paddock.<initialList>` (`List<mj>`) | rides in **the open paddock** | verified (mount added to paddock 1 shows here) |
| `m_paddockInfo` (`PaddockInfo`) | `gaugesValues` (`PaddockGauge`→fuel), `activeGauges`, for the open paddock; its `rides` list stays empty | verified |
| `paddockTabs` (`Dictionary<int,bool>`) | paddock 1..6 → unlocked (1–4 true here) | verified |
| `m_breedingService.<dvbo>` | open paddock index | verified (followed a tab switch 3 → 1) |

Ride object `mj` (names are obfuscated; all in `LAYOUT`, `packages/live/src/bridge.ts`):

| field | meaning | evidence |
|---|---|---|
| `dfjm` | uuid | |
| `dfjn` | **colour id** (= `RidesData.id`, same id space as protocol field 11) | `ad-m-a-a` → 33 = Amande et Dorée |
| `dfjr` / `dfjs` | name / family label ("Dragodinde Ébène et Indigo") | |
| `dfjt` / `dfjv` | level / xp | |
| `dfju` | sex (enum `n`: 0 male, 1 female) | matches `-m-`/`-f-` names |
| `dfjw` | `BreedingLineType` 0 Stable / 1 Paddock | verified (1 for the mount in paddock 1) |
| `dfjx` / `dfjy` | parent colour ids (0/0 = captured) | `ei-f-e-i` → 3/17 = e/i |
| `dfjz` | fertile; **false = stérile** | false on exactly the 11 full-gauge stériles, true on the 17 full-gauge fécondes |
| `dfkb` | serenity | range −5000..5000 |
| `dfkc` | gauges `Dictionary<l,int>`, keys 0/1/2 = protocol gauge kinds | dict order 2,1,0 = wire order |

Calibration settled from the client's `RideGaugesData` (ride gauge id = kind + 1): id1 serenity
window 0..5001 = **amour**, id2 −2000..2000 = **maturité**, id3 −5000..−1 = **endurance** (= the
verified kind 2). `DEFAULT_CALIBRATION.gauges` is now `{0: amour, 1: maturite, 2: endurance}`.

Bars: `PaddockGauge` enum (Slapper 1, Patter 2, Blaster 3, DrinkingTrough 4, DragoButt 5, Feeder 6)
is read as **protocol bar kind + 1**. Inferred only (the drain pattern matches a capture, and it puts
Slapper on serenity−), not proven; bars 1/2/4 stay unmapped.

**Correction to §4:** `dfjn` shows that the integers in `<dvbp>` (64, 65, 3, 46…) are colour ids,
not per-mount ride ids — several mounts share one. Re-check what `bdva(x, paddock)` actually moved
before trusting it with a specific mount.

Mounts in paddocks that are **not** open appear in no list. Bridge snapshots are therefore sent
as `partial`: they update what they list and never count a mount missing (an unseen mount keeps
its last known paddock). Gone-detection stays with the packet snapshot.

Verified with the player: `<dvbo>` follows the tab; a mount moved into the open paddock leaves the
stable list, appears in the paddock line, `dfjw` = 1. Still to verify:
3. Tick one bar with that mount inside → which `PaddockGauge` enters `activeGauges`, which ride
   gauge climbs. That settles the bar mapping.

Not readable without a `call`: the fuel/rides of paddocks that are not open (selecting one is
`OnPaddockSelected(int)`). The app keeps their last observed fuel and projects it forward.

## 4c. The real move, and a correction to §4 (2026-12-14, bridge only)

**`ffy.bdva` and `ffy.bduu` do not move anything.** Their code was read through the bridge
(`readmem` + MinGW `objdump`, call targets named from `methodinfo` code addresses):

- `bdva(a, b)` = `dict[a] += b` (or `Add(a, b)`) on the service's `Dictionary<int,int>` at `+0x80`,
  and nothing else: no message, no UI. The `{46 → 3}` entry seen in `<dvbk>` is what the earlier
  `bdva(46, 3)` left behind. `46` is a colour id.
- `bduu(x)` = `this[+0x88] = x`, a setter.

So §4's "move" was a local counter. Whatever moved in that session was moved some other way.

**The move that works** is the game's own double-click handler, with an object argument (`call`
accepts `{"obj": "0x…"}`; the old "primitives only" limit is out of date):

```
call Core.UILogic.Mount.BreedingLine OnDoubleClick this=<line> argc 1 sig ["mj"] args [{"obj": <ride>}]
```

- `<line>` = `PaddockUi.m_stable` to move a stable ride **into the open paddock**; by symmetry
  `PaddockUi.paddock` moves a paddock ride back to the stable (verified 2026-12-14).
- `<ride>` = the `mj` address from that line's `<initialList>` (match on `dfjm` = uuid).
- Verified once: `a-m-d-d` stable → paddock 1, `{"ok": true}`, and the bridge sync showed it in
  Enclos 1 on the next 5 s poll. The destination is whatever paddock is open (`<dvbo>`); selecting
  another is `OnPaddockSelected(int)`.
- Both directions now run from the companion (below), each confirmed by the next read.
- Object args proven harmless first with `mj.Equals(Object)` (self → true, other → false).

**Wired (2026-12-14).** `dd-live --bridge --execute [--dry-run]` leases one `move` command at a time
(`{uuid, destination}`, 0 = étable, n = game paddock), plans it with `planMove` (at most
`OnPaddockSelected(n)` then one `OnDoubleClick`; refuses what it cannot see — rides in a closed
paddock, paddock → other paddock), re-reads after the select and fails if `<dvbo>` did not follow,
never passes null, then acks only when a later read shows the ride there (`rideIsAt`; ack false after
20 s). Other command kinds are acked false. Commands come from the backend: an app move of a mount
with a `game_uuid` into an enclos with a `game_id` (or to the étable) queues one
(`Repo.queueGameMoves`, from `moveDrago`/`moveMany`), and `POST /api/live/commands` queues one by
hand. Verified live: queued by hand paddock 1 → étable, and by the app's move endpoint étable →
Enclos 1; both acked `done`. `OnPaddockSelected` (moves into a non-open paddock) is still untried.

Tooling note: prefer the bridge (`readmem`, `methodinfo`, `objdump`, `call`) over external RE tools
for this client. `readmem` + `objdump -D -b binary -mi386:x86-64 --adjust-vma=<addr>` is enough to
read a method; name call targets by indexing `methodinfo` code addresses of the classes involved.
Throttle: every bridge command is one TCP connection, and a few thousand in a burst exhaust
Windows ephemeral ports (`EADDRINUSE`) for ~2 minutes.

## 4d. The two-way loop, as wired (2026-12-14, bridge only)

Everything below runs in `dd-live --bridge --execute`; each action was verified live on this
client and is confirmed by a later read before the command is acked.

| App action | Queued command | Client calls (on `PaddockUi` unless noted) |
|---|---|---|
| Move a linked mount (drag, bulk move) | `move {uuid, destination, from}` (0 = étable) | step by step: `OnPaddockSelected(tab)`, `BreedingLine.OnDoubleClick(mj)` on `paddock` (out) / `m_stable` (in) |
| Change a bound enclos's bars | `focus {paddock, bars}` | `OnGaugeClicked(PaddockGauge)` for each bar that differs |
| Rename a linked mount (or a convention rename) | `rename {uuid, name}` | `gjw.blik(new cfi(uuid, current, BreedingLineType))` opens the window on the ride (else `RideRenameUi.Init(source, uuid, current)` aims the one showing), `Init(text)`, `Validate()` |

Facts established on the way:

- **`OnPaddockSelected` takes the 0-based tab**, not the paddock (tab 2 opened paddock 3). The
  paddock line is reloaded within 0.5 s.
- **Paddock counts:** `ffy.<dvbn>` is `Dictionary<int,int>` paddock → mounts, for every paddock
  (verified 1 → 2 on a move). With it the read knows when it is the whole herd (all closed paddocks
  empty, the open one matching its list): snapshots are then complete and a linked mount absent
  from two of them is flagged `gone` (UI: "plus en jeu"). The client holds no rides of closed
  paddocks (all 102 `mj` instances are copies of the 68 listed).
- **Bars, measured** (each switched on alone, mounts watched, +20 a 10 s tick, fuel drained the
  same): `PaddockGauge` 1 Slapper = serenity−, 2 Patter = serenity+, 3 Blaster = endurance (only
  while serenity < 0), 4 DrinkingTrough = maturité, 5 DragoButt = amour, 6 Feeder = XP (+30). The
  bridge reports kind = enum − 1 and reconciles with `BRIDGE_CALIBRATION`; the packet calibration
  is a different numbering and the old "enum = protocol kind + 1" inference was wrong.
- **XP bar** (2026-12-15): the Feeder is the sixth `FuelKey` `'xp'` end to end. It maps bridge
  kind 5 → `'xp'` in `BRIDGE_CALIBRATION`, and `GAUGE_OF.xp = 6`, so `planFocus` now switches the
  feeder like the other bars. It is stored in the `enclos.fuel_xp` column (migration; a patch
  without xp keeps the stored value) and listed in `BARS` with `target: null`: it drains and is
  refuelled but raises no breeding stat, so `gainStats` skips it and it never reads as "goal
  reached". The web shows it through `meta.fuelBars` (green #7bd389).
- **`OnGaugeClicked(g)`** looks `g` up in `PaddockInfo.activeGauges` (+0x2b0 → +0x20) and sends
  enable or disable to the server; the server's reply updates the list (up to ~10 s).
- **Rename window:** the 3-arg `RideRenameUi.Init(source, rideId, name)` sets `m_source` (+0x130)
  and `m_rideId` (+0x138); `Validate` sends `(source, rideId, input text)` and hides the window.
- **Opening the rename window from code:** the game's own opener is `gjw.blik(cfi)` (gjw: a
  service, one instance; cfi: the request, `.ctor(string rideId, string name, BreedingLineType
  source)`, base `hbs\`3`). Allocate cfi with `newobj`, run the ctor, call blik: the window is
  created (or the hidden one reused) and aimed at the ride within 0.5 s. **It ignores a window that
  is already showing** (measured: stays aimed at the previous ride), so the companion then aims
  that one with the 3-arg Init. Found by scanning the il2cpp code section for `call` rel32 to
  `RideRenameUi.Init`(3) (3 callers) and mapping each call site to its function through `.pdata`;
  the opener's other callees are the lambdas `gjv.blif` / `gjv.dih`. Verified 2026-12-14: renames
  #34 (window showing → fallback) and #35 (window hidden → opener alone).
- **A paddock switch can leave the lists inconsistent for a moment** (a ride taken out right after
  a select was dropped from the paddock list before it appeared in the stable list, and once sat in
  both). The read places a ride by list membership, and by its line flag `dfjw` only when it is in
  both; the mover waits for each landing and reselects the open paddock once if the ride is in
  neither list.
- **Pending commands hold the app's word:** the companion reads before it acts, so a bridge read
  skips the location of a mount with a move pending, the name of one with a rename pending, and
  the bars of a paddock with a bar change pending (commands younger than 2 minutes only).
- **Every enclos's bars: surveys.** The client holds bars and rides for the open paddock only
  (`PaddockUi.m_gaugeValues`, `PaddockInfo`), fetched when a paddock is opened. With `--execute`,
  the companion opens each unlocked paddock in turn every `--survey` ms (default 120000, 0 = off),
  reads it, and reopens the one that was open; the merged read carries `surveyed` bars and those
  paddocks' rides, so it is also a whole-herd read when several paddocks hold mounts. Skipped while
  an action is in flight and for 30 s after the player switched paddocks themselves.
- **Stale UI objects.** Closing and reopening the breeding window leaves the old `PaddockUi` alive
  as a C# object: two instances, and a call without `this` could hit the dead one (its empty
  `activeGauges` turned every "disable" into "enable"). The live one has a non-zero native pointer
  (`m_CachedPtr`, +0x10). `client.liveInstance(klass)` picks it, and every read and call names it.
  The `instances` command's "first" pointer was garbage. The rename window is destroyed the same
  way: the opener above creates a new one.
- **Paddock ride uuids are re-issued** when the breeding window is reopened (same name, colour,
  level, XP; new `dfjm`); stable rides kept theirs within a session, but the scratch DB still held
  66 stable rows under uuids from an earlier session: their twins were inserted, and once reads
  were whole-herd the old rows were flagged "plus en jeu" (cleaned 2026-12-14). Rule now
  (`reconcile`, the relink plan): an unknown uuid never becomes a row while a linked mount of the
  same name/colour/sex is unlisted. Equal level+XP pairs at once; in a whole-herd read the rest pair
  in level/XP order (XP never drops, so an old row pairs only with one at or above it); in a
  partial read it is held back (`unmatched`) until a whole-herd read. A relinked row is revived
  if it was gone and never counted missed. Tests: `test/bridge.test.ts` "a re-issued uuid never
  becomes a duplicate row".
- RPC budget: finding a ride again uses an address → uuid cache confirmed on the object; a full
  read is still one call per ride, so keep the poll at 5 s.

### 4e. Fuel model and refuelling (2026-12-15)

- **Bar steps** come from the client's `PaddockGaugesData` (6 gauges, identical tiers): max 200000,
  rate 10/20/30/40 per tick up to 80000/140000/180000/200000 (inclusive upper bounds). The app's
  old model (100000, steps 40k/70k/90k) was replaced in `src/domain.ts` and `web/src/util.ts`.
  Policy: bars run at the step chosen in the app (`FUEL_STEPS`, `@dd/core`); default 3, 140000–180000.
- **Extracts** are items of type 326 with one `EffectInstancePaddockGauge` effect: `actionId`
  3810 + 2 × bar kind (3810 Slapper … 3820 Feeder), `gaugeValue` per item, `cap` (80000, 140000,
  180000; 0 = uncapped). An item never fills past its cap — the server spends nothing on a bar
  already at or over it (that is why the first test, an 80000-capped Extrait d'Amour on a bar at
  89940, did nothing) — and spends a last overshooting item partly (`partialUsed`).
- **Filling from code** (`fillPaddock`): the fill window is opened by `gjw.blij(cep)`,
  `cep.ctor(List<lz> items, StorageUI, PaddockUi)`; `PaddockGaugeFillUi.Init` reads each entry's
  quantity at +0x48 and its item data (uid at +0x14) at +0x60. The companion copies the breeding
  inventory list (`List.GetRange` via `call` klass `@this`, which dispatches on the instance's
  inflated class), swaps in `newobj me {dfim: qty, dfiq: realItemData}` entries, opens the window,
  calls `SendSimulationRequest` (the server answers into `m_currentConsumptionResultById`), then
  `OnApply` — which posts `dhm(Dictionary<int,int> uid → qty)` on the bus. Found by scanning for
  calls to `PaddockGaugeFillUi.Init` (opener) and rip-relative references to `dhm` (the inventory's
  "use on paddock" path posts the same event: type 326 only, quantity popup above 1).
- **Planning** (`planRefuel`, `@dd/core`): per bar, tier by tier, cheapest cap first (140k-capped
  items to 140000, then 180k-capped ones), one apply per tier; stock shared, never overspent.
- **Companion**: `--refuel` (with `--execute`) refuels any read bar at or below the refill
  threshold of `--fuel-step N` (default 3); one paddock at a time; 10 min rest after a refuel, 60 min
  when the stock fell short.
- **Keeping every enclos in step**: the client has no per-paddock bar cache (ffy holds counts only),
  so closed paddocks need their tab opened. `--bar-survey` (default 60 s) opens each, reads only its
  bars (`readOpenBars`, ~4 calls) and reopens the player's; the full `--survey` (default 10 min)
  also reads their mounts. Both pause 30 s after the player switches paddocks.
- **Always on**: `scripts/live-stack.ps1 -Database <file>` starts backend, web and companion as
  independent hidden processes (logs in `%TEMP%\dd-live`); `-Stop` stops them. The companion
  retries while the bridge is absent and resumes once the game is injected again.
- 2026-12-15 fill: 24 bars from ~72–90k to 180000 except enclos 3 amour 178000 / XP 150620 and
  enclos 4 amour 140000 / XP 141340 (out of 180k-capped amour and XP extracts).
- **Crash** 2026-12-15 00:05: access violation in the il2cpp runtime (null write) during a
  companion read; the client restarted and needed a re-inject. Cause unproven.

### 4f. Raising pipeline and sync fixes (2026-12-15)

- **Waves** (`packages/core/src/pipeline.ts`, backend `src/Pipeline.ts`). The autopilot
  (`src/Cycle.ts` → `startWave`) takes the planner's raise picks, planned as if the bound
  enclos were empty, up to 40. The wave runs four phases, and every member finishes a phase
  before the next one starts:
  1. **calm:** serenity into [−100, −1] (since 2026-12-23). Mounts above −1 get the Slapper, then
     mounts below −100 the Patter.
  2. **build:** endurance + maturité to 20000.
  3. **warm:** Patter to serenity ≥ +100.
  4. **love:** amour + XP until amour is 20000.

  Only calm withdraws as it goes (a mount in the band waits in the étable, the Slapper would keep
  pushing it down). From build on, mounts **stay where they are and only the bars change**
  (endurance + maturité → serenity+ → amour + XP); bars go off in an enclos nobody there needs any
  more, and every member is withdrawn once, when the whole wave is done (decided by the user
  2026-12-15: the round trip étable → enclos between phases cost 80 moves). Phases nobody needs
  are skipped, and a running wave withdraws every mount that isn't in it from the bound enclos.
  Each step runs after every bridge ingest and acts through `moveDrago`/`patchEnclos`, so moves and
  bars become queued game commands. **The DB takes them at queue time**, so `runWave` holds while
  any move or bar command is pending or sent (`inFlight`): stepping on intended state once
  advanced build → warm on withdrawals the game never ran (crash, 2026-12-15).
- **Serenity windows** (client `RideGaugesData`): endurance grows in [−5000, −1], maturité in
  [−2000, +2000], amour in [0, +5000]. The thresholds are one-sided, so overshooting is harmless.
  A mount released at exactly −2000 gained endurance but **no maturité**, live, so the low edge
  keeps a 500 margin. `barsFor(phase, stats)` gives each member the bars it needs now, so a
  serenity outside the window of the stats being raised gets serenity− or serenity+ first, in
  any phase. Each enclos takes the bars most of its members want; a member with other needs
  comes out and takes a free enclos.
- With no read, for example when the breeding window is closed in the game, the engine holds
  and the page says so.
- **Near-real-time sync:**
  - The open paddock is read every 5 s. Every other paddock is read each minute, and every 30 s
    while a wave runs (`--survey 60000` in `live-stack.ps1`).
  - The companion now settles the action in flight *before* checking for a survey, and runs a
    due survey before leasing the next action. Before this, a run of moves blinded it to the
    closed paddocks for minutes.
  - The projection between reads (the sweep, `repo.all`, the web ETAs) follows the serenity
    windows (`growsAt`), so the app no longer shows a stat rising when the game doesn't raise it.
- **Decisions use observed stats only**, kept in memory from bridge reads. The 30 s sweep projects
  stats into the DB without the serenity windows. A withdrawal needs a read from the last 3
  minutes. A phase advances only when every member has a fresh read (and, for calm only, nobody
  is still inside).
  A read with unmatched mounts holds the engine.
- The ingest replies `pipeline: true` while a wave runs, and the companion then surveys every
  paddock each minute.
- **Sync fixes:**
  - `repo.herd` (non-gone mounts) feeds every planner. Gone rows used to make the planner ask for
    mounts that no longer exist.
  - A mount marked gone leaves its enclos.
  - A newborn adopts the unlinked birth recorded in the app (same colour, sex and parent colours).
  - Bridge reads queue renames back to the naming convention, rebuilt from the freshly stored
    game facts.
  - The companion waits for an injected game instead of exiting.
  - `live-stack.ps1` starts processes through WMI so they outlive the starting session.

### 4f-bis. Self-recovery (2026-12-15)

- `--inject <dofus-host.exe>` (or `DD_BRIDGE_HOST`; `live-stack.ps1 -BridgeHost`, default found
  automatically): when the bridge is absent and `Dofus.exe` has run ≥ 90 s, the companion runs
  `dofus-host inject` itself, at most every 2 min (`packages/live/src/inject.ts`).
- On start, and whenever a lost bridge comes back, open commands are expired
  (`POST /api/live/commands/expire`, `last_error = 'expired: <reason>'`): a restarted client never
  ran them, and the wave must not count on them.
- The wave holds while a move/focus payload has failed ≥ 3 times in 15 min (expired ones don't
  count), so a broken game call does not loop.

### 4g. Client update of 2026-12-15 — obfuscated names moved

The client was patched on 2026-12-15 and **every obfuscated name changed**; the companion said
`bridge layout changed: ride uuid (dfjm)`. What moved, and how it was found:

- Ride class `mj` → `mh` (the `BreedingLine.OnDoubleClick` parameter, via `methodinfo`). Its
  fields shifted one-for-one in alphabetical order: `dfjm`→`bllk` (uuid), `dfjn`→`blll`,
  `dfjr`→`bllp` (name), `dfjs`→`bllq`, `dfjt`→`bllr`, `dfju`→`blls`, `dfjv`→`bllt`, `dfjw`→`bllu`,
  `dfjx`→`bllv`, `dfjy`→`bllw`, `dfjz`→`bllx`, `dfkb`→`bllz`, `dfkc`→`blma`. Checked against
  values (colour 17, name, level 43, parents 38/20, gauges dict). §4b's table keeps the old names.
- Breeding service (`m_breedingService`, now class `fdv`): open-paddock index `<dvbo>`→`<cavs>`,
  per-paddock counts `<dvbn>`→`<cavr>` (read 4 × 10).
- Rename request `cfi` → `cep`, fill request `cep` → `cdw` (found by their `.ctor` signatures).
- Fill entry `me` → `mc`, fields `dfim`→`blkk` (qty), `dfiq`→`blko` (item data),
  `<dfin>`→`<blkl>`, item data `dfgw`→`bliu` (uid), `dfhk`→`blji`, `dfhj`→`bljh`.
- **Openers:** service `gjw` → `ghd` (one instance). Its four handlers, registered through
  `hab.Add`, are `bffz(cdp)`, `bfga(cdl)`, **`bfgb(cdw)` = open the fill window** (was `blij`) and
  **`bfgc(cep)` = open the rename window** (was `blik`). Found read-only: `E8` call sites to
  `PaddockGaugeFillUi.Init` cluster at ~0x…69b6cd00–dc00, and the globals those functions read
  resolve to the four `ghd` methods. Mapped in `LAYOUT.fill` / `LAYOUT.renameOpen`.
- Verified live 2026-12-15: a test refuel (`-RefuelAt 162000 -RefuelTo 165000`) refilled bars
  2–5 of all 4 enclos through `ghd.bfgb`, e.g. 159990 → 169990 / 165990 (whole items, so it can
  overshoot the target up to the item's cap). Auto-inject also verified: the game was relaunched
  and the companion injected it at 93 s of uptime.
- Rename verified live the same day: a mount renamed by hand off the convention was detected on a
  read and renamed back by code (#453 → `ad-f-a-d`, observed) through `ghd.bfgc`.
- **Trap paid for:** a sweep of `classinfo` + `methodinfo` over ~8k live classes, run while the
  companion drove the game, **crashed the client**. Probe narrowly (objects reachable from
  `PaddockUi` / `RideRenameUi` / `PaddockGaugeFillUi` / `StorageUI`, `methodinfo` on named
  classes) and stop the companion first.
- The gauge kind → stat mapping is `0 amour, 1 maturité, 2 endurance`, confirmed 2026-12-15 on
  a-m-d-d: key 2 read 80, key 1 read 60, and the game showed endurance 80.

### 4h. Breeding through the mating tab (2026-12-15)

- **How the client breeds**: the breeding window (`BreedingUi`, tabs `BreedingTab` Paddock 0 /
  Mating 1 / Cloning 2 / Extraction 3) has a mating tab `Core.UILogic.Breeding.MatingUi`: two ride
  slots (`m_rideSlots` → `RideSlot.m_data` = the `mh` ride), state `m_currentState`
  (`MatingStateEnum` Reset 0 / Preview 1 / Done 2 / Error 3), `m_awaitingResult`, and the result
  `m_rideResultId` / `m_rideResultId2` (child uuid strings; the second for twins). Refusal flags
  (`MatingDragAndDropErrorFlags`): CannotReproduce, DiffFamily, SameGender, Senile, SameRide,
  LoveGaugeLow, MaturityGaugeLow, StaminaGaugeLow. The child is born at once, in the stable.
- **Found read-only**: `classsearch` (metadata names, one call) for mating words, `classinfo`
  on `MatingUi` / `BreedingUi`, `enumvalues`, then disassembly: `OnBreedingAction()` (the Validate
  button) tail-calls `ValidateBreeding(null)` only in Preview with no result awaited, and
  `ResetDisplay(null)` in Done. `ValidateBreeding` builds the request (ride uuids at `mh`+0x88,
  Makina item id or −1, optional sex) and publishes it through the UI's service bus.
- **Code path** (`breedRides`, `packages/live/src/bridge.ts`): locate both parents in the stable
  (PaddockUi lists) → `BreedingUi.OpenMatingTab()` → the `MatingUi` whose `m_breedingUi` is that
  window (**another MatingUi with a native object but no owner exists; `liveInstance` picked it
  and the rides went nowhere**) → `ResetDisplay(null)` if not empty → `TrySetRide(mh)` ×2 →
  require Preview with exactly those two ride objects in the slots → `OnBreedingAction()` → wait
  for Done → `OnBreedingAction()` (reset) → `OpenPaddockTab(previous index)`, always.
- **Companion**: `breed` command `{a, b, aId, bId, intended}`; confirmed when the stable lists a
  ride it did not list before; the ack carries `{children: [uuid]}` (stored in
  `live_command.result`).
- **Backend run** (`src/Breeding.ts`, `POST /api/breeding {action: start|stop}`, `GET
  /api/breeding`): on each bridge read, if the game is idle (no open command, no wave), the last
  child read and 20 s passed, ask the planner again and queue its first pair that `pickBreed`
  accepts (identified, read within 3 min, féconde, not keeper; parents in an enclos are withdrawn
  first). Children get `parent_a_id/parent_b_id` from the confirmed command
  (`linkBreedChildren`); the rename check names them. A pair that fails is skipped for the run;
  the run ends by itself when no cross is left. In memory: a backend restart stops it.
- Verified live: #458 110 × 120 → child #143 `ei-m-dr-o` (Ebène et Indigo), parents linked,
  renamed in game, both parents read stérile afterwards.

### 4h-bis. Animakina: choosing the child's sex (2026-12-15)

- **Items**: inventory type 323 = makinas, named "<Animakina|Optimakina> Dragodinde de Génération
  N" (`ItemData.get_name`). The Animakina carries effect 4069 (choose the sex) and 3837 = N. The
  player had 30 × Animakina Gen 8 (id 33450) and 1 × Optimakina Gen 7 (id 33438).
- **How the client takes one** (read-only disassembly of `MatingUi`): `OnEquipObject(lw)` is the
  makina setter — it type-checks the `mc` entry, clones it with quantity 1 into the makina `Slot`
  (cached at MatingUi+0x38, item at Slot+0x308) and calls `UpdateMatingState`, which asks the
  server for a preview. `UpdatePreviewData(cdx)` stores the server's "makina useful" flag
  (`m_isPreviewObjectUsefull`) and sets `m_canSelectGenderValue` (+0x370) only when it is useful
  **and** the item has effect 4069; the sex switch `switch_gender` (Figma `Switch`, cached at
  MatingUi+0x1a8; icons left `femaleGender`, right `maleGender`) is then enabled.
  `ValidateBreeding` sends (uuidA, uuidB, makina item id or −1, sex?) where sex? = the switch's
  `m_isChecked` (+0x338) when sex choice is on. **The server decides** whether a Gen-N makina
  applies to a cross; the code never guesses the generation rule.
- **Mapping, verified live**: `SWITCH_CHECKED_IS = 'M'`, switch checked = male. The first guess
  ('F') gave the opposite sex on breeds #696, #698 and #700 (checked→M, unchecked→F, unchecked→F).
  It matches the icons: checked puts the knob on the right, the male side. The breed ack carries
  `asked` and the child's `sexes`; the run stops on a mismatch and sets `halted`, and the autopilot
  stops on a halted run (it used to start a new run at once, which counted the child as progress).
- **Engine** (`childSexFor`, `packages/core/src/sex.ts`): per outcome × odds, sex S scores
  (1 + usable future partners of the other sex) / (1 + usable mounts of the child's colour and sex
  S), partners = recipes toward still-useful colours; a terminal colour balances the herd; ties go
  to the scarcer sex. Parents and stériles are left out. `assistantPlan({animakina: true})` gives
  each cross `sex`/`sexWhy`; the breeding run always asks.
- **Live path** (`breedRides(…, {sex})`): after the two rides show in Preview → `OnEquipObject`
  with an Animakina stack → wait ≤ 8 s for `m_canSelectGenderValue`, else the next stack (target
  generation or higher first, lowest of them first; then the lower ones) → read the switch from
  MatingUi+0x1a8, check type + `m_Name` → `set_isChecked` if needed, re-read → Validate. No stack,
  or the game says not useful: reset, put the rides back, cross without it (ack `makina` says why).

### 4i. Cloning through the cloning tab, and the autopilot (2026-12-15)

- **How the client clones**: tab `Core.UILogic.Breeding.CloningUi` of the same window
  (`BreedingUi.OpenCloningTab()`), same shape as mating: `m_rideSlots`, `m_breedingUi` (owner),
  `m_currentState` (`CloningStateEnum` Reset 0 / Preview 1 / Result 2 — no error state),
  `m_awaitingResult`, result `m_resultRide` (an `mh`). `OnBreedingAction()` validates in Preview
  (checks `CloningPossible`, publishes) and resets through `ResetDisplay` in Result. Refusals
  (`CloningDragAndDropErrorFlags`): DiffGeneration, DiffFamily, Senile, SameRide — no gauges.
- **The game keeps ONE ride, under one input's name, level 1, XP 0, fertile; the other is gone.**
  Usually it keeps the input's uuid (seen live: #494 kept `231e146a`); a manual clone before that
  showed a result with a uuid neither input had — and reconcile, which relinks unknown uuids onto
  unlisted rows of the same name/colour/sex (re-issued uuids), pinned it on a newborn twin
  `d-m-d-r`. Names never tell the two rows apart.
- **Code path**: mating and cloning share one routine (`labRun`, `packages/live/src/bridge.ts`;
  `breedRides` / `cloneRides`). The companion's `clone` command `{a, b, aId, bId, color}` is
  confirmed once a read no longer lists both inputs; the ack carries `{listed, result}` (the
  input uuids still listed, and the window's result ride: uuid, name, sex, level, xp,
  parentColourIds).
- **Which row survives** (engine, `cloneSurvivor` in `packages/core/src/cloning.ts`): the uuid the
  read still lists; else the window's uuid when it is an input's; else the input matching the
  result on name, sex, parent colours, then level/XP. The backend applies it **at the ack**
  (`Repo.trackClones`, again on every ingest, once per command — the outcome is written into the
  command's result), before the confirming read is reconciled: survivor takes the uuid, status
  fertile; the consumed row is `gone = 1` **with its uuid cleared** so reconcile can never relink
  it. A uuid already held by a third row is refused (outcome `{error}`; the pair is skipped).
- **Backend run** (`src/Cloning.ts`, `POST/GET /api/cloning`): like the breeding run, one cloning
  at a time while nothing else runs; planner pairs from `assistantPlan.nextStep.clone` through
  `pickClone` (identified, read within 3 min, stérile, not keeper, withdrawn from enclos first).
- **Autopilot** (`src/Cycle.ts`, `cycleNext` in core, `POST/GET /api/cycle`, stored in
  `pipeline_cycle`): raise wave → (wave done, members out) breeding run → cloning run → new raise
  wave (calm/serenity− first) → … A step that achieved nothing is not restarted straight away.
  `POST /api/cycle {"action":"hold","steps":["breed","clone","raise"]}` (default breed+clone;
  `"release"` clears it): what runs keeps running, but the autopilot
  does not start a held step (nor withdraw a breeding's parents); the cycle message shows
  `held: would start the breeding run, first A × B → C (♀)` so the picks can be checked first.
  A failed refuel retries after 1 min (the retry re-reads the bars, so it never pays twice).

### 4j. Inactivity ("Vous êtes en état inactif") — keep-alive (2026-12-15)

- Bridge calls are not player input, and simulated input is dropped while Dofus is in the
  background, so long waits on the enclos sent the character inactive.
- `packages/live/src/keepalive.ts`: the detector is the only listener of
  `UnityEngine.InputSystem.InputManager.m_EventListeners` (CallbackArray: count +8, first delegate
  +16 → `m_target`). Class name obfuscated per build (`esl`, then **`eqq`**): always rediscovered.
  Three `CancellationTokenSource` timers (eqq: +0x50, +0x58, +0x60). Setup = the method storing all
  three with `Task.Delay` 1 200 000 / 1 800 000 ms (eqq.`jzr`); reset = the only parameterless
  method storing exactly two with the same constants (eqq.**`sum`**). Look-alikes (`boi`, `kla`,
  `oka`) store the same two with tiny delays. Found from bytes only (`REX.W 89 /r` [reg+disp] stores,
  imm32 constants); unique or refuse.
- **Never call the detector's other methods**: `Reset()` unsubscribes it (game restart needed);
  another enters the inactive state (popup to click away).
- Companion: reset before a game action when the last one is a minute old (the timers run 20 and
  30 min), and every 5 min while idle; each call checks that both timers were
  recreated. Any failure → no game action until restart (fail closed), reads go on.

### 4k. Purging rows that left the game (2026-12-15)

- `packages/core/src/purge.ts` `purgeable` decides; `Repo.purgeGone` applies. A row is deleted only
  if it is `gone`, not a keeper, its uuid is not in the current read, and either
  - **clone**: a clone ack's `applied.consumedId` names it and it has no uuid left, or
  - **stale**: ≥ 3 whole-herd reads since its `synced_at` and ≥ 1 h old. Whole-herd reads are the
    `bridge` live_events with `complete: true` (`readIsComplete`), logged since this change only.
- Children keep the deleted parent's colour: `grand_a/b = COALESCE(grand, parent colour)`, then
  `parent_*_id = NULL`. The DELETE re-checks `gone = 1`.
- **A whole-herd read covers the stable and the paddocks only**, not certificates in the bag or the
  ridden mount. So "stale" is not proof: stale rows are deleted only on request,
  `POST /api/live/purge {species, dryRun: false, stale: true}`. Without `stale`, only clone rows go.
- `POST /api/live/purge {species, dryRun}` is a dry run unless `dryRun: false`. The backend also
  purges clone-consumed rows by itself, at most hourly, after a whole-herd read, and logs them.
- First run: the 18 clone-consumed rows were deleted (90 → 72 rows, 67 alive = 67 rides). Backup
  before it: `scratchpad/live-prepurge.db` (`VACUUM INTO`; the DB is in WAL mode, so do not copy
  the file). The 5 stale rows (#68 ad-f-a-r, 69 d-m-d-r, 70 p-m-ei-i, 96 i-m-ar-ar, 118 d-f) were
  deleted by the first auto-purge, then restored from that backup (with their children's links)
  once the certificate gap was seen; they wait for the user. Row 154 already pointed at a missing #73.

### 4m. Manual UI removed (2026-12-15)

Everything is automated, so the manual paths are gone: the Assistant tab and the AI chat (with
the AI key, `src/Ai.ts`, `src/crypto.ts`, the `ai`/`@ai-sdk/openai`/`zod` deps), « Élevage auto »,
onboarding/roster/import, drag-and-drop and edits in Enclos/Étable (read-only now; only the keeper
checkbox, `PATCH /api/dragodinde/:id {keeper}`, remains), the routes that recorded births/clones or
moved/edited/deleted rows by hand, manual linking and enclos binding, the LiveBar sync button, and
the packet transport (companion `--proxy`/`--dir`, `proxy.ts`/`replay.ts`/`execute.ts`,
`POST /api/live/events`). Enclos are created and bound from reads only. The core planner
(`assistantPlan`, `recommend`) stays: the autopilot uses it.

Then the web app became one page: the live feed, the herd table folded below it (keeper toggle),
and the succès in a popup (🏆 in the header). Enclos, Étable, Planificateur, Probabilités, Nommage
and the LiveBar pill are gone. The header's settings button for the agent token is « 🔌 Agent ».

2026-12-23, what that had left behind: the store methods of those routes (`recordCross`,
`recordClone`, `importMounts`, `removeDrago`, `removeEnclos`, `moveMany`, `patchMany`, `removeMany`,
`unlinkMountUuid`, `setEnclosGameId`), core `expectations.ts` and `sim.ts` (`scripts/herd-sim.ts`
plays the real herd instead), and the plans of the read-only design (`LIVE_SYNC_*`,
`LIVE_CAPTURE_TODO`, `MULTISPECIES_PLAN`). `addDrago` and `linkMountUuid` stay: the tests seed with
them.

### 4n. Purchase planner (2026-12-16)

`packages/core/src/purchase.ts` (`purchasePlan`), `GET /api/purchase`, header 🛒 Acheter popup.
Plans only the current step: the lowest gen with a colour neither owned nor succès-unlocked. Each
option cuts the recipe tree at a depth (0 = buy the colour, 1 = its parents, … , "sans achat");
above the cut it breeds, at the cut it buys, gen-1 bases are captured. Usable stock goes first;
crosses use `crossOdds` (parents' parents = recipe parents) at the autopilot's parent level (`PARENT_LEVEL` = 39, src/domain.ts: the herd breeds at ~39) without
optimakina; misses and clonage (`freshForUses`) are counted; bought mounts get the sex that pairs
them with their partner. Display only: nothing is bought from code.

### 4o. Planner: sex-aware stock, stall fallback, matched pairs (2026-12-16)

Found with a wave-level Monte Carlo from the live herd to gen 10 complete: the real
`assistantPlan` used for raising, captures and cloning; crosses drawn from `crossOdds` at parent
level 39; one wave ≈ 5 h. With the old planner, 143 of 200 runs froze for good before gen 10.
- `cheptelAccounting` counts stock per sex (`StockMount.sex`). When a recipe the plan still has to
  cross has both parent colours in stock but all of one sex, it holds back copies of the cheaper
  parent until the plan really makes a fresh one (cloning included), and sets
  `sexNeed[colour] = sex`. `usableStock` is the adjusted supply. The required capture carries
  `sex` (shown in 🛒).
- `assistantPlan` raise: a colour gets one mount of the needed sex even when the colour count says
  enough are ripening. The needed sex comes from `sexNeed`, or from the recipe partner's ripening
  mounts being all of one sex (a féconde Prune ♂ does not cover a cross with two Emeraude ♂).
- `recommend`: the aimed colour must be of the cross's target generation. Pairs are chosen with
  a max-weight matching (`matching.ts`, Hungarian) instead of best-first.
- Stall fallback: when no cross passes and nothing is left to clone, raise or capture,
  `assistantPlan` reruns `recommend` with `relaxTop`. That drops the "aimed colour on top" and
  target-generation tests (rationale suffix "(repli : troupeau bloqué)").
- Simulation result, median waves from the herd of 2026-12-16 (29/66), old pairing → new pairing
  (both with the sex and stall fixes): gen 9 complete 31 → 22, gen 10 complete 97 → 63. 199 of
  200 runs finish gen 10. The one left: every remaining pair has bad lineage (Pourpre 1%). The cycle
  then stops with "nothing left", visible in the feed.

### 4l. Live feed page (2026-12-15)

- `GET /api/live/feed?species=` (`src/LiveFeed.ts`): one read-only snapshot. It holds the last
  bridge state as posted (in memory, `rememberBridge` in the ingest), the read history
  (live_event `bridge`), cycle / wave / breeding / cloning status, the latest 80 commands with
  timings and results, the enclos and alive mounts (with level/XP), and the tails of
  `companion.log`, `companion.err.log` and `backend.log` from `DD_LIVE_LOG_DIR`
  (live-stack.ps1 sets it).
- Web: the `📡 Live` tab (`web/src/components/LiveTab.tsx`, hash route `#/live`) polls it every
  2 s. Bars come from the game read (open + surveyed enclos) when present, else the DB.
  Breeding and cloning runs are in memory, so they show nothing after a backend restart.

### 4p. Actions in groups (2026-12-22)

Tested against a small fake game only (`test/fake-game.ts`), not yet live.

- **Jobs**: a lease gives commands that go together (`jobOf`, `src/repo/queue.ts`): moves out of one
  paddock, moves into one, crosses, clonings. The wave queues its moves paddock by paddock.
- **Moves** (`moveRides`): open the paddock once, click 2 rides, then 4, 8, 10 while all land. A miss
  goes back to 1 and the group grows again slower (`rampAfter`). `OnDoubleClick` is a toggle: a ride
  is clicked a second time only after 8 s, with the lists loaded again and still showing it where it
  was. In the log: `⇄ … clicks 2+4+4`.
- **Crosses and clonings** (`labSession`, `breedPairs`, `clonePairs`; they replace `labRun`,
  `breedRides`, `cloneRides`): up to 4 pairs that share no mount (`LAB_GROUP`). The next pair waits
  until the stable shows what came of this one, so a child belongs to one cross only. Anything else
  ends the session, and the later pairs come back as `expired`.
- **`DD_KEEP_LAB_TAB=1`** keeps the tab open between pairs. Off by default: whether the client keeps
  its stable list up to date behind the tab is not known. If it does not, the session goes back to
  handing the window over by itself.
- **No signal found**: the server's preview (600 ms kept between the last ride placed and Validate),
  and a paddock whose list looks the same after a switch (800 ms kept).

## 4e. Engine changes, 2026-12-17

- **Stalled-herd fallback** (`assistant.ts`): when no cross passes the strict "aimed colour on top" test, the relaxed cross list is used even if clones/raises/captures are pending (they only fill the next wave). Before, a pending clone blocked it and uncrossed féconde mounts held the enclos forever. Monte Carlo from the live herd, 60 runs, 120 waves: gen 10 done in 42/60 (was ~1/60), median 66 waves.
- **`optimakinaWhenSexFree`** (opt-in, OFF live): Animakina only on crosses whose aimed colour is still needed as a parent; others get an Optimakina and no sex (`BreedAction.makina`). After the fallback fix the sim shows no gain (gen 10: 39/60, median 70), so it stays off; the companion has no Optimakina equip anyway.
- Sim script: scratchpad `makinasim.ts` (drives the real assistantPlan: one breeding pass re-planned per cross, cloning, raise + captures into 40 slots; level 39).
- Remaining slowness: endgame colours whose whole parent chain ended as sterile single copies (no clone pair), so the plan rebuilds gen 1 → 9. Not fixed yet.

## 5. What the app already does (do not re-derive)

- `packages/protocol` — the colour ids of every species. Its framing, decoders and encoders, their
  fixtures and the raw captures were removed on 2026-12-23 (nothing had used them since the packet
  transport went); §6 keeps what they taught.
- `packages/core` — `reconcile` (game is truth for facts, engine keeps intent, flag-based status,
  succès auto-unlock, parent inference on births, gone-after-2-snapshots). `expectations` (the
  manual checklist) was removed on 2026-12-23.
- Backend — `mount.game_uuid`, `enclos.game_id`, hashed agent token, observation ingest with
  bridge ingest, reconciliation, command queue, live status. Web — live pill, live feed page,
  read-only Enclos/Étable (only the keeper flag is editable), naming, settings.
- `packages/live` — companion, bridge transport only (`--bridge`): reads, leases commands, calls
  the client's methods, verifies, acks.

`npm test` is the gate (129 tests). Typecheck is clean. Nothing in the app knows about the module yet.

---

## 6. Protocol facts worth keeping

- Envelope: `{<channel>: {1: -1, 2: Any{1: "type.ankama.com/<x>", 2: body}}}`. Channel is per message
  class (1 lists, 2 client→server, 3 ticks), **not** per direction.
- Mount record: `1` uuid, `2` empty flag = **stérile** (verified against a screenshot: every flagged
  mount shows "Stérile"; full gauges without the flag is fécond), `4` serenity, `5` xp, `6` name
  (sometimes protobuf-looking — always decode as raw UTF-8), `7` male, `8` gauges `{2: kind, 3: value}`,
  `11` colour id, `12` parents' colours (absent = captured).
- Bar kind **3 = endurance** (verified: ticking it raised the endurance gauge 20/tick, serenity
  untouched). Bar kinds 0 and 5 are the serenity bars. Focus bodies are `{1: position1Based}`.
- Moves are the *details* message: `hrk {2:uuid}` in, `hrk {1:1, 2:uuid}` out; the client answers
  `hux {uuid, 0}` for both. No token, no coordinates — the destination is whichever enclosure is
  open. `ktq`/`ktn` (96-byte decimal blobs) are **not** the move path.
- `hti` trailer is `{1: slot, 2: count}` per enclosure; the snapshot itself has no per-mount location.

---

## 7. Do this next, in order

0. Read path, whole-herd detection, moves (any paddock), bars and renames are done (§4b–§4d).
1. **Feed**: done (§4e) — `fillPaddock`, `planRefuel`, `--refuel`. Next: show the extract stock
   in the app (the XP bar is shown now), and buy/craft alerts when a tier runs short.
2. **Status semantics**: done — the flag is authoritative end to end (`test/sterile.test.ts`).
3. **Breeding / births** arrive as new rides in the read (parents included); nothing to call.
4. ~~Keep the relay in working order as the fallback~~ — removed 2026-12-23.

## 8. Open questions

- Is `bdva(ride, 0)` the canonical "back to stable"? What is `bduu(ride)`?
- Can a call be made while the paddock window is closed (the service instance exists either way —
  `classinfo` shows 1 instance even with the panel shut)? If yes, `paddock` selection no longer
  depends on what the player has open.
- Which paddock id does an enclosure on the map correspond to? (`<dvbn>` keys 1..4 line up with the
  account's four enclosures, but the mapping to map positions is unproven.)
- Does the module survive map changes and long sessions? Watch `%TEMP%\dofus_plugin.log` for VEH lines.

## 9. Traps already paid for

- `call` with `[]` as an argument errors (`unsupported arg []`); use `null`, or `argc` + primitives.
- Null interface arg → client crash (see §3).
- The relay needs `SO_REUSEADDR` on its fixed upstream port, `SO_LINGER 0`, and a Unicode-safe log:
  an arrow in a log line used to kill its accept thread, and a lingering port made the second
  connection fail with `WinError 10048`.
- The client picks a **new server IP every login**; anything pinned to an address breaks on relog.
- A move lands in the *enclosure that is open*, and the panel does not repaint after a call: switch
  the tab or reopen it to see the effect.

## 4f. Optimakina + XP during calm/warm, 2026-12-17

- Odds verified in the mating window (Dorée × Rousse, L39+L39): all six outcomes matched
  `crossOdds` to 0.01%, without and with an Optimakina (+20% → 41.7% → 61.7% target gen).
- `--optimakina` (companion): every cross tries the Optimakinas in the inventory (type 323 without
  effect 4069; effect 3838 = bonus, 3837 = a generation, lowest spent first) until the game flags
  one useful (`m_isPreviewObjectUsefull`); slots are reset between tries; then the Animakina.
  The Optimakina leaves the sex to chance. Untested live until the next breeding run.
- Wave: a lone serenity bar now runs with XP (`DOWN`/`UP` in pipeline.ts): free levels in calm/warm.
- Sim (150 runs, from the live herd, waves to gen 10, median): L39 no makina 82; L45 0/25/50/100/
  150/200/300 Optimakinas → 68/65/67/58/57/55/47. Sweet spot ~100; 300 is the fastest. Spending
  them early beats saving them for gen 9–10 (few crosses there; the bottleneck is mid-tree).

## Restocking fuel (2026-12-22)

When a refuel runs short, the companion goes shopping: `restock.ts` (when, how much, spending file), `supply.ts` (the trip), `market.ts` in `packages/live` (the client's calls), `market.ts` and `spending.ts` in `packages/core` (prices, limits). Off by default: `--restock`, or the switch in the app.

Route: resources (-16,3), every ingredient of every craftable size is read; fuels (-19,1), every size is read, then buy or craft is decided per bar; if a craft wins, back to -16,3 for the ingredients, then the workshop (-20,1); home.

First real trip, 2026-12-22 23:55, step 2, Maturité, `--restock-trial maturite`: 1 × Petit Philtre bought at 3599, kamas and bag checked afterwards. Seen in the game: closing the windows, `faz.wwp` travel, `fci.imr` on the shops and the paddocks, following an item (answers in 0.2 to 0.3 s), `faq.wvj` purchase.

- Unfollowing an item empties its lot list a moment later, which looks like an answer with nothing on sale. `offers` waits 3 s for lots before it says so.
- The first click on the resource shop did nothing, the second one opened it. Probably sent before the journey had ended: `market.ts` now waits for that.
- Not tried in the game yet: a refused purchase, an item with no seller.
- `allowAutoZaap` was on: a journey may pay a zaap, which the spending limits do not count.

Learned from three real trips (2026-12-23), each covered by a test:

- Following an item again empties its lot list for a moment. An empty list only means "none on sale" after 3 s.
- An ingredient may cost up to 5 % of the fuel's average above its own limit (`ingredientSlack`): one flower at 47 against 46.5 had blocked the cheaper craft.
- A craft whose ingredients are all paid for is not judged on price again.
- The workshop is given 15 s to show the ingredients. That the bag reads empty just after it opens is inferred, not seen. A failed craft no longer leads to buying the fuel ready-made.
- First craft in the game: 2026-12-23 01:16, 2 × Gigantesque Philtre de Maturité from ingredients already in the bag, budget 0, 0 kamas spent, whole trip 36 s. Bag 3 → 5, ingredients used up.
- First whole trip that buys then crafts: 2026-12-23 01:22, limits of the trial, 6 ingredients for 9974 kamas, 2 × Gigantesque Philtre de Maturité crafted, home in 79 s. Kamas and bag checked afterwards.
- With the workshop open, the client's bag goes from 680 to 2033 kinds of items (the bank, by the look of it). What is carried after a craft is therefore worked out from the bag read just before, not read there.
- The journal (`trace.ts`): every trip writes each step with its time and duration, every change seen (map, kamas, bag), every price next to its average, every option with its cost or why it is out, and what the client shows when a window or a journey fails. In the app: `logs\companion.log`.
- What a trip brings back (`refillNeed`): one full refill of each of the six bars of every enclos, XP included, less the fuel of the step already carried. Before, it was 12 h of the bars on at that moment: every enclos was in endurance + maturité, so nothing was bought for the phases after. A refill (60000 points at step 2) is about three breeding cycles of a bar. The cost per day uses `cycleShares`, the part of a cycle each bar is on for, for the same reason.
- Each bar has its own step (`FuelSteps`, by bridge bar kind): `--fuel-step 2,2,2,2,2,3`, `fuelSteps` in the desktop config (an older `fuelStep` goes to all six). Refuel, restock, preview and cost all go by it. Measured 2026-12-23: one point of the XP bar is one XP for each mount of the enclos, at 30 a tick above 140000.
- Full trips (12 h, 5 enclos) were only simulated, with the real bag and the prices of trial 6. That showed: 100 purchases a trip was too few and nothing was crafted (now 400, and what is complete is crafted); one ingredient bought whole before the next left them unused when a price climbed (now they grow together); fuel left from another step hid 60000 points until the trip was over (`refillNeed`). A purchase must now save 100 kamas over a bigger lot (`perPurchase`).
- "Ravitailler maintenant" in the Carburant tab: `POST /api/live/restock`, handed once to the companion in the answer to its next read (`src/Restock.ts`, forgotten after 2 min), then `askNow` and the same path as a refuel that runs short. Its preview is `previewTrip`: the trip's own planner at the average prices, posted with them every 30 s while the tab is open (`/api/live/prices?watch=1`), once an hour otherwise.
- One attempt 90 s earlier stopped before leaving: two clicks on the paddock element, no window within 20 s each. The same click opened it within a second on the next run. Cause unknown.

The Carburant tab (`FuelTab.tsx`) shows the cost per day of each step and the average price of every fuel, ready made and crafted; the settings show the cost of the step chosen in one line. `estimateFuel` (core) takes, per bar active right now, the cheapest per point of the step's fuels, bought or crafted, at the game's average prices. The backend asks for the prices in its answer to `/api/live/bridge` (`prices: true`, when it has none or they are an hour old) and the companion posts them to `/api/live/prices`; they are kept in memory (`src/Prices.ts`). Averages can sit well under the real offers: Os de Pékeualak averaged 2995 on 2026-12-23 and the cheapest one on sale was 4599.

### Twins in the mating window (2026-12-23)

After twins, the mating window keeps the second one's name through every later cross with one child. Each of those crosses was read as "not observed in time" and its child got no parents. `labSession` now reads the names left in the window before Validate and counts them as known, and `childrenOf` ignores known names.

Confirmed in the game the same night: crosses #8477 to #8480 and #8490 landed with the old twin's name still in the window, each child with its parents. The 17 children born meanwhile were given theirs from the crosses' payloads, after a backup (`backups/live-before-parents-*.db`).

### Which mounts go into an enclos (2026-12-23)

- An enclos that finishes takes the planner's first ten picks, in its order. From 2026-12-22 19:23 to this change, serenity chose ten out of twenty. A clone keeps the serenity of the mount kept (33 of 33 clonings, 0 to +1574), a newborn starts anywhere from -5000 to +5000, so the cloned generation 1 mounts always looked alike and went in first.
- In calm, every mount is brought to between -100 and -1 (`CALM_NEAR`, `CALM_HIGH`, `calmFix`): the serenity- bar first, for those above, then the serenity+ bar for those below. Each one comes out as it arrives, and once the whole enclos is there they go back in for build. One that overshoots down to -300 is left as it is (`NEAR_DRIFT`). Past calm the old window (-1500, or -1900 before a fix) still holds, so a group already in build is not sent back.

`scripts/herd-sim.ts` plays days of the real herd (a copy of `live.db`) with the real planner and odds. 24 seeds, 14 days, 20 points a tick, colours after 14 days against the serenity choice: planner order +2.3 ± 2.1, generation 2 and up first +2.1 ± 1.7. So the order matters little for the colours; what is short after a few days is mounts, not time in the enclos.

Calm to -100 against the rule before it (down to -1500 allowed), 30 groups of ten each in `wave-game.ts`, at 20 points a tick: serenity+ lasts 0.9 to 1.2 min instead of 2.7 to 12.9. Calm is longer by about as much when mounts start low, so féconde comes at the same time to within 2 min either way (clones 347 against 349 min, five clones and five newborns 394 against 395, newborns 405 against 405, all already in [-1500, 0] 347 against 346). At 30 a tick the same.

### What the herd will give, and when (2026-12-23)

*Prévision* on the first screen. `packages/core/src/forecast.ts` plays the herd's coming weeks: the planner (`assistantPlan`), the cross odds, and the raising of `pipeline.ts` over the game of `wave-game.ts` and the engine of `wave-engine.ts` (both moved from `test/`; `scripts/herd-sim.ts` now shares the planner of `forecast.ts` and gives the same lines as before, seed for seed). `src/Forecast.ts` plays eight games every 6 h for the species the autopilot raises, 8 ms of play then 24 ms of rest, and stores the summary as a `forecast` row of `pipeline_run`.

- Nothing comes into the herd in a game: no capture, no purchase. So a game ends with every colour, or "dry": the cycle has nothing left to raise, cross or clone, which is where the autopilot stops too. What the planner asks to be captured at that point is part of the answer.
- On the herd of 2026-12-23 01:43 (167 muldos, 19 colours of 120): all eight games end dry, after 12 to 26 days (the middle one 16), with 32 to 58 colours more (40), and ask for about 67 captures (Doré 23, Pourpre 15, Ebène 13, Indigo 10, Orchidée 6). No game gets near the 120 colours: what is short is mounts, as `herd-sim.ts` had shown.
- "Nothing to do" from `cycleNext` is not final by itself: for one read, as a wave ends, the planner still counts its mounts as raised and finds no pair. A game is dry once that has lasted 10 minutes of its clock. Checked against games left to run 40 days: seeds 2 and 4 stay idle from the very moment the forecast says (15.71 and 25.84 days).
- Cost: about 20 s of work a game for that herd, 37 ms for the longest step. While the games play, `/api/live/feed` answers in 30 to 50 ms.
- First games in the app: 2026-12-23 03:42 to 03:52, right after it started on this build. Eight games in 572 s, the game read every 5 s all along, the feed answered in 80 to 130 ms. All dry after 9 to 23 days (the middle one 10.6), 32 to 45 colours more (42), captures Doré 22, Pourpre 16, Ebène 12, Indigo 9, Orchidée 5. Run from the sources with the tests beside it, one game had taken six minutes.
- Left out, as in `herd-sim.ts`: twins, riders in love, Optimakinas, a bar that runs dry, parents of another level than the planner's. Not modelled yet: the captures and purchases themselves, which is what a date for all the colours would need.

### Mounts received from another player (2026-12-23)

The game's succès asks for a birth ("Obtenir la naissance de tous les Volkornes de dixième génération", `fr.bin` of the installed client), for generations 2 to 10. Until now the first sight of a colour unlocked it, so a herd given from the top would have been ticked off with nothing born.

- `mount.received` (when it was first seen; 0 for every row from before): set on a mount first seen at generation 2 or higher whose uuid is no child of a confirmed cross. A child read before its cross is confirmed is taken for a received one until then: `linkBreedChildren` clears it and the next read unlocks its colour. It does the same when the confirmation was lost (a `failed` command, both parents stérile, a mount of their two colours first seen since). A cross made by hand in the game is not recognised: tick its colour. Every herd read by a new database counts as received; its succès are ticked by hand.
- `obtainedColours` (`cheptel.ts`) is the one place that says what counts: a received mount is supply but does not obtain its colour. Everything below starts from a received mount, so a herd without one is planned exactly as before.
- `computePlan` `unborn`: a colour held but never born is owed one birth, from two of its own (♂ and ♀, `reborn`) when the plan can spare them, else by its recipe. Two of a colour give it again 42 % of the time at level 39.
- Going down: a miss gives the colour of a parent or a grandparent, one of generation 1 to 9. Received mounts the plan does not cross are raised in the places left, while they can still give a colour missing or in demand (`stillGives`), and are not offered for extraction until then.
- A wave takes the mounts of another species out of its enclos; `placeOthers` follows where they are, so a withdrawal that fails is asked again. Switching species leaves the first one's wave where it was.
- The first mounts of a species turn it on in the settings, or the page would not show it.
- The purchase list still offers to buy the missing colour itself (depth 0), though that alone unlocks nothing: left as it was, since its output for a herd bred here had to stay the same.

Checks:

- `scripts/golden-herd.ts`: everything the planner says of a copy of `live.db`, to compare two versions byte for byte. Against the code before this, on the herd of 2026-12-23 16:55 (166 muldos, 124 dragodindes): identical, as it is, over 40 crosses played on it, and in four forecast games played to their end.
- `scripts/gift-sim.ts`: a received herd played with births only. Volkornes, five enclos at 20 a tick, nothing captured, 116 colours to be born: two of each colour of generations 7 to 10 (130 mounts) give 67, four of each 84 and 85, eight of each 103, 200 at random 82 and 76, four of each with 80 captured generation 1 mounts 102. Then the herd is dry and asks for captures.

### Off the game during the long phases (2026-12-25)

Option *Déconnecter le personnage pendant les longues phases*, off by default. The bars run on the server, so while every enclos is in endurance + maturité or in amour the character is not needed.

- The engine says in its answer to each read what every enclos still waits for (`idle`: `waveIdle` in `packages/core/src/pause.ts`), and only when no command, cross, cloning or repeated failure is open and every mount was read in its enclos. A free enclos that will start with eight or nine mounts gives a date too (`waveFillAt`).
- The companion (`packages/live/src/pause.ts`) dates the return at the end of the first phase to finish. Every bar that is on must hold its step until then: those that would not are filled first, even above their refill level, and what is missing goes through the usual supply trip. A trip put off is waited for up to 45 min. Without fuel to be had, it leaves with the later date the slower bar gives, but never when a bar a phase waits for would run dry. Under 20 min it stays.
- `paused-until` (Unix ms, data folder) is the only shared state. The companion writes it, and deletes it once a read has reached the engine. `watchdog.rs` closes the game on it, starts it at the date and has the window opened again (`reopen.ts`); a return that fails is tried again every 30 min. The engine only reads it, and expects no read until 12 min after the date.
- The game is not closed while its window is in front and the PC was touched in the last 5 min, nor while two clients run. One the player starts during a pause is left alone until they close it.
- Not tried on the real game yet: closing it on a date and coming back hours later.
