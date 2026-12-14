# Live Game Sync v2 — closed loop, both directions

_Date: 2026-12-14 · Branch: `antoine2vey/live-game-backend-sync` · Supersedes the read-only
`LIVE_SYNC_PLAN.md` / `LIVE_SYNC_HANDOFF.md` (now copied into this branch for continuity)._

## Build status (updated as work lands)

| Milestone | State |
|---|---|
| **M0** `@dd/protocol` (framing, wire, envelope, fingerprints, decoders, colours) | **done** — 26 fixture tests against the real capture |
| **M1a** schema, agent tokens, `/api/live/events`, `reconcile`, `expectations`, command queue | **done** — 22 tests, end-to-end replay verified (`scripts/live-smoke.mjs`) |
| **M1b** web (live pill, badges, unmatched panel, Expected/Done) | not started |
| **M2** agent replay source + verify-and-ack loop | **done (replay)**; WinDivert sniff/NAT not started |
| **M3/M4** writes (rename + move) | move proven twice: crafted frames through a relay, then a direct in-process call (see HANDOFF_NATIVE.md); rename/bar calls still to find |

`@dd/protocol` byte-verified `hti`, `hsp`, `htw`, `htb`, `hux`, `hrk`; the shapes below are the ones
the decoders rely on and are covered by `test/fixtures/live/`. `npm test` is the regression gate.

## 0. What changed versus v1

v1 decided *read-only, no bot*. That decision is now reversed deliberately: **the backend decides
actions and a local module calls the client's own methods to carry them out.** It is a bot, with a
narrow scope: three menu-level actions, no movement, no combat. The observable half of v1 stays (it is
a prerequisite, not a substitute), and the app remains fully usable with the player doing those
clicks — the closed loop is an addition, not a replacement:

```
 engine decides  ──▶  command queue (backend)  ──▶  agent encodes a client→server request
        ▲                                                        │
        │                                                        ▼
 reconcile(events)  ◀──  agent decodes server→client events  ◀──  game server
```

Every command has a **post-condition verified by observation**, not by trusting the send. Every
observation is reconciled into the engine. A mismatch is a *deviation*, logged and re-planned, never
silently applied.

**Definition used below.** *Agent* = local companion process: socket proxy + decoders + encoders +
queue drain. No AI in the loop; the engine (`@dd/core`) is the only planner.

### Decisions taken in this revision (do not relitigate without a reason)

| # | Decision | Consequence |
|---|---|---|
| D1 | **Write transport = in-process native module** (JSON-RPC into the client). A WinDivert relay was built first and stays as fallback. Original wording: **Write transport = WinDivert local NAT proxy.** The game server is a raw EC2 IP (`54.229.21.174:5555`, verified: no PTR/hostname), so no hosts-file redirect. | One elevated process owns the connection. The proxy terminates the game socket on both legs and pumps bytes; injection is a plain `write()` on our server-side leg, so there is no TCP sequence surgery. |
| D2 | **Engine is authoritative for intent; game is authoritative for facts.** | Trust matrix in §2. Names/actions come from the engine; gauges/serenity/fuel/location/existence come from the game. |
| D3 | **Auto-execute with brakes**, not click-per-action. | Global stop, per-action-type toggles, `dryRun`, rate budget, verify-before/after every send. |
| D4 | **First writable milestone = rename + move.** | Lowest blast radius, unblocks convention + raise/return; breed/clone/fuel follow. |
| D5 | **Fingerprint recognition, never obfuscated names.** | `hti`/`hsp`/... reshuffle per patch. Bindings cache per build hash and re-learn. |
| D6 | **No hard deletes from observation.** | Missing mount → `gone?` after N snapshots; the app decides. Extraction is the one action whose *intent* is deletion, so it is a command with a confirmation. |
| D7 | **Injection only outside combat and outside a 1 s client-idle window.** | Mount ops are not combat actions; injecting during a map transition is the main corruption risk. |

## 1. Verified protocol facts (this build, from `dofus.pcapng`)

Re-analysed today, 2026-12-14. Corrections and additions to the v1 handoff in **bold**.

**Envelope** (corrected): `frame = { <channel>: { 1: seq(int64, −1 = none), 2: Any{1: "type.ankama.com/<name>", 2: body} } }`.
The channel is a **per-message-class** field, not a direction: **1** = full lists, **2** = client→server
requests, **3** = enclos ticks. Injection must reuse the channel of the same captured request. `seq` is
−1 on nearly everything (only `ksp`/`mjr`/`htw` carry counters). Frame length is a varint prefix.
`wrapAny()`/`frame()` implement this and round-trip it in tests.

| Type | Dir | Body | Note |
|---|---|---|---|
| `hti` | S→C | `{2: {1: [{1: uuid, 2: record}], 2: [{1: enclosIdx, 2: count}]}}` | Full snapshot. **Wrapper field is 2 here and 1 elsewhere**, so decoders never pin the wrapper number. The enclos array rides in the same message and a mount has **no location field** → §4 step 3 gap. |
| `hsp` | S→C | `{1: {2: {1: uuid, 2: record}, 3: [bar×6], 4: checkedMask}}` | 10 s tick for one mount **plus the whole enclos fuel/focus state**. |
| `htw` | S→C | `{1: {2: {3: [bar×6], 4: checkedMask}}}` | Fuel/focus alone. **The mask lives inside field 2, with the bars.** `bar = {1: kind 0..5, 3: value≤90000}`; mask is a bitfield over **array position** (`0500` = positions 0+2). |
| `htb` | S→C | `[{1: idx 1..6, 2: 0\|1}]` | **New: enclos identity/unlock flags** (4 of 6 enabled). Gives us enclos binding for free. |
| `hux` | S→C | `{1: {1: uuid, 2: dest}}` | Mount moved; `dest 0` = étable (observed). |
| `hrk` | C→S | `{2: uuid}` | Open mount details. **No request id** → requests are uncorrelated, injected ones need no bookkeeping. |
| `hug`, `huk {2:1}`, `mjf`, `huu`, `hrv`, `hto`, `hvp`, `mjm`, `mjl`, `mjr {1:78}`, `ksp {2:1}`, `ixg {1:cell, 3:2472}` | both | small | **Unresolved**; `hug` follows `htb` (maybe "current enclos"). `ksp` repeats ≈1/2 s (keep-alive?). |

Mount record (verified, plus corrections):

| Field | Meaning | Evidence |
|---|---|---|
| `1` | UUID | — |
| `2` | **empty message, flag** | present on 11/11 full-gauge mounts, **absent on 17 other full-gauge mounts** → status discriminator, almost certainly féconde vs stérile. **Not a level copy** (checked). |
| `2.1`… in the record: `1` level, `4` serenity (signed), `5` xp, `6` name, `7` male | | |
| `8[]` | gauges `{1: kind 0..5?, 3: value}` | **`kind` is explicit per entry and the array order is arbitrary**; the empty entry `{}` = kind 0 at value 0. Ticks under a checked bar move serenity by exactly the drain (−20) without touching gauges. So kinds 0 and 5 are the serenity bars. |
| `10[]` | effects `{8:id, 2:value}` | 118/123/125/126/174/178/182 + **2819/2821 (constant on all, probably "mount base") and 3829–3835 (constant-ish, possibly repro metadata)**. Two mounts carry 138. |
| `11` | colour id | — |
| `12` | parents' colours `{1,2}`; **absent ⇒ captured** | 3 parentless = the gen-1 captured mounts. |
| — | **name is sometimes protobuf-parseable** (10 of 68) | decode as raw UTF-8 with a printable fallback, never trust `pb()` success on field 6. |

**Model drift measured today:** the active bar drained **20/tick at 86 440 fuel**, where `bandRate()`
predicts 30 (`>70 000`). Either the bands are shifted or serenity bars have their own table. The
`bandRate` bands are therefore **wrong as a model of the live game** and must be re-derived in
capture 0.2 before any auto-ripening arithmetic is trusted.

**Herd size:** `hti` carried **68 mounts** while the app caps an enclos at 10 (`MAX_MOUNTS`) — the cap
is either Retro folklore or per-species. Capture 0.3 settles it.

## 2. Trust matrix — who wins, field by field

No field is "shared". Each row names one owner and the rule for the other side.

| Field | Owner | Other side behaviour |
|---|---|---|
| `name` | engine (convention) | Player edits in game are accepted, then **re-renamed** by a command; mismatch is logged. |
| `sex`, `color`, `grandparents`, `level`, `xp` | game | Engine never writes them; they are overwritten on every observation. |
| `stats` (endurance/maturité/amour), `serenity` | game | Each observation re-anchors the projection (`ticked_at = observedAt`); projected-vs-observed drift is logged as sim error. |
| `status` | game (f2 flag once 0.1 resolves it) | Until then derived from gauges; a player-induced status change wins. |
| `enclosId` / location | game (`hux`, rosters) | Engine plans placement, game reports reality; a mount found elsewhere is replanned around, not "fixed" blindly. |
| `fuel`, `focus` (checked bars) | game (`htw`/`hsp`) | Commands request changes; verification reads back. |
| existence | game | Missing → `gone?` after N=2 full snapshots; the app confirms. |
| `game_uuid` | game | App links to a row; ambiguity → unmatched queue. |
| `keeper`, target gen, plan/settings, aliases | app | Never echoed to the game (except `K` inside the name). |
| succès | game, auto-applied | First sight of a colour inserts it; never removed. |

## 3. Step-by-step: what exists, what is missing, how it gets automated, how it syncs

Legend — **Exists**: shipped and relevant. **Missing**: the actual gap. **Auto**: the in-game action
path (request to send, verification, risk). **Sync**: the reconcile predicate that closes the step.
Feasibility: 🟢 trivial · 🟡 needs one capture · 🔴 hard/ambiguous.

### Step 1 — Session + enclos binding (prerequisite, no engine step)

- **Exists**: nothing live.
- **Missing**: proxy bring-up, enclos identity mapping (app enclos ⇄ game enclos index), "this is my
  character" binding, per-user agent token.
- **Auto**: start WinDivert redirect, accept the client, keepalive `ksp`, never write on this step.
- **Sync**: `htb` gives the enclos index set (1..6, enabled flags) → creates/links app enclos rows
  with `enclos.game_id`; `hti`'s enclos array gives occupancy. Both consent-free facts. First-time
  binding needs one human confirmation per enclos ("game enclos 2 = app `Enclos 2`?").
- **Risk**: none (read-only). Ambiguity if you own enclos we never created → create, don't guess.

### Step 2 — Herd snapshot + identity (import)

- **Exists**: `POST /api/import`, name decoding (`parseName`), species-scoped colours.
- **Missing**: `mount.game_uuid`, dedupe by UUID, identity confirmation for ambiguous links.
- **Auto**: nothing to send; `hti` on connect is the snapshot.
- **Sync**: match by `game_uuid`; unknown UUID with a decodable name of the active species → insert
  (name, sex, colour, parents' colours, gauges, serenity, level, xp, status). Ambiguous → unmatched
  panel, one click to link/ignore. **Never** key identity on the name (dupes exist).
- **Risk**: v1's "no capture step" assumes a big enough herd; a mount with no field 12 is simply a
  parentless insert. Unmatched mounts that matter block only the crosses naming them.

### Step 3 — Location: étable ⇄ enclos 🟡

- **Exists**: `enclosId` on the mount, `moveDrago`/`moveMany`, drag & drop, per-enclos cap enforced.
- **Missing**: **the snapshot carries no location.** Only `hux` (event-driven) and the per-enclos
  roster/`hsp` stream. And the real cap: the capture shows **68 mounts** while the app caps an enclos
  at 10 → verify before trusting the planner's capacity maths.
- **Auto**: `MountMove {uuid, destination}`; destination encoding for enclos vs étable must come from
  0.3 (`dest 0` = étable observed). Candidate mutation, so no confirmation dialog of our own.
- **Sync**: `hux` → relocate; any `hsp`/roster membership also proves presence. A mount never seen in
  a roster and not moved is in the étable. Missing mount after move → resend once.
- **Risk**: 🟡. Wrong destination string puts a mount in the wrong pen — recoverable by a counter-move
  command. Needs the "which enclos is which" binding from step 1.

### Step 4 — Fuel bars 🟡

- **Exists**: fuel model, `patchEnclos`, tick drain.
- **Missing**: which item feeds which bar, the use-item request shape, the real 6 kinds → 5 `FuelKey`
  map (kind 0/5 = serenity observed; the 6th kind is unidentified), and correct band rates (§1).
- **Auto**: the feed item is an **inventory item use**, so: open/select the enclos, `ObjectUse
  {itemUid, cell/quantity}` — one request per item, slowest action by far. Verify by `htw` delta,
  never by "sent".
- **Sync**: `htw`/`hsp` values overwrite fuel; the projection is re-anchored; drift logged.
- **Risk**: 🟡. Feeding is consumable — overfeeding wastes items. Budget per bar, stop at the target
  band, and cap per sweep. Fallback: never auto-feed below `fuelAutoMin`, just instruct.

### Step 5 — Focus (checked bars) 🟡

- **Exists**: `focus` on the enclos, ≤ 2 enforced, auto-uncheck on completion.
- **Missing**: the check/uncheck request and the mask semantics (bit per **array position**, not per
  kind → the encoder must order bars exactly as the server sent them).
- **Auto**: `EnclosFocus {mask}`. Idempotent and cheap.
- **Sync**: mask in `htw`/`hsp` → focus set. Desired ≠ observed ⇒ resend once, then instruct.
- **Risk**: 🟢/🟡. Only 2 bars may be checked; our ≤ 2 cap matches.

### Step 6 — Ripen (passive) 🟢

- **Exists**: `tickEnclos`, `advanceEnclos`, sweep, Discord ping.
- **Missing**: nothing to automate; only accuracy (bands, and the hsp stream is already the ground
  truth that should replace projection on every tick).
- **Sync**: every `hsp` re-anchors that mount + enclos; on gauges = 20 000 ×3 and status féconde the
  step auto-completes. Drift = measurement of sim quality, logged to a table.
- **Risk**: none. **If the agent dies, ripening continues in game** — the projection keeps working.

### Step 7 — Pair (both féconde M+F into one enclos) 🟡

- **Exists**: `BreedAction` from the arbiter, breed UI, odds preview.
- **Missing**: everything from step 3 (it is moves), plus "both in the same enclos" as a predicate.
- **Auto**: two move commands; the second only after the first is verified (avoid orphaning).
- **Sync**: both UUIDs observed under the same enclos → step done, the breed command unlocks.
- **Risk**: 🟢. Pure composition of step 3.

### Step 8 — Breed 🟡

- **Exists**: `POST /api/breed` → `recordCross` (baby + both parents sterile + evicted, same species,
  féconde-only, keeper-safe, stable-cap aware).
- **Missing**: the breed request (pair + enclos), the newborn's own event shape (v1 assumed
  `MountBorn`; not observed yet), and the role of f2/"féconde".
- **Auto**: `MountBreed {uuidA, uuidB}` — **the one action that must be single-shot**: a duplicate
  breed sterilises the pair for nothing. Guard: in-flight flag, post-verify before any retry.
- **Sync**: a new `hti`/`hsp` UUID whose `12` = the pair's colours, or the pair flipping to sterile, or
  an explicit born event. Insert through the same repo path as `/api/breed` with `parentA/B` = the two
  UUIDs (they are unambiguous here), name from `buildName()`.
- **Risk**: 🟡. Failure mode "bred, but we did not see it" → the snapshot catches it next tick; never
  blind-retry, always reconcile-then-decide.

### Step 9 — Name the newborn 🟡

- **Exists**: `buildName()`, `validateInGame`, grandparents in the name, naming tab.
- **Missing**: the rename request. Note the client edits names in a dialog; after our injected rename
  the **open detail panel may still show the old name** — an accepted cosmetic divergence.
- **Auto**: `MountRename {uuid, name}` with the string validated in-game (≤20, letters/hyphen/space).
- **Sync**: observed name == expected name (exact). Then also for **every** mount outside the
  convention (step 3 of v1's loop) — this is the action that makes the naming convention reliable.
- **Risk**: 🟡. Renaming is reversible and cheap; the only real risk is a name collision, which the
  convention avoids by construction.

### Step 10 — Return stériles to the étable 🟢

- **Exists**: `moveMany`, slot arbitration.
- **Missing**: nothing beyond step 3.
- **Auto**: `MountMove {uuid, 0}` batch.
- **Sync**: `hux` to 0; combined with `htb` occupancy to free slots.
- **Risk**: 🟢.

### Step 11 — Clonage 🟡

- **Exists**: `POST /api/clone` → `recordClone` (2 same-gen steriles → 1 fertile, gauges reset,
  same species, keeper-safe).
- **Missing**: the clonage request, which UUID survives, and whether gauges actually reset in the
  payload.
- **Auto**: `MountClone {uuidKeep, uuidConsumed}`. Single-shot like breed (consuming).
- **Sync**: consumed UUID disappears, survivor becomes fertile with gauges reset.
- **Risk**: 🟡🔴 — consuming. If survivor identity is not in the response, resolve by "the UUID that
  stayed".

### Step 12 — Extraction / sacrifice 🔴

- **Exists**: `extractionCandidates`, `POST /api/extract` (revalidates surplus, steriles first,
  deletes, returns the reward).
- **Missing**: the sacrifice request (and its confirmation step in the UI, if any), reward item id
  and count.
- **Auto**: `MountSacrifice {uuid}` ×N, strictly one at a time with verification. Reward is real
  value → the first cut may **queue only** and never auto-flush.
- **Sync**: UUID disappears from a full snapshot ⇒ deleted + reward applied in the app.
- **Risk**: 🔴 irreversible. Never retry blind; a sacrificed mount must have been seen in the last
  snapshot.

### Step 13 — Recompute 🔁

- **Exists**: `assistantPlan`, `arbiter`.
- **Missing**: recompute-on-deviance with hysteresis, so a wandering player does not cause a command
  storm (damping: one recompute per state revision, not per event).
- **Sync**: any accepted deviation bumps the state revision and drops stale expectations.

### Ordering and parallelism

Expectations are independent; batches complete in any order. Only same-mount and same-pair commands
are serialised (a per-UUID lease). Stale expectations re-ping once and never block.

## 4. Missing backend work (concrete)

1. **Schema** (idempotent, same style as the species migration):
   `mount.game_uuid TEXT UNIQUE per user`, `mount.level`, `mount.xp`, `mount.synced_at`,
   `enclos.game_id TEXT UNIQUE per user`, `enclos.synced_at`,
   `live_token(user_id, token_hash, created_at, last_seen_at, build)`,
   `live_build(build, type, kind)` (learned bindings),
   `live_event(id, user_id, kind, body, observed_at)` (audit + fixtures),
   `live_command(id, user_id, kind, payload, state, attempts, expected, created_at, leased_at)`,
   `live_drift(user_id, mount_uuid, field, projected, observed, at)`.
2. **API**: `POST /api/live/token` (session), `POST /api/live/events` (token, bypasses the Discord
   gate but stays `withUser`-scoped), `GET /api/live/status`, `POST /api/live/commands/lease`,
   `POST /api/live/commands/:id/ack`, `POST /api/live/commands/:id/nack`.
3. **`reconcile(state, events, now) → Patch[]`** in `@dd/core/live.ts` — pure, exhaustive over the
   event union, each patch carrying `reason` + `confidence`. Non-negotiable rules: game facts win,
   app-only fields untouched, identity by `game_uuid`, ambiguity never auto-linked, births reuse the
   `recordCross` semantics, removals flag first.
4. **`expectationsFor(nextStep, state)`** in `@dd/core/expectations.ts` — pure predicate per step, with
   `expiresAt`. One step ⇒ one or more expectations, each with the command that satisfies it.
5. **Command executor** (backend side): lease (single writer per user), pre-check against fresh state,
   send, verify, backoff, per-kind rate budget, `dryRun`.
6. **Deviation + drift storage** so sim constants can be corrected from real numbers.
7. **Schema guards**: unknown UUID arriving with a `keeper` colour, cap exceeded, species mismatch,
   pair already sterile → nack with a reason string.

## 5. Missing agent work (concrete)

1. `packages/live` with a **pluggable transport**: `file` (replay a `.pcapng`), `windivert` (real).
   Same decoder path, so tests and live share one code path.
2. WinDivert redirect (admin, one UAC): filter the flow for `tcp and (dstPort == 5555 or srcPort ==
   5555)` for the Dofus process, dest-NAT to `127.0.0.1:5555`, restore src NAT on the way back
   (full userland NAT: both directions, sequence passthrough, checksum offload off for rewritten
   packets).
3. Fail-open discipline on the data path: no sync disk I/O, no parsing that can throw into the relay,
   bounded write queue; a crash costs one relog, never a corrupt session.
4. Encoders with **golden fixtures**: every encoder's bytes must byte-equal the captured player
   request modulo the UUID.
5. Injection gate: client idle ≥ 1 s, not in combat, no same-kind command in flight, one write per
   400–1200 ms (jittered).
6. Resync on reconnect: re-read `hti`/`htb`, drop the stale queue, tell the backend.
7. Config: backend URL, token, per-kind enable flags, `dryRun`, budget.
8. Privacy: only mount/enclos/succès events leave the PC; never chat, never raw packets.

## 6. Capture plan (you record, I decode) — the blocking input

Each is ~20 s, one action, `capture-dofus.ps1`, then note what the UI showed. Existing fixtures were
taken at `%USERPROFILE%\dofus-capture\dofus.pcapng`; new ones go into `test/fixtures/live/` stripped of
chat.

| # | Do exactly this | Unblocks |
|---|---|---|
| 0.1a | Open details of **one stérile**, close | f2 disambiguation (stérile side) |
| 0.1b | Open details of **one féconde** | f2 disambiguation (féconde side) |
| 0.2 | One enclos, **one** non-serenity bar checked, 3 ticks | gauge kind → stat, 6th bar meaning, **band rates** |
| 0.3 | Move étable → enclos → étable | destination encoding, roster scope, the real enclos cap |
| 0.4 | Rename one mount twice | rename request + confirmation |
| 0.5 | Breed a féconde pair | breed request + born event |
| 0.6 | Clone two same-gen stériles | clone request, survivor semantics |
| 0.7 | Sacrifice one surplus mount | sacrifice request + reward |
| 0.8 | Fill one bar (one item), toggle one check | item use + focus request |
| 0.9 | Fresh login to the étable screen | initial sequence, proxy bring-up |
| 0.10 | Muldo/volkorne details if owned | species field |

Every capture becomes a golden fixture and a regression test. **Nothing gets written to the game
before 0.4 and 0.3 are decoded and byte-matched.**

## 7. Delivery order

| M | Content | Writable? |
|---|---|---|
| **M0** | `packages/protocol`: framing, wire, envelope, fingerprints, decoders, colours, fixture suite from today's capture. | no |
| **M1** | Backend: schema, token, `/api/live/events`, `reconcile`, expectations, status. Web: live pill, sync badges, unmatched panel, Expected/Done checklist. | no |
| **M2** | `packages/live` replay agent + fail-open proxy in **sniff** mode (WinDivert RECV_ONLY, no NAT). | no |
| **M3** | WinDivert NAT redirect + injection plumbing + `dryRun` encoders for rename and move. | yes (dry) |
| **M4** | Rename + move live, gated, budgeted. | yes |
| **M5** | 0.5/0.6/0.8 → breed, clone, fuel, focus. | yes |
| **M6** | 0.7 → extraction queue, reward accounting. | yes |

M0–M2 make the app already self-updating and fully useful with the player acting by hand: the closed
loop degrades to v1 gracefully, and every later milestone is additive.

## 8. Risks and brakes

- **ToS**: injecting requests is what Dofus tooling has always done; no official support. Brakes:
  mount ops only, human-ish jitter, low budget, never in combat, verify-before-send, global stop.
- **Proxy crash = disconnect.** Accepted; the data path is kept dumb and the queue is disk-backed so
  nothing is lost.
- **Patch day**: fingerprints keep working until a real structural change; on an unknown build the
  agent reports "protocol changed" and stops writing rather than sending garbage.
- **Double writers** (you acting while the queue drains): per-mount lease + reconcile-then-decide;
  deviations are logged, not fought.
- **Overfeeding / duplicate breeding**: budget capsule per enclos and single-shot guards.
- **Ban-shaped mistakes**: never send while a login/map transition is in flight; if `hti` did not
  arrive, the session is not ready.

## 9. Open questions

1. Does the enclose cap really stay 10, or was 68 mounts in `hti` a different scope? (0.3)
2. What are `hug`, `huk`, `mjr`, the 6th bar kind, effect 138, and 3829–3835? (0.1/0.2/0.10)
3. Is field `2.2` strictly "féconde", or "fertilised/confirmed"? (0.1a/b)
4. One character per user or several? Enclos identity is per character, so this decides the schema
   keys.
5. Sacrifices: auto-flush or queue-only by default?
