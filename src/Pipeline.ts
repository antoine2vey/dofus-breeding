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
  cheptelAccounting,
  type FuelKey,
  genOf,
  PHASE_FR,
  type PhaseSample,
  phaseLeft,
  type Species,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  type WaveStats,
  type WaveStepResult,
  waveEta,
  waveFrom,
  waveJoin,
  waveReserve,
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
/** How far the wave's furthest member was from the end of its phase, over that phase (waveEta). */
const samples = new Map<string, { phaseAt: number; list: PhaseSample[] }>()
const SAMPLE_EVERY_MS = 60_000
const SAMPLES_MAX = 30

const sample = (key: string, wave: Wave, mounts: ReadonlyArray<WaveMount>, now: number) => {
  const prev = samples.get(key)
  const list = prev?.phaseAt === wave.phaseAt ? prev.list : []
  const members = new Set(wave.mountIds)
  const read = mounts.filter((m) => members.has(m.id) && m.syncedAt !== null)
  if (read.length < members.size || !read.length) return
  if (list.length && now - list[list.length - 1]!.at < SAMPLE_EVERY_MS) return
  const left = Math.max(...read.map((m) => phaseLeft(wave.phase, m.stats)))
  samples.set(key, {
    phaseAt: wave.phaseAt,
    list: [...list, { at: now, left }].slice(-SAMPLES_MAX)
  })
}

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

/**
 * Riders for a running wave, best first: féconde mounts in the étable that are not in the wave,
 * then fertile ones (the parents of later waves, still at level 1 when they hatch), and the riders
 * already in place. Only colours the plan still breeds from: first as many copies as it uses, then
 * the spares (a lost cross needs one), highest generation first. A colour the plan never crosses
 * again gains nothing from levels: every gen 10 (the Succès counts at birth), and the gen 4–8
 * colours whose children are all made (2026-12-20: two gen 10s took XP slots in Enclos 5).
 * They take the free slots (before love only an enclos no member uses) for the XP bar, so the
 * crosses get higher-level parents (+0.15% target-generation odds per parent level). 2026-12-20:
 * a 32-mount wave left Enclos 5 empty for its 3 h before love, with 62 level-1 fertiles waiting.
 */
export const riderCandidates = (
  species: Species,
  herd: ReadonlyArray<Mount>,
  wave: Wave,
  achievements: ReadonlyArray<string>
): number[] => {
  const members = new Set(wave.mountIds)
  const acc = cheptelAccounting(species, {
    mounts: herd.map((m) => ({ color: m.color, status: m.status, keeper: m.keeper, sex: m.sex })),
    achievements,
    targetGen: 10,
    level: PARENT_LEVEL,
    optima: false
  })
  const uses = (c: string) => Math.ceil(acc.plan.consumed[c] ?? 0)
  const taken: Record<string, number> = {}
  const riding = new Set(wave.riders ?? [])
  const ranked = (status: Mount['status']) => {
    const free = herd
      .filter(
        (m) =>
          m.status === status &&
          !m.keeper &&
          !m.gone &&
          !!m.gameUuid &&
          !members.has(m.id) &&
          (m.enclosId === null || riding.has(m.id)) &&
          !!m.color &&
          uses(m.color) > 0
      )
      .sort((a, b) => genOf(species, b.color) - genOf(species, a.color) || a.id - b.id)
    const planned = free.filter((m) => {
      if (uses(m.color) <= 0) return false
      taken[m.color] = (taken[m.color] ?? 0) + 1
      return taken[m.color]! <= uses(m.color)
    })
    const first = new Set(planned.map((m) => m.id))
    return [...planned, ...free.filter((m) => !first.has(m.id))]
  }
  return [...ranked('feconde'), ...ranked('fertile')].map((m) => m.id)
}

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

type Plan = Effect.Effect.Success<ReturnType<typeof wavePlan>>

/** The mounts the planner wants raised, in its order. */
const raisePicks = (plan: Plan, mounts: ReadonlyArray<WaveMount>): WaveMount[] => {
  const byId = new Map(mounts.map((m) => [m.id, m]))
  return plan.nextStep.raise.flatMap((r) => r.mountIds.flatMap((id) => byId.get(id) ?? []))
}

/** Slots to keep for what the crosses and clonings left will bring (a mount crosses once). */
const reserveOf = (plan: Plan): number => {
  const parents = new Set(plan.nextStep.breed.flatMap((b) => [b.aId, b.bId]))
  return waveReserve(Math.floor(parents.size / 2), plan.nextStep.clone.length)
}

/** Start a wave with the planner's picks. `open`: crosses and clonings are left to make, so it keeps
 *  slots for what they bring and takes it in as it comes (joinWave). */
export const startWave = (
  species: Species,
  opts: { targetGen?: number; level?: number; open?: boolean } = {}
) =>
  Effect.gen(function* () {
    const { repo, uid, waveEnclos, mounts } = yield* context(species)
    const plan = yield* wavePlan(species, opts)
    const picks = raisePicks(plan, mounts)
    const wave = waveFrom(picks, waveEnclos, Date.now(), opts.open ? reserveOf(plan) : undefined)
    yield* repo.setWave(species, wave)
    lastStep.delete(`${uid}:${species}`)
    return { wave, picked: opts.open ? wave.mountIds.length : picks.length }
  })

/** Let an open wave take in the newborns and clones that came, and, as fewer are left to come, the
 *  other mounts the planner wants raised. */
export const joinWave = (species: Species) =>
  Effect.gen(function* () {
    const { repo, waveEnclos, mounts } = yield* context(species)
    const wave = yield* repo.getWave(species)
    if (!wave?.open || wave.phase !== 'calm') return 0
    const plan = yield* wavePlan(species)
    const next = waveJoin(wave, raisePicks(plan, mounts), waveEnclos, reserveOf(plan))
    const joined = next.mountIds.length - wave.mountIds.length
    if (joined) {
      yield* repo.setWave(species, next)
      yield* Effect.logInfo(
        `pipeline ${species}: ${joined} mount(s) join the open wave (${next.mountIds.length})`
      )
    }
    return joined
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
 * wave commands to run (`inFlight`). A mount or enclos whose command keeps failing (`stuck`) is
 * skipped, not the whole wave.
 */
export const runWave = (
  species: Species,
  opts: { unsure?: boolean; now?: number; inFlight?: number; stuck?: ReadonlyArray<string> } = {}
) =>
  Effect.gen(function* () {
    const { repo, uid, enclos, waveEnclos, mounts, herd } = yield* context(species)
    const wave: Wave | null = yield* repo.getWave(species)
    if (!wave) return null
    const key = `${uid}:${species}`
    sample(key, wave, mounts, opts.now ?? Date.now())
    if (opts.unsure) {
      const prev = lastStep.get(key)
      if (prev) lastStep.set(key, { ...prev, waiting: "une monture n'est pas encore identifiée" })
      return null
    }
    // The DB takes a step's moves and bars as soon as they are queued, before the game has done
    // them. Stepping again before the game confirmed them would decide on that intended state (seen
    // 2026-12-15: build → warm on withdrawals the game never ran, 40 re-placements queued behind
    // them). So nothing new is decided while the game still has wave commands to run.
    const hold = opts.inFlight
      ? `${opts.inFlight} action(s) encore en cours dans le jeu`
      : undefined
    if (hold) {
      const prev = lastStep.get(key)
      const waiting = hold
      lastStep.set(
        key,
        prev
          ? { ...prev, moves: [], focus: [], waiting }
          : { wave, moves: [], focus: [], progress: [], waiting, log: [] }
      )
      return null
    }
    // Riders ride until the wave is done (waveStep decides where).
    const riders =
      wave.phase === 'love'
        ? riderCandidates(species, herd, wave, yield* repo.getAchievements(species))
        : undefined
    // A move or bar change that failed 3 times in 15 min is not asked again until those failures
    // age out, but only its mount or enclos waits: the rest of the wave goes on. (2026-12-20 the
    // whole wave held 15 min on one mount removed by hand, and calm mounts kept their serenity−
    // bar down to −3000 with nobody withdrawn.)
    const { frozen, frozenPaddocks } = stuckTargets(opts.stuck ?? [], herd)
    const step0 = waveStep(wave, mounts, waveEnclos, opts.now ?? Date.now(), {
      ...(riders ? { riders } : {}),
      frozen: [...frozen]
    })
    const paddockOf = new Map(enclos.map((e) => [e.id, Number(e.gameId)]))
    const step: WaveStepResult = opts.stuck?.length
      ? {
          ...step0,
          focus: step0.focus.filter((f) => !frozenPaddocks.has(paddockOf.get(f.enclosId) ?? -1)),
          waiting: [
            step0.waiting,
            `${opts.stuck.length} action(s) laissée(s) de côté après 3 échecs en 15 min`
          ]
            .filter(Boolean)
            .join(' · ')
        }
      : step0
    // A finished wave keeps stepping only to take its members out (one withdrawal may fail).
    if (wave.phase === 'done' && !step.moves.length && !step.focus.length) return null
    // Withdrawals, then bar changes, then placements: a mount must never land in an enclos still
    // running the bars of the mounts before it. 2026-12-21: at calm → build, 50 members went in
    // under the riders' serenity bars for 6 min before endurance + maturité came on, and 12 were
    // pushed out of the calm band. Moves in and out go paddock by paddock: the companion runs those
    // of one paddock together, and opens it once.
    const placeOf = new Map(mounts.map((m) => [m.id, m.enclosId ?? 0]))
    const out = step.moves.filter((m) => m.to === null)
    out.sort((a, b) => (placeOf.get(a.id) ?? 0) - (placeOf.get(b.id) ?? 0))
    const into = step.moves.filter((m) => m.to !== null).sort((a, b) => a.to! - b.to!)
    for (const m of out) yield* repo.moveDrago(m.id, null)
    for (const f of step.focus) yield* repo.patchEnclos(f.enclosId, { focus: [...f.bars] })
    for (const m of into) yield* repo.moveDrago(m.id, m.to)
    if (JSON.stringify(step.wave) !== JSON.stringify(wave)) yield* repo.setWave(species, step.wave)
    lastStep.set(key, step)
    for (const l of step.log) yield* Effect.logInfo(`pipeline ${species}: ${l}`)
    if (step.moves.length || step.focus.length)
      yield* Effect.logInfo(
        `pipeline ${species} ${step.wave.phase}: ${step.moves.length} move(s), ${step.focus.length} bar change(s)`
      )
    return step
  })

/**
 * What the repeated failures (`kind payload` keys, Engine.ts) point at: the mounts whose moves fail
 * (by game uuid) and the game paddocks whose bar changes fail.
 */
export const stuckTargets = (
  stuck: ReadonlyArray<string>,
  herd: ReadonlyArray<Pick<Mount, 'id' | 'gameUuid'>>
): { frozen: Set<number>; frozenPaddocks: Set<number> } => {
  const byUuid = new Map(herd.filter((m) => m.gameUuid).map((m) => [m.gameUuid, m.id]))
  const frozen = new Set<number>()
  const frozenPaddocks = new Set<number>()
  for (const key of stuck) {
    const at = key.indexOf(' ')
    const kind = key.slice(0, at)
    let payload: { uuid?: unknown; paddock?: unknown }
    try {
      payload = JSON.parse(key.slice(at + 1)) as typeof payload
    } catch {
      continue
    }
    if (kind === 'move' && typeof payload.uuid === 'string') {
      const id = byUuid.get(payload.uuid)
      if (id !== undefined) frozen.add(id)
    } else if (kind === 'focus' && typeof payload.paddock === 'number')
      frozenPaddocks.add(payload.paddock)
  }
  return { frozen, frozenPaddocks }
}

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
    const seen = samples.get(`${uid}:${species}`)
    const now = Date.now()
    return {
      wave,
      label: wave ? PHASE_FR[wave.phase] : null,
      eta:
        wave && wave.phase !== 'done'
          ? waveEta(wave.phase, wave.phaseAt, seen?.phaseAt === wave.phaseAt ? seen.list : [], now)
          : null,
      progress: (step?.progress ?? []).map((p) => ({ ...p, enclosId: placeOf.get(p.id) ?? null })),
      waiting:
        step?.waiting ??
        (wave && wave.phase !== 'done' && !step
          ? "en attente d'une lecture du jeu (la fenêtre d'élevage est-elle ouverte ?)"
          : null),
      lastMoves: step?.moves ?? [],
      lastFocus: step?.focus ?? []
    }
  })
