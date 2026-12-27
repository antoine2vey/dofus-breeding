// Backend side of the breeding run (packages/core/src/breeding.ts): start, stop, and one step on
// every bridge read. A step queues at most LAB_GROUP game breedings that share no mount, and only
// when the game is idle: no command open that could touch them, no closed raising wave under way,
// and every child of the last group already seen and given its parents. The planner is asked again
// after every group, so its crosses are chosen on the herd the game shows now (parents' new status,
// the children themselves). The run ends by itself when the planner has no cross left the game can
// make.
//
// The run is stored in the database: a backend restart resumes it.

import {
  assistantPlan,
  type BreedChoice,
  type BreedMount,
  type BreedPick,
  breedPairKey,
  countBreeds,
  LAB_GROUP,
  type OptimakinaAsk,
  optimakinaAsk,
  pickBreed,
  pickClone,
  type Species,
  wrongSex
} from '@dd/core'
import { Effect } from 'effect'
import { type Mount, PARENT_LEVEL, usesReserve } from './domain.js'
import { queueRound } from './News.js'
import { reserveFor, seenAt } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

export interface BreedingRun {
  readonly on: boolean
  readonly startedAt: number
  readonly bred: number
  /** Crosses of the run in all, those left to make included; absent before the first ones. */
  readonly total?: number
  /** The parents of its crosses give the planner clonings to make after it. */
  readonly clones?: boolean
  readonly message: string
  /** Pairs that failed in the game during this run: never asked again in it. */
  readonly skip: ReadonlyArray<string>
  /** Set when the run stopped on something only a code fix can solve (an Animakina sex mismatch):
   *  the autopilot stops too instead of starting another run. */
  readonly halted?: string
}

/** After a breeding is confirmed, the longest to wait for a read that shows the parents stérile. */
const SETTLE_MS = 20_000

export const startBreeding = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const run: BreedingRun = {
      on: true,
      startedAt: Date.now(),
      bred: 0,
      message: 'démarrés',
      skip: []
    }
    yield* repo.setRun(species, 'breed', run)
    return run
  })

export const stopBreeding = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const prev = yield* breedingStatus(species)
    if (prev) yield* repo.setRun(species, 'breed', { ...prev, on: false, message: 'arrêtés' })
  })

export const breedingStatus = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    return yield* repo.getRun<BreedingRun>(species, 'breed')
  })

/**
 * Did a read made after `since` show this mount, and in a state that satisfies `ok`? What a run
 * waits for after a cross or a cloning, instead of a fixed time.
 */
export const shownSince = (
  uid: string,
  mount: Mount | undefined,
  since: number,
  ok: (m: Mount) => boolean
): boolean => {
  const at = seenAt(uid, mount?.gameUuid ?? null)
  return !!mount && at !== null && at > since && ok(mount)
}

/** What of a mount the planner looks at. */
type PlanMount = Parameters<typeof assistantPlan>[1]['mounts'][number]

/** The planner on this herd, with the store's enclos and achievements. */
const planFor = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const enclos = yield* repo.all
    const achievements = yield* repo.getAchievements(species)
    const { reserve } = yield* reserveFor(species)
    /** `aimed`: what the crosses already decided on aim at. */
    return (mounts: ReadonlyArray<PlanMount>, aimed: ReadonlyArray<string> = []) =>
      assistantPlan(species, {
        mounts,
        enclos: enclos.map((e) => ({
          id: e.id,
          name: e.name,
          focus: [...e.focus],
          count: e.mounts.length
        })),
        targetGen: 10,
        level: PARENT_LEVEL,
        optimakina: false,
        // An Animakina on every cross: the planner picks each child's sex (the companion falls back
        // to a random sex when the game has none to use or refuses it for that cross).
        animakina: true,
        achievements,
        ...(reserve ? { reserve: { ...reserve, aimed } } : {})
      })
  })

const planMounts = (herd: ReadonlyArray<Mount>): PlanMount[] =>
  herd.map((m) => ({
    id: m.id,
    name: m.name,
    color: m.color,
    sex: m.sex,
    status: m.status,
    keeper: m.keeper,
    enclosId: m.enclosId,
    grandparents: [...m.grandparents],
    ...(m.received ? { received: true } : {})
  }))

const labMounts = (uid: string, herd: ReadonlyArray<Mount>): BreedMount[] =>
  herd.map((m) => ({
    id: m.id,
    gameUuid: m.gameUuid ?? null,
    status: m.status,
    keeper: m.keeper,
    enclosId: m.enclosId,
    seenAt: seenAt(uid, m.gameUuid ?? null)
  }))

/**
 * Ask the planner now, on the herd as stored: its crosses and clonings filtered by what the game
 * can make (pickBreed, pickClone), and how many mounts it wants raised.
 */
export const planNow = (
  species: Species,
  herdIn?: ReadonlyArray<Mount>,
  now = Date.now(),
  skip: ReadonlySet<string> = new Set(),
  cloneSkip: ReadonlySet<string> = new Set()
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const herd = herdIn ?? (yield* repo.herd).filter((m) => m.species === species)
    const plan = (yield* planFor(species))(planMounts(herd))
    const mounts = labMounts(uid, herd)
    const choice = pickBreed(plan.nextStep.breed, mounts, { now, skip })
    const clone = pickClone(plan.nextStep.clone, mounts, { now, skip: cloneSkip })
    const { picks } = pickClone(plan.nextStep.clone, mounts, {
      now,
      skip: cloneSkip,
      max: Number.POSITIVE_INFINITY
    })
    const toRaise = plan.nextStep.raise.reduce((n, r) => n + r.mountIds.length, 0)
    return { choice, clone, toClone: picks.length, toRaise }
  })

/** A cross to queue, and what it asks of the Optimakina stock. */
export interface PlannedCross extends BreedPick {
  readonly optimakina: OptimakinaAsk | false
}

/**
 * The next crosses to make together, at most LAB_GROUP, no mount in two of them. Each is planned as
 * if those before it had given the child they aim for: asked for all at once, crosses toward the
 * same colour would all choose the same sex. `choice`: how the first one was picked. `left`: how many
 * there are to make in all, as the herd stands. `clones`: with the parents spent, there are clonings.
 */
export const planCrosses = (
  species: Species,
  herd: ReadonlyArray<Mount>,
  now: number,
  skip: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const planOn = yield* planFor(species)
    const real = labMounts(uid, herd)
    const crosses: PlannedCross[] = []
    let mounts = planMounts(herd)
    let first: BreedChoice | undefined
    let left = 0
    let clones = false
    const needByGen: Record<number, number> = {}
    while (crosses.length < LAB_GROUP) {
      const plan = planOn(
        mounts,
        crosses.map((c) => c.intended)
      )
      clones = plan.nextStep.clone.length > 0
      const choice = pickBreed(plan.nextStep.breed, real, { now, skip })
      // The Optimakina goes to the highest target generation first (core optimakina.ts): what each
      // cross asks of the stock, given the run's other crosses the game can make and what the
      // roadmap has to produce in each generation, on the herd as it is: no child is counted before
      // it is born.
      if (!first) {
        for (const g of plan.roadmap.gens) needByGen[g.gen] = g.rows.reduce((n, r) => n + r.need, 0)
        left = countBreeds(plan.nextStep.breed, real, { now, skip })
      }
      first ??= choice
      const pick = choice.pick
      const used = new Set(crosses.flatMap((c) => [c.aId, c.bId]))
      if (!pick || used.has(pick.aId) || used.has(pick.bId)) break
      const passed = new Set(choice.passed.map((x) => breedPairKey(x.aId, x.bId)))
      const others = plan.nextStep.breed.filter((b) => !passed.has(breedPairKey(b.aId, b.bId)))
      crosses.push({ ...pick, optimakina: optimakinaAsk(others, pick, needByGen) })
      const colorOf = (id: number) => mounts.find((m) => m.id === id)?.color ?? ''
      mounts = [
        ...mounts.map((m) =>
          m.id === pick.aId || m.id === pick.bId ? { ...m, status: 'sterile' as const } : m
        ),
        {
          id: -crosses.length,
          name: '',
          color: pick.intended,
          sex: pick.sex ?? 'F',
          status: 'fertile',
          keeper: false,
          enclosId: null,
          grandparents: [colorOf(pick.aId), colorOf(pick.bId)],
          // Reserve lets go of what only an owned colour needed: not on a birth only hoped for.
          ...(usesReserve(species) ? { received: true } : {})
        }
      ]
    }
    return { choice: first!, crosses, left, clones }
  })

interface Cmd {
  readonly kind: string
  readonly payload: string
  readonly state: string
  readonly acked_at?: number | null
  readonly last_error: string | null
  readonly result?: string | null
  /** The same for every command queued together. */
  readonly created_at?: number
}

/** The commands of the last group queued (newest first in `recent`) that the game did. */
export const lastDone = <C extends Cmd>(recent: ReadonlyArray<C>): ReadonlyArray<C> =>
  recent.filter((c) => c.created_at === recent[0]!.created_at && c.state === 'done')

/**
 * One step of the run. `open`: the unsettled commands it must wait for (Engine.ts); `recent`: breed commands settled
 * during the run (newest first). Returns what it queued, or null.
 */
export const runBreeding = (
  species: Species,
  q: { open: ReadonlyArray<Cmd>; recent: ReadonlyArray<Cmd>; waveRunning: boolean; now?: number }
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const run = yield* breedingStatus(species)
    const save = (r: BreedingRun) => repo.setRun(species, 'breed', r)
    if (!run?.on) return null
    const now = q.now ?? Date.now()
    const hold = (message: string) => Effect.as(save({ ...run, message }), null)
    if (q.waveRunning) return yield* hold('en attente de la fin de la vague')
    if (q.open.length) return yield* hold(`${q.open.length} action(s) encore en cours dans le jeu`)

    // Count this run's results; a pair that failed twice is not asked again in it. Once is not
    // enough: the first cross after a run of moves was refused (the window stayed empty, state 0)
    // with both parents ready, and the pair — a gen-7 recipe — was lost for the whole run.
    const failures = new Map<string, number>()
    let bred = 0
    for (const c of q.recent) {
      const p = JSON.parse(c.payload) as { aId?: number; bId?: number }
      if (c.state === 'done') bred++
      else if (
        c.state === 'failed' &&
        !c.last_error?.startsWith('expired') &&
        typeof p.aId === 'number' &&
        typeof p.bId === 'number'
      ) {
        const k = breedPairKey(p.aId, p.bId)
        failures.set(k, (failures.get(k) ?? 0) + 1)
      }
    }
    const skip = new Set([...failures].filter(([, n]) => n >= 2).map(([k]) => k))
    const last = lastDone(q.recent)
    // An Animakina cross must give the sex asked; otherwise the switch mapping is wrong and every
    // later child would be the wrong sex: stop the run and say so.
    for (const c of last) {
      const wrong = c.result ? wrongSex(JSON.parse(c.result)) : undefined
      if (!wrong) continue
      yield* queueRound(species, run.startedAt, q.recent)
      const why = `animakina : ${wrong.asked} demandé, ${wrong.got} obtenu — l'interrupteur du sexe est mal lu, arrêt`
      yield* save({ ...run, on: false, bred, skip: [...skip], message: why, halted: why })
      yield* Effect.logError(
        `breeding ${species}: animakina sex mismatch (asked ${wrong.asked}, got ${wrong.got}): run stopped`
      )
      return null
    }

    const herd = (yield* repo.herd).filter((m) => m.species === species)
    // The parents must show as stérile before planning on: a parent still read as féconde would be
    // picked again. Usually the very next read; past SETTLE_MS, go on with what the reads say.
    const settled = last.every((c) => {
      if (!c.acked_at || now - c.acked_at >= SETTLE_MS) return true
      const p = JSON.parse(c.payload) as { aId?: number; bId?: number }
      return [p.aId, p.bId].every((id) =>
        shownSince(
          uid,
          herd.find((m) => m.id === id),
          c.acked_at!,
          (m) => m.status !== 'feconde'
        )
      )
    })
    if (!settled) {
      yield* save({
        ...run,
        bred,
        skip: [...skip],
        message: 'en attente de la lecture des parents'
      })
      return null
    }
    // The last children must be in the database, with their parents, before planning on.
    const known = new Set(herd.map((m) => m.gameUuid))
    const awaited = last.some((c) => {
      const children = c.result && (JSON.parse(c.result) as { children?: unknown }).children
      return Array.isArray(children) && children.some((u) => typeof u === 'string' && !known.has(u))
    })
    if (awaited) {
      yield* save({ ...run, bred, skip: [...skip], message: 'en attente de la lecture du petit' })
      return null
    }

    const { choice, crosses, left, clones } = yield* planCrosses(species, herd, now, skip)
    if (choice.withdraw) {
      for (const id of choice.withdraw) yield* repo.moveDrago(id, null)
      yield* save({
        ...run,
        bred,
        skip: [...skip],
        message: `${choice.withdraw.length} parent(s) ramené(s) à l'étable`
      })
      return { withdraw: choice.withdraw }
    }
    if (!choice.pick) {
      const why = choice.passed.length
        ? ` (${choice.passed.length} écarté(s) : ${choice.passed[0]!.why})`
        : ''
      // Before the run is stored as over: cut in between, the next read ends it again.
      yield* queueRound(species, run.startedAt, q.recent)
      yield* save({
        ...run,
        on: false,
        bred,
        skip: [...skip],
        message: `plus aucun croisement à faire${why}`
      })
      yield* Effect.logInfo(`breeding ${species}: run over after ${bred} cross(es)${why}`)
      return null
    }
    yield* repo.enqueueCommands(
      species,
      crosses.map(({ aId, bId, a, b, intended, targetGen, sex, sexWhy, optimakina }) => ({
        kind: 'breed',
        payload: {
          a,
          b,
          aId,
          bId,
          intended,
          targetGen,
          optimakina,
          ...(sex ? { sex, sexWhy } : {})
        }
      }))
    )
    const nameOf = (id: number) => herd.find((m) => m.id === id)?.name ?? `#${id}`
    const sexed = (c: PlannedCross) => (c.sex ? ` ${c.sex === 'M' ? '♂' : '♀'} (${c.sexWhy})` : '')
    yield* save({
      ...run,
      bred,
      total: bred + Math.max(left, crosses.length),
      clones,
      skip: [...skip],
      message: crosses
        .map((c) => `${nameOf(c.aId)} × ${nameOf(c.bId)} pour ${c.intended}${sexed(c)}`)
        .join(' · ')
    })
    for (const c of crosses) {
      const opti = c.optimakina
        ? ` · Optimakina (gen ${c.optimakina.targetGen}+) after ${c.optimakina.ahead.length} owed to higher crosses`
        : ' · no Optimakina (fallback cross)'
      yield* Effect.logInfo(
        `breeding ${species}: crossing ${c.aId} × ${c.bId} for ${c.intended}${sexed(c)}${opti}`
      )
    }
    return { crosses }
  })
