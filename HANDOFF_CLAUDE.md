# Handoff for a Claude session — game ⇄ engine bridge

_2026-12-14 · branch `antoine2vey/live-game-backend-native` (forked from `-sync` at `b8e46cb`) · main `a557b44`_

Read §1–§2 before writing anything, then §3 onward for state.

---

## 1. What this is (be straight about it)

Three calls are enough to let the engine rename a mount, move it between the stable and an enclosure,
and tick a gauge — by invoking the client's own methods, never by emulating packets and never through
a second session.

The risk worth stating: Dofus is shared, its breeding feeds a player economy, and reaching into a live
client carries real account risk.

What it does not do: **move, fight, follow a routine.** Only menu-level actions, at human pace, and
only when the engine decides. The app does not play.

Two layers, and it is fair to treat them separately:

| layer | what it is | who carries it out |
|---|---|---|
| **manual loop** (works today) | planner says "rename this to `x`", "move this into enclosure 2", "feed Love" | the player |
| **calls layer** (proven, deferrable) | the same steps invoked through the client's methods | code |

With the calls layer the app carries out those three steps itself; without it, it is still a complete
assistant that tells you what to click. Say that much and no more.

Naming for the pieces, as a convention only:

- **companion** — the local helper process.
- **bridge / module** — the in-process DLL and its local RPC door.
- **call** — invoking one of the client's own methods.
- **relay** — the packet-level fallback.

Until the calls layer is hooked in, describe the project as *"a breeding planner with a local bridge
that reads state; the actions themselves are clicks the player still makes."*

---

## 2. What is already true (so nobody oversells or undersells)

Built and tested: the planner, the reconciliation from live state, the HTTP backend, the UI, a
protocol package that decodes the game's own messages, and a companion that drives the game through the bridge
(the replay/proxy transport was removed 2026-12-15).

Proven by hand against the client (not yet wired into the app):

- moving a mount: `ffy.bdva [rideId, paddockId]` in, `ffy.bdva [rideId, 0]` back out;
- renaming a mount: `RideRenameUi Init <name>` then `Validate`, on the open dialog.

Wired (read-only, 2026-12-14): the companion reads the herd and the open enclosure from the bridge
(`dd-live --bridge`) and the app ingests it (`POST /api/live/bridge`): mounts, stérile flag, gauges,
location, enclos tabs, fuel and checked bars. Details in `HANDOFF_NATIVE.md` §4b.

Not done: nothing in the app *calls* the client; the rename dialog has to be opened by a person;
gauges/feeding have no call yet; the planner's checklist is functional but terse.

---

## 3. Ground truth: where everything is

- Repo: worktrees under `C:\Users\antoi\orca\workspaces\dofus-breeding\` (`nereid` = `-sync`,
  `cuttlefish` = `-native`). Built bridge artifacts live in `nereid\packages\bridge\target\release`.
- Bridge → app: `DD_LIVE_TOKEN=… DD_LIVE_BACKEND=… node packages/live/dist/cli.js --bridge`
  (build with `npm run live:build`); `--bridge --print` needs no backend.
- Local UI without Discord: insert a `live_token` row (sha256 of the token) for a user id in the
  dev DB, run the backend, then `DEV_BEARER=<token> BACKEND_URL=http://localhost:3000 vite` in
  `web/` — the dev proxy signs `/api` with the token and `/api/me` answers for it.
- Bridge source: `packages/bridge` (Rust workspace, `host/` + `plugin/`); artifacts in
  `packages/bridge/target/release/` (`dofus-host.exe`, `dofus_plugin.dll`).
- Toolchain: `rustup` + `stable-x86_64-pc-windows-gnu`, MinGW at `C:\tools\winlibs\mingw64\bin`.
  Both on PATH to build:

```powershell
$env:PATH = "C:\tools\winlibs\mingw64\bin;$env:USERPROFILE\.cargo\bin;$env:PATH"
cd packages\bridge; cargo build --release
```

- Lifecycle: loaded **after** the client is running, lost when it closes. One load per launch:
  `packages\bridge\target\release\dofus-host.exe inject`, then `ping` (`refused` = not loaded →
  ask for a relaunch and load again). Log: `%TEMP%\dofus_plugin.log` — read it first when something
  vanishes.
- RPC: line JSON on `127.0.0.1:47777`, one command per connection; `probe.py` is a reference client.
  Commands: `classsearch`, `classinfo`, `methodinfo`, `objdump`, `call`, `enumvalues`.

### Two constraints that shape every call

1. `call` takes integers, booleans, strings, null and object pointers (`{"obj": "0x…"}`, verified).
   Use real objects read with `objdump`, never a guessed address.
2. A `null` into a method that dereferences it **kills the client** (done to `ConsumeDrag`; AV reading
   `0x135`). Wrong names are cheap; wrong nulls are not.

Calls run on the game's main thread behind a panic guard returning `{"ok": false, …}`.

---

## 4. Confirmed calls (only if the calls layer is in scope)

**Correction (2026-12-14):** the `bdva` "move" below is a local counter (`dict[a] += b`), not a
move — see `HANDOFF_NATIVE.md` §4c. The verified move is
`BreedingLine.OnDoubleClick(mj)` on `PaddockUi.m_stable` (into the open paddock) or
`PaddockUi.paddock` (back to the étable) with the ride object as `{"obj": …}`. It is wired: an app
move of a linked mount queues a game move, and `dd-live --bridge --execute` performs and verifies it
(`HANDOFF_NATIVE.md` §4c). Since then bars (`OnGaugeClicked`) and renames (`RideRenameUi`) are wired
the same way, moves work between any paddocks, and whole-herd reads flag mounts that left the game
— the full table is `HANDOFF_NATIVE.md` §4d.

Move (superseded) — `Core.UILogic.Breeding.PaddockUi`, field `m_breedingService` (type `ffy`):

```
call ffy bdva [rideId, paddockId] argc 2     → into that enclosure
call ffy bdva [rideId, 0]         argc 2     → back to the stable
```

Ride ids: `objdump klass Core.UILogic.Breeding.PaddockUi depth 3`, follow `<dvbp>` to `_items`
(`Int32[]`); `paddockId` runs 1..4. `<dvbn>` / `<dvbq>` exist but are noisy. Enclosure selection
without opening a tab: `PaddockUi.OnPaddockSelected(int)`.

Rename — `Core.UILogic.Breeding.RideRenameUi` (dialog instance carries `m_rideId` = the mount uuid):

```
call Core.UILogic.Breeding.RideRenameUi Init <name> this=<dialog> argc 1 sig ["System.String"]
call Core.UILogic.Breeding.RideRenameUi Validate     this=<dialog> argc 0
```

Verified twice on a live mount. Opening the dialog for a given uuid is still missing.

---

## 5. The manual loop — do this work first, calls or not

This is the part that matters even if the calls layer is never used, and it is all ordinary code.

1. **[done 2026-12-14]** **Stérile comes from the record flag, end to end.** The hole was in
   `live.ts` `statusFrom`: remembered full gauges promoted a stérile mount when a record came without
   gauges. Fixed (a gauge-less record keeps the previous status), plus the legacy `fertile` column
   drift on move-only patches. `test/sterile.test.ts` covers tick, projection, sweep and a partial
   record end to end. Original brief: The flag is the stérile marker (screenshot
   verified: every flagged mount reads "Stérile"; full gauges without it is fécond). Today
   `packages/core/live.ts` honours it, but the app can still re-derive "féconde" from maxed gauges
   (`reproStatus` in `src/domain.ts`, the tick/projection path, and anywhere the UI recomputes
   status). A sterile mount holds 20 000 gauges forever, so any gauge-derived promotion is a bug:
   find every such place and make the flag authoritative. Cover it with a test that a flagged mount
   with full gauges stays sterile through a tick and a projection.
2. **[started]** `expectations.ts` has `ChecklistStep`/`ChecklistGroup` and `feedPlan` (a pen's
   neediest stats, two checked at a time, fuel needed = largest deficit); `expectationsFor` does not
   build the groups yet and the UI is untouched. Also fixed: `KIND_OF` had endurance on bar 2 —
   checkers now read bar kinds from the calibration. **[obsolete: the Assistant tab was removed 2026-12-15, everything is automated]** Sharpen the "to do in game" list (fed by
   `expectations`): exact mount names rather than ids, the target enclosure named, which gauge to
   feed and to what level, ordered so it reads as a click sequence, and grouped per enclosure.
   Same information, no scrolling back to work out what a row meant.
3. **Reconcile / expectations edge cases** in `packages/core`: partial records, a mount leaving
   during a batch, a stray rename, a birth we did not expect, two candidates for a parent, a
   snapshot that shrinks, and "the player did it a minute later than we asked" — so the engine
   notices a manual action landed and drops the stale step without help.
4. Planner, backend, UI: normal product work on top of the above.

## 6. If the calls layer is in scope, after §5

Companion transport over JSON-RPC (same lease → call → verify → ack loop as the existing replay and
relay transports; keep per-kind brakes, the inter-call gap, and the pause while the player acts);
then the missing pieces — opening the rename dialog for a uuid, the gauge/feed call (start at
`PaddockUi.OnGaugeClicked`, `PaddockGauge`, and the service methods taking a `PaddockGauge`) — all
preferring primitive-only signatures.

## 7. State facts worth keeping

- Mount record: `1` uuid, `2` empty flag = stérile, `4` serenity, `5` xp, `6` name (sometimes
  protobuf-looking — decode as raw UTF-8), `7` male, `8` gauges `{2: kind, 3: value}`, `11` colour id,
  `12` parents (absent = captured).
- Bar kind **3 = endurance** (verified: its gauge climbs 20/tick, serenity untouched). Kinds 0 and 5
  are the serenity bars. Focus bodies are `{1: position1Based}`.
- Gauge kinds: 0 = amour, 1 = maturité, 2 = endurance (client `RideGaugesData` serenity windows,
  anchored on the verified endurance). Ride colour ids = protocol colour ids.
- Wire envelope: `{channel: {1: -1, 2: Any{1: "type.ankama.com/<x>", 2: body}}}`; channel is per
  message class (1 lists, 2 client→server, 3 ticks), never per direction.
- `npm test` is the gate (142 passing, 1 skipped). Fixtures are pinned binary in `.gitattributes`.
  `@dd/core` resolves to its `dist`: run `npm run core:build` (or `live:build`) after editing core,
  or tests silently run the old code.

## 8. Traps already paid for

- `call` with `[]` errors (`unsupported arg []`); pass `null` or primitives.
- Null interface argument → client crash (§3).
- The client takes a **new server IP every login**; anything pinned to an address breaks on relog.
- A move lands in the enclosure that is *open* and the panel does not repaint afterwards; injected
  `OnPaddockSelected` is the way round opening a tab.
- A demo backend started with `npx tsx` survives stopping its shell on Windows; check the port's
  owner (`netstat -ano`) before restarting.
- The relay fallback needs `SO_REUSEADDR`, `SO_LINGER 0` and Unicode-safe logging, and it swallows
  packets while its process is dead.
- A client patch renames every obfuscated name (2026-12-15: ride fields `dfjm…`→`bllk…`, see
  HANDOFF_NATIVE §4g). Update `LAYOUT` in `packages/live/src/bridge.ts` by reading live objects; a
  bulk `classinfo`/`methodinfo` sweep over thousands of classes crashed the client. Find renamed
  methods read-only from a known unobfuscated callee (scan `E8` call sites, resolve the globals).
- Nobody acts in the game by hand, not even to test: only the companion's code does. Read-only
  probes (objdump/readmem/methodinfo) are fine. The companion re-injects and expires stale
  commands by itself (HANDOFF_NATIVE §4f-bis).
- A UI class can have more than one live instance with a native object: pick the one wired to
  the window on screen (e.g. `MatingUi.m_breedingUi` = the live `BreedingUi`), never just the
  first `liveInstance` (HANDOFF_NATIVE §4h).
- A cloning leaves one ride under the same name (and sometimes a new uuid): never track it by
  name. The kept row is decided by the engine from the companion's ack and applied before the
  next read is reconciled; the consumed row loses its uuid so the re-issued-uuid relink can't
  bring it back (HANDOFF_NATIVE §4i).
- The idle detector (`InputManager.m_EventListeners` target, obfuscated class) is reset only through
  the method keepalive.ts identifies from bytes; calling its other methods to see what they do
  breaks the session (`Reset()` unsubscribes it) or shows the inactive popup (HANDOFF_NATIVE §4j).
- Gone rows are deleted automatically only when a confirmed cloning consumed them. "Missing from
  whole-herd reads" is not proof (certificates and the ridden mount are not read), so stale rows
  need `stale: true` and the user's word. Back up with `VACUUM INTO`, not a file copy (WAL)
  (HANDOFF_NATIVE §4k).
- The raising wave keeps mounts in place after calm and holds while its game commands are in
  flight (HANDOFF_NATIVE §4f).

---

## 9. Paste-ready prompts

Resume, calls layer out of scope:

> Read `HANDOFF_CLAUDE.md`. Work §5 in order, starting with the stérile flag. The three calls in §4
> are proven but not wired into the app — leave them alone unless I ask. Report what you changed and
> the tests you added.

Resume, calls layer in scope:

> Read `HANDOFF_CLAUDE.md`. §5 first, then §6. The bridge is loaded and `ping` answers. Report every
> call you make with its `ok` result; stop and ask before any call that passes `null`.

When something breaks: `%TEMP%\dofus_plugin.log`, `ping`, then the last call. A client that
disappeared almost always means a bad `null`, not a bad name.
- **A refuel "short of extracts" can be a panel we could not read** (2026-12-16): just before a
  client freeze the breeding inventory panel listed one mount item and no extract, and enclos 2/3
  rested 60 min on a false shortage. Zero extract stacks now means unreadable (retry in 3 min), and
  a game restart clears the rest timers. Read-only probes of that panel ran just before the freeze:
  do not probe the inventory panel (StorageUI and its dictionaries) by hand.
- **The companion's ride lookup caches object address → uuid** (`locate`, packages/live/src/bridge.ts).
  The client reuses addresses after a collection, so a stale entry hid a ride sitting in the open
  paddock and its move failed "not in the stable nor the open paddock" until restart (2026-12-16,
  p-m-i-p). Cached addresses are now re-read before giving up.
