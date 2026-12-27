// Backend side of the raising pipeline (packages/core/src/pipeline.ts): what the game last showed
// of each mount, the wave's start and stop, and one step applied as app moves and bar changes
// (which the repo turns into game commands for the companion).
//
// The engine only judges on observed stats: the 30 s sweep projects stats into the database
// without the game's serenity windows, so a projected serenity could pull a mount out of warm
// while the game still has it below 0. Observations are kept in memory: after a restart the
// engine simply waits for the next reads (the companion surveys every paddock each minute).

import {
  type AcrossColours,
  acrossAllowed,
  assistantPlan,
  BRIDGE_CALIBRATION,
  type BridgeRide,
  cheptelAccounting,
  ENCLOS_SLOTS,
  type FuelKey,
  genOf,
  groupLeft,
  type Idle,
  PHASE_FR,
  type PhaseSample,
  raisingIds,
  type Species,
  usualRoundMs,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  type WaveStats,
  type WaveStepResult,
  waveEta,
  waveFill,
  waveFillAt,
  waveFrom,
  waveIdle,
  waveStep
} from '@dd/core'
import { Effect } from 'effect'
import { BARS, bandRate, type Enclos, type Mount, PARENT_LEVEL, usesReserve } from './domain.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

interface Seen {
  readonly stats: WaveStats
  readonly at: number
}
const seenByUser = new Map<string, Map<string, Seen>>()
interface LastStep {
  readonly step: WaveStepResult | null
  /** Why the last read took no step. */
  readonly held?: string
}
const lastStep = new Map<string, LastStep>()
/** How far each enclos was from the end of its phase, over that phase (waveEta), by enclos. */
const samples = new Map<string, { phaseAt: number; list: PhaseSample[] }>()
const SAMPLE_EVERY_MS = 60_000
const SAMPLES_MAX = 30

const sample = (key: string, wave: Wave, mounts: ReadonlyArray<WaveMount>, now: number) => {
  for (const g of wave.groups ?? []) {
    const at = `${key}:${g.enclosId}`
    const prev = samples.get(at)
    const list = prev?.phaseAt === g.phaseAt ? prev.list : []
    const read = mounts.filter((m) => g.mountIds.includes(m.id) && m.syncedAt !== null)
    if (read.length < g.mountIds.length || !read.length) continue
    if (list.length && now - list[list.length - 1]!.at < SAMPLE_EVERY_MS) continue
    samples.set(at, {
      phaseAt: g.phaseAt,
      list: [...list, { at: now, left: groupLeft(g, read) }].slice(-SAMPLES_MAX)
    })
  }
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
      syncedAt: s?.at ?? null,
      ...(m.status === 'sterile' ? { sterile: true } : {})
    }
  })
}

const context = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const enclos = yield* repo.all
    const all = yield* repo.herd
    const herd = all.filter((m) => m.species === species)
    const waveEnclos: WaveEnclos[] = enclos.map((e) => ({
      id: e.id,
      bound: Number(e.gameId) > 0,
      focus: [...e.focus] as FuelKey[]
    }))
    const mounts = toWaveMounts(uid, herd)
    // Mounts of another species left in the enclos: strangers to the wave, which takes them out.
    const others = toWaveMounts(
      uid,
      all.filter((m) => m.species !== species && m.enclosId !== null && !m.gone)
    )
    return { repo, uid, enclos, herd, all, waveEnclos, mounts, others }
  })

/**
 * What a breeding or cloning run may see of the herd: a mount still being raised is fertile until its
 * enclos lets go of it, even when its own gauges are full or the sweep projected them full. So no
 * run ever takes one out or crosses it, whatever it plans.
 */
export const besideWave = <A, E, R>(species: Species, run: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const raising = raisingIds(yield* repo.getWave(species))
    const herd = Effect.map(repo.herd, (ms) =>
      ms.map((m) => (raising.has(m.id) ? { ...m, status: 'fertile' as const } : m))
    )
    return yield* Effect.provideService(run, Repo, new Repo({ ...repo, herd }))
  })

/**
 * Riders for a running wave, best first: féconde mounts in the étable that are not in the wave,
 * then fertile ones (the parents of later waves, still at level 1 when they hatch), and the riders
 * already in place. While crosses go on beside the wave (`crossing`) the féconde ones are for them,
 * so only fertile mounts ride. Only colours the plan still breeds from: first as many copies as it uses, then
 * the spares (a lost cross needs one), highest generation first. A colour the plan never crosses
 * again gains nothing from levels: every gen 10 (the Succès counts at birth), and the gen 4–8
 * colours whose children are all made (2026-12-20: two gen 10s took XP slots in Enclos 5).
 * They take the free slots of the enclos in love for the XP bar, so the crosses get higher-level
 * parents (+0.15% target-generation odds per parent level).
 */
export const riderCandidates = (
  species: Species,
  herd: ReadonlyArray<Mount>,
  wave: Wave,
  achievements: ReadonlyArray<string>,
  crossing = false
): number[] => {
  const members = new Set(wave.mountIds)
  const acc = cheptelAccounting(species, {
    mounts: herd,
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
  return [...(crossing ? [] : ranked('feconde')), ...ranked('fertile')].map((m) => m.id)
}

/** How the planner runs this species: by price where that was simulated (core reserve.ts). */
export const reserveFor = (species: Species, now = Date.now()) =>
  Effect.gen(function* () {
    if (!usesReserve(species)) return {}
    const across = yield* (yield* Repo).getRun<AcrossColours>(species, 'across')
    return { reserve: { acrossColours: acrossAllowed(across, now) } }
  })

/**
 * The planner as the next enclos to fill see it. Without `wave`, all the bound enclos are empty and
 * everything in them is back in the étable, so its raise list (and the captures that fill what that
 * list leaves) cover every slot. With one, the enclos still raising are full and their mounts are in
 * them, and there is one enclos more than are free: spare picks, in case one of the first cannot go in
 * (not linked to a game mount yet, say).
 */
export const wavePlan = (
  species: Species,
  opts: { targetGen?: number; level?: number; wave?: Wave } = {}
) =>
  Effect.gen(function* () {
    const { repo, enclos, herd } = yield* context(species)
    const bound = new Set(enclos.filter((e) => Number(e.gameId) > 0).map((e) => e.id))
    const raising = (opts.wave?.groups ?? []).filter((g) => g.phase !== 'done')
    const raisedIn = new Map(raising.flatMap((g) => g.mountIds.map((id) => [id, g.enclosId])))
    const full = new Set(raising.map((g) => g.enclosId))
    return assistantPlan(species, {
      mounts: herd.map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        sex: m.sex,
        status: m.status,
        keeper: m.keeper,
        enclosId:
          raisedIn.get(m.id) ?? (m.enclosId !== null && bound.has(m.enclosId) ? null : m.enclosId),
        grandparents: [...m.grandparents],
        ...(m.received ? { received: true } : {})
      })),
      enclos: [
        ...enclos.map((e) => ({
          id: e.id,
          name: e.name,
          focus: [...e.focus],
          count: full.has(e.id) ? ENCLOS_SLOTS : Number(e.gameId) > 0 ? 0 : e.mounts.length
        })),
        ...(opts.wave ? [{ id: -1, name: 'suivant', focus: [], count: 0 }] : [])
      ],
      targetGen: opts.targetGen ?? 10,
      level: opts.level ?? PARENT_LEVEL,
      optimakina: false,
      achievements: yield* repo.getAchievements(species),
      ...(yield* reserveFor(species))
    })
  })

type Plan = Effect.Effect.Success<ReturnType<typeof wavePlan>>

/** The mounts the planner wants raised, in its order. */
const raisePicks = (plan: Plan, mounts: ReadonlyArray<WaveMount>): WaveMount[] => {
  const byId = new Map(mounts.map((m) => [m.id, m]))
  return plan.nextStep.raise.flatMap((r) => r.mountIds.flatMap((id) => byId.get(id) ?? []))
}

/** Start a wave with the planner's picks. `more`: crosses and clonings are left to make and the enclos
 *  go on beside them, so an enclos short of mounts waits for theirs (refillWave). */
export const startWave = (
  species: Species,
  opts: { targetGen?: number; level?: number; more?: boolean } = {}
) =>
  Effect.gen(function* () {
    const { repo, uid, waveEnclos, mounts } = yield* context(species)
    const picks = raisePicks(yield* wavePlan(species, opts), mounts)
    const wave = waveFrom(picks, waveEnclos, Date.now(), opts.more ? { more: true } : {})
    yield* repo.setWave(species, wave)
    lastStep.delete(`${uid}:${species}`)
    return { wave, picked: wave.mountIds.length }
  })

/** Give the planner's next picks to the enclos of a running wave that raise nobody: those that just
 *  finished, and those that had too few mounts to start. Only while no step is held (Engine.ts). */
export const refillWave = (species: Species) =>
  Effect.gen(function* () {
    const { repo, waveEnclos, mounts } = yield* context(species)
    const wave = yield* repo.getWave(species)
    if (!wave?.groups || wave.phase === 'done') return 0
    const busy = new Set(wave.groups.filter((g) => g.phase !== 'done').map((g) => g.enclosId))
    if (waveEnclos.every((e) => !e.bound || busy.has(e.id))) return 0
    const plan = yield* wavePlan(species, { wave })
    const next = waveFill(wave, raisePicks(plan, mounts), waveEnclos, Date.now(), { more: true })
    if (next === wave) return 0
    yield* repo.setWave(species, next)
    const started = next.groups!.filter((g) => g.phase !== 'done' && !busy.has(g.enclosId))
    yield* Effect.logInfo(
      `pipeline ${species}: ${started.map((g) => `enclos ${g.enclosId} takes ${g.mountIds.length} mount(s)`).join(', ')}`
    )
    return started.length
  })

/** What the enclos wait for while there is nothing to do in the game; null when there may be. `refill`:
 *  as for runWave. */
export const waveWaits = (species: Species, refill: boolean, now = Date.now()) =>
  Effect.gen(function* () {
    const { repo, enclos, waveEnclos, mounts } = yield* context(species)
    const wave = yield* repo.getWave(species)
    if (!wave) return null
    const paddockOf = new Map(enclos.map((e) => [e.id, Number(e.gameId)]))
    const waits = waveIdle(wave, mounts, paddockOf, now)
    if (!waits) return null
    const busy = new Set(wave.groups?.filter((g) => g.phase !== 'done').map((g) => g.enclosId))
    const by =
      refill && waveEnclos.some((e) => e.bound && !busy.has(e.id))
        ? waveFillAt(wave, raisePicks(yield* wavePlan(species, { wave }), mounts), waveEnclos)
        : undefined
    const idle: Idle = { enclos: waits, ...(by !== undefined ? { by } : {}) }
    return idle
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
  opts: {
    unsure?: boolean
    now?: number
    inFlight?: number
    stuck?: ReadonlyArray<string>
    /** The enclos that finish take new mounts, and crosses go on beside the wave. */
    refill?: boolean
  } = {}
) =>
  Effect.gen(function* () {
    const {
      repo,
      uid,
      enclos,
      waveEnclos,
      mounts: own,
      others,
      herd,
      all
    } = yield* context(species)
    const mounts = [...own, ...others]
    const wave: Wave | null = yield* repo.getWave(species)
    if (!wave) return null
    const key = `${uid}:${species}`
    sample(key, wave, mounts, opts.now ?? Date.now())
    const holdStep = (why: string) =>
      lastStep.set(key, { step: lastStep.get(key)?.step ?? null, held: why })
    if (opts.unsure) {
      holdStep("une monture n'est pas encore identifiée")
      return null
    }
    // The DB takes a step's moves and bars as soon as they are queued, before the game has done
    // them. Stepping again before the game confirmed them would decide on that intended state (seen
    // 2026-12-15: build → warm on withdrawals the game never ran, 40 re-placements queued behind
    // them). So nothing new is decided while the game still has wave commands to run.
    if (opts.inFlight) {
      holdStep(`${opts.inFlight} action(s) encore en cours dans le jeu`)
      return null
    }
    const riders = (wave.groups ?? [wave]).some((g) => g.phase === 'love')
      ? riderCandidates(species, herd, wave, yield* repo.getAchievements(species), opts.refill)
      : undefined
    // A move or bar change that failed 3 times in 15 min is not asked again until those failures
    // age out, but only its mount or enclos waits: the rest of the wave goes on. (2026-12-20 the
    // whole wave held 15 min on one mount removed by hand, and calm mounts kept their serenity−
    // bar down to −3000 with nobody withdrawn.)
    const { frozen, frozenPaddocks } = stuckTargets(opts.stuck ?? [], all)
    const step0 = waveStep(wave, mounts, waveEnclos, opts.now ?? Date.now(), {
      ...(riders ? { riders } : {}),
      frozen: [...frozen],
      ...(opts.refill ? { refill: true } : {})
    })
    // A mount goes into an enclos the step after its bars changed, once the game confirmed them: when
    // the click fails, nobody lands under the previous bars.
    const changing = new Set(step0.focus.map((f) => f.enclosId))
    const paddockOf = new Map(enclos.map((e) => [e.id, Number(e.gameId)]))
    const step: WaveStepResult = {
      ...step0,
      focus: step0.focus.filter((f) => !frozenPaddocks.has(paddockOf.get(f.enclosId) ?? -1)),
      moves: step0.moves.filter((m) => m.to === null || !changing.has(m.to))
    }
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
    const aside = opts.stuck?.length
    lastStep.set(key, {
      step,
      ...(aside ? { held: `${aside} action(s) laissée(s) de côté après 3 échecs en 15 min` } : {})
    })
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

/** Points a tick of the slowest of the bars on, the XP bar aside; undefined: none is on, or none
 *  has fuel. */
export const slowestDrainPhaseWaitsFor = (e: Enclos): number | undefined => {
  const rates = BARS.filter((b) => b.key !== 'xp' && e.focus.includes(b.key))
    .map((b) => bandRate(e.fuel[b.key]))
    .filter((r) => r > 0)
  return rates.length ? Math.min(...rates) : undefined
}

/** The wave, each enclos of it and its last step, for the app. */
export const waveStatus = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const key = `${uid}:${species}`
    const wave = yield* repo.getWave(species)
    const last = lastStep.get(key)
    // The step is only recomputed when no game command is in flight, so while a wave's moves run
    // its enclosIds are the ones from before them: take each member's place from the database.
    const placeOf = new Map((yield* repo.herd).map((m) => [m.id, m.enclosId]))
    const rateOf = new Map((yield* repo.all).map((e) => [e.id, slowestDrainPhaseWaitsFor(e)]))
    const now = Date.now()
    const enclos = (wave?.groups ?? []).map((g) => {
      const seen = samples.get(`${key}:${g.enclosId}`)
      const list = seen?.phaseAt === g.phaseAt ? seen.list : []
      return {
        enclosId: g.enclosId,
        phase: g.phase,
        label: PHASE_FR[g.phase],
        phaseAt: g.phaseAt,
        mounts: g.mountIds.length,
        mountIds: g.mountIds,
        eta:
          g.phase === 'done'
            ? null
            : waveEta(g.phase, g.phaseAt, list, now, rateOf.get(g.enclosId)),
        /** What the mounts that come after these will usually take. */
        roundMs: usualRoundMs(rateOf.get(g.enclosId)),
        waiting: last?.step?.waits.find((w) => w.enclosId === g.enclosId)?.why ?? null
      }
    })
    const etas = enclos.flatMap((e) => (e.eta ? [{ phase: e.phase, ...e.eta }] : []))
    // The wave's phase is the one of its last enclos, and ends with it.
    const slowest = etas
      .filter((e) => e.phase === wave?.phase)
      .sort((a, b) => b.phaseMs - a.phaseMs)[0]
    const raising = !!wave && wave.phase !== 'done'
    return {
      wave,
      label: wave ? PHASE_FR[wave.phase] : null,
      eta: slowest
        ? {
            phaseMs: slowest.phaseMs,
            waveMs: Math.max(...etas.map((e) => e.waveMs)),
            measured: slowest.measured
          }
        : null,
      enclos,
      progress: (last?.step?.progress ?? []).map((p) => ({
        ...p,
        enclosId: placeOf.get(p.id) ?? null
      })),
      waiting:
        last?.held ??
        (raising && !last
          ? "en attente d'une lecture du jeu (la fenêtre d'élevage est-elle ouverte ?)"
          : null),
      lastMoves: last?.step?.moves ?? [],
      lastFocus: last?.step?.focus ?? []
    }
  })
