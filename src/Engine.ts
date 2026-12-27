// The engine: what happens each time the companion posts what it read in the game (POST
// /api/live/bridge). One read is reconciled into the store, then every part of the pipeline takes at
// most one step, in this order:
//
//   reconcile → renames → wave (refill, then moves and bars) → breeding → cloning → autopilot
//
// A part that fails is logged and never stops the others, nor the read from being stored.

import {
  BRIDGE_CALIBRATION,
  type BridgeState,
  bridgeEvents,
  type Deviation,
  holdIntents,
  type LiveCalibration,
  type LiveEvent,
  readIsComplete,
  reconcile,
  resolveColorOf,
  rideOfSpecies,
  SPECIES,
  type Species
} from '@dd/core'
import { colourIdToName } from '@dd/protocol'
import { Effect } from 'effect'
import { breedingStatus, runBreeding } from './Breeding.js'
import { publish } from './Bus.js'
import { cloningStatus, runCloning } from './Cloning.js'
import { cycleStatus, overlaps, runCycle } from './Cycle.js'
import { rememberBridge } from './LiveFeed.js'
import { queueNewColors } from './News.js'
import { besideWave, observeRides, refillWave, runWave, waveWaits } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

const DAY_MS = 24 * 3600_000
/** An intent older than this no longer shields its mount from what the game shows. */
const INTENT_MS = 120_000
/** A failed rename is not asked again for this long. */
const RENAME_REST_MS = 10 * 60_000
/** The same move or bar change failing this often within this long is set aside. */
const STUCK_TIMES = 3
const STUCK_MS = 15 * 60_000

// Last automatic purge (in-memory: a restart purges again at the next whole-herd read).
const PURGE_EVERY_MS = 3600_000
let lastPurge = 0

const stuckBy = new Map<string, ReadonlyArray<string>>()
/** The moves and bar changes set aside because they keep failing (`kind payload`), for the alerts. */
export const stuckNow = (uid: string, species: Species): ReadonlyArray<string> =>
  stuckBy.get(`${uid}:${species}`) ?? []

type Command = Effect.Effect.Success<ReturnType<Repo['listCommands']>>[number]

/** Log a failed part and go on. */
export const guard = <A, E, R>(what: string, self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.catchAllCause((cause) => Effect.as(Effect.logError(`${what} failed`, cause), null))
  )

const openCommands = Effect.gen(function* () {
  const repo = yield* Repo
  return [...(yield* repo.listCommands('pending')), ...(yield* repo.listCommands('sent'))]
})

const uuidOf = (c: Command) => (JSON.parse(c.payload) as { uuid?: string }).uuid

/**
 * Colour ids missing from the static table (a colour bred for the first time: its newborn has no
 * name to decode yet), named from the game's family label ("Dragodinde Turquoise") when that label
 * is exactly one known colour of the species. Without it the first Turquoise stayed unmatched and
 * the breeding run waited on it for good.
 */
const learnColourIds = (species: Species, state: BridgeState): ReadonlyMap<number, string> => {
  const label = SPECIES[species].label
  const out = new Map<number, string>()
  for (const r of state.rides) {
    if (colourIdToName(species, r.colourId) !== undefined || !rideOfSpecies(r, label)) continue
    const name = resolveColorOf(species, r.family.slice(label.length).trim())
    if (name) out.set(r.colourId, name)
  }
  return out
}

/** Fold reconcile events into the store one at a time, refreshing the live state after every
 *  event that changed something (later events must see rows earlier ones created). Shared by the
 *  packet ingest and the bridge ingest so there is exactly one reconcile path. */
const reconcileEvents = (
  species: Species,
  events: ReadonlyArray<LiveEvent>,
  calibration?: LiveCalibration,
  /** Colour ids the static table lacks, named from the game's own family label this read. */
  learned?: ReadonlyMap<number, string>
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const stateNow = Effect.map(repo.liveStateFor(species), (s) =>
      calibration ? { ...s, calibration } : s
    )
    let state = yield* stateNow
    const unmatched: unknown[] = []
    const deviations: Deviation[] = []
    const unmapped: unknown[] = []
    const applied = { patches: 0, created: 0, sterilised: 0 }
    for (const event of events) {
      const res = reconcile(
        state,
        species,
        event,
        Date.now(),
        (id) => colourIdToName(species, id) ?? (id === undefined ? undefined : learned?.get(id))
      )
      unmatched.push(...res.unmatched)
      deviations.push(...res.deviations)
      unmapped.push(...res.unmapped)
      if (res.patches.length) {
        const done = yield* repo.applyLivePatches(species, res.patches)
        applied.patches += done.applied
        applied.created += done.created.length
        applied.sterilised += done.sterilised
        state = yield* stateNow
      }
    }
    // One line per distinct unmapped kind, not one per mount that carried it.
    const distinct = [...new Map(unmapped.map((u) => [JSON.stringify(u), u])).values()]
    return { applied, unmatched, deviations, unmapped: distinct }
  })

/** What the queue still intends: the app's word holds over the read until the game confirms it. */
const intentsOf = (open: ReadonlyArray<Command>) => {
  const moving = new Set<string>()
  const barsOf = new Set<number>()
  const renaming = new Map<string, string>()
  // Only recent ones: with no companion executing, a pending command must not freeze a mount.
  const since = Date.now() - INTENT_MS
  for (const c of open) {
    if (c.created_at < since) continue
    const p = JSON.parse(c.payload) as { uuid?: unknown; paddock?: unknown; name?: unknown }
    if (c.kind === 'move' && typeof p.uuid === 'string') moving.add(p.uuid)
    if (c.kind === 'focus' && typeof p.paddock === 'number') barsOf.add(p.paddock)
    if (c.kind === 'rename' && typeof p.uuid === 'string' && typeof p.name === 'string')
      renaming.set(p.uuid, p.name)
  }
  return { moving, barsOf, renaming }
}

/**
 * A name off the convention is renamed back in the game. The expected name is rebuilt from the facts
 * just stored (the game's own colour, sex and parent colours, plus the app's keeper flag), so a stale
 * row never pushes a wrong name. One rename at a time per mount, and only while renaming is on for
 * the species (the loop itself never needs the names).
 */
const queueRenames = (
  species: Species,
  deviations: ReadonlyArray<Deviation>,
  open: ReadonlyArray<Command>
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const named = deviations.filter((d) => d.field === 'name')
    if (!named.length || !(yield* repo.getSpeciesConfig)[species].rename) return
    const fresh = (yield* repo.liveStateFor(species)).expectedNames
    const busy = new Set(open.filter((c) => c.kind === 'rename').map(uuidOf))
    const failed = new Set(
      (yield* repo.listCommands('failed'))
        .filter((c) => c.kind === 'rename' && c.created_at > Date.now() - RENAME_REST_MS)
        .map((c) => c.payload)
    )
    const renames = named
      .map((d) => ({ uuid: d.uuid, name: fresh[d.uuid], observed: d.observed }))
      .filter(
        (r): r is { uuid: string; name: string; observed: string } =>
          !!r.name && r.name !== r.observed
      )
      .filter((r) => !busy.has(r.uuid))
      .map((r) => ({ kind: 'rename' as const, payload: { uuid: r.uuid, name: r.name } }))
      .filter((c) => !failed.has(JSON.stringify(c.payload)))
    if (renames.length) yield* repo.enqueueCommands(species, renames)
  })

/** The moves and bar changes that keep failing: their mount or enclos is skipped until the failures
 *  age out, while the rest of the wave goes on. */
const stuckCommands = Effect.gen(function* () {
  const repo = yield* Repo
  const recent = Date.now() - STUCK_MS
  const failures = new Map<string, number>()
  for (const c of yield* repo.listCommands('failed')) {
    if (c.kind !== 'move' && c.kind !== 'focus') continue
    if (c.created_at <= recent || c.last_error?.startsWith('expired')) continue
    const key = `${c.kind} ${c.payload}`
    failures.set(key, (failures.get(key) ?? 0) + 1)
  }
  return [...failures].filter(([, n]) => n >= STUCK_TIMES).map(([k]) => k)
})

/**
 * What a breeding or cloning run must wait for. Normally every command: one action at a time, judged
 * on a settled herd; and a wave to its end. When the enclos go on beside the runs (`beside`), not the
 * bars nor the moves of fertile mounts: those are never a parent or a cloning's stérile, so neither
 * can disturb the other. The moves of féconde mounts still hold it: an enclos lets go of its mounts
 * a while before the game has them all out, and a cross would find its parent still inside.
 */
const blocking = (species: Species, open: ReadonlyArray<Command>, beside: boolean) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const wave = yield* repo.getWave(species)
    if (!wave || wave.phase === 'done') return { waveRunning: false, open }
    if (!beside) return { waveRunning: true, open }
    const fertile = new Set(
      (yield* repo.herd).filter((m) => m.status === 'fertile').map((m) => m.gameUuid)
    )
    return {
      waveRunning: false,
      open: open.filter(
        (c) => !(c.kind === 'focus' || (c.kind === 'move' && fertile.has(uuidOf(c) ?? null)))
      )
    }
  })

/** One read from the companion. `pipeline` in the answer: something is running, so the companion
 *  reads the closed paddocks more often. */
export const ingest = (species: Species, state: BridgeState, build: string | null) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const whole = readIsComplete(state)
    const known = (yield* repo.herd).some((m) => m.species === species)

    const open = yield* openCommands
    const intents = intentsOf(open)
    const events = holdIntents(bridgeEvents(state, SPECIES[species].label), intents)
    const result = yield* reconcileEvents(
      species,
      events,
      BRIDGE_CALIBRATION,
      learnColourIds(species, state)
    )
    yield* repo.placeOthers(species, state.rides, intents.moving)
    // The first mounts of a species turn it on in the settings: the page shows only those.
    const config = yield* repo.getSpeciesConfig
    if (!known && result.applied.created && !config[species].enabled)
      yield* repo.setSpeciesConfig({ ...config, [species]: { ...config[species], enabled: true } })
    yield* queueRenames(species, result.deviations, open)
    yield* rememberBridge(species, state)
    yield* observeRides(state.rides)

    // Children get their parents, and a cloning its kept row (normally done at the ack; again here
    // in case that failed), before anything plans on them.
    yield* repo.linkBreedChildren(Date.now() - DAY_MS)
    yield* guard('new colours', queueNewColors(species))
    yield* guard('clone tracking', repo.trackClones(Date.now() - DAY_MS))

    // Moves and bar changes the game has not confirmed yet, of any age: a command stuck in the queue
    // must hold the wave rather than let it decide on what the store only intends.
    const inFlight = open.filter((c) => c.kind === 'move' || c.kind === 'focus').length
    const stuck = yield* stuckCommands
    stuckBy.set(`${uid}:${species}`, stuck)
    const beside = overlaps(yield* cycleStatus(species))
    if (beside) yield* guard('wave refill', refillWave(species))
    yield* guard(
      'pipeline step',
      runWave(species, {
        unsure: result.unmatched.length > 0,
        inFlight,
        stuck,
        refill: beside
      })
    )

    const breeding = yield* breedingStatus(species)
    if (breeding?.on) {
      const recent = yield* repo.breedCommandsSince(species, breeding.startedAt)
      const wait = yield* besideWave(species, blocking(species, yield* openCommands, beside))
      yield* guard('breeding step', besideWave(species, runBreeding(species, { ...wait, recent })))
    }
    const cloning = yield* cloningStatus(species)
    if (cloning?.on) {
      const recent = yield* repo.cloneCommandsSince(cloning.startedAt)
      const breedingOn = !!(yield* breedingStatus(species))?.on
      const wait = yield* besideWave(species, blocking(species, yield* openCommands, beside))
      yield* guard(
        'cloning step',
        besideWave(species, runCloning(species, { ...wait, recent, breedingOn }))
      )
    }
    yield* guard('cycle step', besideWave(species, runCycle(species, (yield* openCommands).length)))

    const wave = yield* repo.getWave(species)
    // A cross or a cloning waits for the next read to go on: ask for it now, not in 5 s.
    const soon = !!(yield* breedingStatus(species))?.on || !!(yield* cloningStatus(species))?.on
    const cycle = yield* cycleStatus(species)
    const pipeline = soon || (!!wave && wave.phase !== 'done') || (!!cycle?.on && !cycle.dry)

    // Nothing runs, waits or keeps failing: the character may log off until an enclos needs it.
    const settled =
      !soon && !stuck.length && !result.unmatched.length && !(yield* openCommands).length
    const idle = settled ? yield* guard('idle check', waveWaits(species, beside)) : null

    yield* repo.recordLiveEvents(build, [
      {
        kind: 'bridge',
        body: JSON.stringify({
          rides: state.rides.length,
          // A whole-herd read: the evidence purgeGone counts before deleting a stale row.
          complete: whole,
          open: state.openPaddock?.index ?? null,
          events: events.map((e) => e.kind)
        })
      }
    ])
    // Purge, at most hourly and only after a whole-herd read: delete gone rows a confirmed cloning
    // consumed. Stale rows wait for POST /api/live/purge {stale: true}.
    if (whole && Date.now() - lastPurge >= PURGE_EVERY_MS) {
      lastPurge = Date.now()
      yield* guard(
        'purge',
        repo
          .purgeGone(species, { dryRun: false })
          .pipe(
            Effect.tap((r) =>
              r.deleted > 0
                ? Effect.logInfo(
                    `purge: deleted ${r.purge.map((p) => `#${p.id} ${p.name ?? ''} (${p.why})`).join(', ')}`
                  )
                : Effect.void
            )
          )
      )
    }
    publish(uid)
    return { ...result, events: events.map((e) => e.kind), pipeline, soon, idle }
  })
