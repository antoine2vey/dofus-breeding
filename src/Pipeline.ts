// Backend side of the raising pipeline (packages/core/src/pipeline.ts): what the game last showed
// of each mount, the wave's start and stop, and one step applied as app moves and bar changes
// (which the repo turns into game commands for the companion).
//
// The engine only judges on observed stats: the 30 s sweep projects stats into the database
// without the game's serenity windows, so a projected serenity could pull a mount out of warm
// while the game still has it below 0. Observations are kept in memory: after a restart the
// engine simply waits for the next reads (the companion surveys every paddock each minute).

import {
  assistantPlan,
  BRIDGE_CALIBRATION,
  type BridgeRide,
  type FuelKey,
  type Species,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  type WaveStats,
  type WaveStepResult,
  waveFrom,
  waveStep
} from '@dd/core'
import { Effect } from 'effect'
import { type Mount, PARENT_LEVEL } from './domain.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

interface Seen {
  readonly stats: WaveStats
  readonly at: number
}
const seenByUser = new Map<string, Map<string, Seen>>()
const lastStep = new Map<string, WaveStepResult>()

const statsOf = (r: BridgeRide): WaveStats => {
  const s = { endurance: 0, maturite: 0, amour: 0, serenity: r.serenity }
  for (const g of r.gauges) {
    const key = BRIDGE_CALIBRATION.gauges[g.kind]
    if (key && key !== 'serenity') s[key] = g.value
  }
  return s
}

/** Record what a bridge read showed: every ride it lists, stable and paddocks alike. */
export const observeRides = (rides: ReadonlyArray<BridgeRide>, now = Date.now()) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const seen = seenByUser.get(uid) ?? new Map<string, Seen>()
    seenByUser.set(uid, seen)
    for (const r of rides) seen.set(r.uuid, { stats: statsOf(r), at: now })
  })

/** When a game read last showed this ride (this backend run), or null. */
export const seenAt = (uid: string, uuid: string | null): number | null =>
  (uuid ? seenByUser.get(uid)?.get(uuid)?.at : undefined) ?? null

const toWaveMounts = (uid: string, mounts: ReadonlyArray<Mount>): WaveMount[] => {
  const seen = seenByUser.get(uid)
  return mounts.map((m) => {
    const s = m.gameUuid ? seen?.get(m.gameUuid) : undefined
    return {
      id: m.id,
      name: m.name,
      linked: !!m.gameUuid,
      enclosId: m.enclosId,
      // Never observed: the stored stats, with no read time, so nothing is decided on them.
      stats: s?.stats ?? m.stats,
      syncedAt: s?.at ?? null
    }
  })
}

const context = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const enclos = yield* repo.all
    const herd = (yield* repo.herd).filter((m) => m.species === species)
    const waveEnclos: WaveEnclos[] = enclos.map((e) => ({
      id: e.id,
      bound: Number(e.gameId) > 0,
      focus: [...e.focus] as FuelKey[]
    }))
    return { repo, uid, enclos, herd, waveEnclos, mounts: toWaveMounts(uid, herd) }
  })

/** The planner as the next wave sees it: the bound enclos empty, everything in them back in the
 *  étable, so its raise list (and the captures that fill what that list leaves) cover every slot. */
export const wavePlan = (species: Species, opts: { targetGen?: number; level?: number } = {}) =>
  Effect.gen(function* () {
    const { repo, enclos, herd } = yield* context(species)
    const bound = new Set(enclos.filter((e) => Number(e.gameId) > 0).map((e) => e.id))
    return assistantPlan(species, {
      mounts: herd.map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        sex: m.sex,
        status: m.status,
        keeper: m.keeper,
        // Everything in a bound enclos counts as in the étable: the wave re-picks from scratch.
        enclosId: m.enclosId !== null && bound.has(m.enclosId) ? null : m.enclosId,
        grandparents: [...m.grandparents]
      })),
      // The wave owns the bound enclos: plan as if they were empty, so the picks fill every slot.
      enclos: enclos.map((e) => ({
        id: e.id,
        name: e.name,
        focus: [...e.focus],
        count: Number(e.gameId) > 0 ? 0 : e.mounts.length
      })),
      targetGen: opts.targetGen ?? 10,
      level: opts.level ?? PARENT_LEVEL,
      optimakina: false,
      achievements: yield* repo.getAchievements(species)
    })
  })

/** Start a wave with the planner's picks (its next step's raise list, in its order). */
export const startWave = (species: Species, opts: { targetGen?: number; level?: number } = {}) =>
  Effect.gen(function* () {
    const { repo, uid, waveEnclos, mounts } = yield* context(species)
    const plan = yield* wavePlan(species, opts)
    const pickIds = plan.nextStep.raise.flatMap((r) => r.mountIds)
    const byId = new Map(mounts.map((m) => [m.id, m]))
    const picks = pickIds.map((id) => byId.get(id)).filter((m): m is WaveMount => !!m)
    const wave = waveFrom(picks, waveEnclos, Date.now())
    yield* repo.setWave(species, wave)
    lastStep.delete(`${uid}:${species}`)
    return { wave, picked: picks.length }
  })

export const stopWave = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    yield* repo.setWave(species, null)
    lastStep.delete(`${uid}:${species}`)
  })

/**
 * One step of the running wave, applied: withdrawals first (they free the slots placements use),
 * then placements, then bars. Nothing runs without a wave, once a done wave has let go of its
 * enclos, while the last read left a mount unidentified (`unsure`), or while the game still has
 * wave commands to run (`inFlight`).
 */
export const runWave = (
  species: Species,
  opts: { unsure?: boolean; now?: number; inFlight?: number; stuck?: ReadonlyArray<string> } = {}
) =>
  Effect.gen(function* () {
    const { repo, uid, waveEnclos, mounts } = yield* context(species)
    const wave: Wave | null = yield* repo.getWave(species)
    if (!wave) return null
    const key = `${uid}:${species}`
    if (opts.unsure) {
      const prev = lastStep.get(key)
      if (prev) lastStep.set(key, { ...prev, waiting: 'a mount is not identified yet: holding' })
      return null
    }
    // The DB takes a step's moves and bars as soon as they are queued, before the game has done
    // them. Stepping again before the game confirmed them would decide on that intended state (seen
    // 2026-12-15: build → warm on withdrawals the game never ran, 40 re-placements queued behind
    // them). So nothing new is decided while the game still has wave commands to run.
    const hold = opts.inFlight
      ? `${opts.inFlight} game command(s) still running: holding`
      : opts.stuck?.length
        ? `failed 3 times in 15 min, holding: ${opts.stuck.join(' · ').slice(0, 300)}`
        : undefined
    if (hold) {
      const prev = lastStep.get(key)
      const waiting = hold
      lastStep.set(key, prev ? { ...prev, moves: [], focus: [], waiting } : { wave, moves: [], focus: [], progress: [], waiting, log: [] })
      return null
    }
    const step = waveStep(wave, mounts, waveEnclos, opts.now ?? Date.now())
    // A finished wave keeps stepping only to take its members out (one withdrawal may fail).
    if (wave.phase === 'done' && !step.moves.length && !step.focus.length) return null
    const out = [...step.moves].sort((a, b) => (a.to === null ? 0 : 1) - (b.to === null ? 0 : 1))
    for (const m of out) yield* repo.moveDrago(m.id, m.to)
    for (const f of step.focus) yield* repo.patchEnclos(f.enclosId, { focus: [...f.bars] })
    if (JSON.stringify(step.wave) !== JSON.stringify(wave)) yield* repo.setWave(species, step.wave)
    lastStep.set(key, step)
    for (const l of step.log) yield* Effect.logInfo(`pipeline ${species}: ${l}`)
    if (step.moves.length || step.focus.length)
      yield* Effect.logInfo(
        `pipeline ${species} ${step.wave.phase}: ${step.moves.length} move(s), ${step.focus.length} bar change(s)`
      )
    return step
  })

/** The wave and its last step, for the app. */
export const waveStatus = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const wave = yield* repo.getWave(species)
    const step = lastStep.get(`${uid}:${species}`)
    // The step is only recomputed when no game command is in flight, so while a wave's moves run
    // its enclosIds are the ones from before them: take each member's place from the database.
    const placeOf = new Map((yield* repo.herd).map((m) => [m.id, m.enclosId]))
    return {
      wave,
      progress: (step?.progress ?? []).map((p) => ({ ...p, enclosId: placeOf.get(p.id) ?? null })),
      waiting:
        step?.waiting ??
        (wave && wave.phase !== 'done' && !step
          ? 'waiting for a read from the game (is the breeding window open?)'
          : null),
      lastMoves: step?.moves ?? [],
      lastFocus: step?.focus ?? []
    }
  })
