// Backend side of the breeding run (packages/core/src/breeding.ts): start, stop, and one step on
// every bridge read. A step queues at most one game breeding, and only when the game is idle:
// no command of any kind open, no raising wave under way, and the last breeding's child already
// seen and given its parents. The planner is asked again after every child, so each cross is
// chosen on the herd the game shows now (parents' new status, the child itself). The run ends
// by itself when the planner has no cross left the game can make.
//
// The run lives in memory: a backend restart stops it (start it again from the app).

import { assistantPlan, breedPairKey, type BreedMount, optimakinaAsk, pickBreed, pickClone, type Species } from '@dd/core'
import { Effect } from 'effect'
import { type Mount, PARENT_LEVEL } from './domain.js'
import { seenAt } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

export interface BreedingRun {
  readonly on: boolean
  readonly startedAt: number
  readonly bred: number
  readonly message: string
  /** Pairs that failed in the game during this run: never asked again in it. */
  readonly skip: ReadonlyArray<string>
  /** Set when the run stopped on something only a code fix can solve (an Animakina sex mismatch):
   *  the autopilot stops too instead of starting another run. */
  readonly halted?: string
}

const runs = new Map<string, BreedingRun>()
const keyOf = (uid: string, species: Species) => `${uid}:${species}`

/** After a breeding is confirmed, give reads this long to show the parents' new state. */
const SETTLE_MS = 20_000

export const startBreeding = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const run: BreedingRun = { on: true, startedAt: Date.now(), bred: 0, message: 'started', skip: [] }
    runs.set(keyOf(uid, species), run)
    return run
  })

export const stopBreeding = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const prev = runs.get(keyOf(uid, species))
    if (prev) runs.set(keyOf(uid, species), { ...prev, on: false, message: 'stopped' })
  })

export const breedingStatus = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    return runs.get(keyOf(uid, species)) ?? null
  })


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
    const enclos = yield* repo.all
    const plan = assistantPlan(species, {
      mounts: herd.map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        sex: m.sex,
        status: m.status,
        keeper: m.keeper,
        enclosId: m.enclosId,
        grandparents: [...m.grandparents]
      })),
      enclos: enclos.map((e) => ({ id: e.id, name: e.name, focus: [...e.focus], count: e.mounts.length })),
      targetGen: 10,
      level: PARENT_LEVEL,
      optimakina: false,
      // An Animakina on every cross: the planner picks each child's sex (the companion falls back
      // to a random sex when the game has none to use or refuses it for that cross).
      animakina: true,
      achievements: yield* repo.getAchievements(species)
    })
    const mounts: BreedMount[] = herd.map((m) => ({
      id: m.id,
      gameUuid: m.gameUuid ?? null,
      status: m.status,
      keeper: m.keeper,
      enclosId: m.enclosId,
      seenAt: seenAt(uid, m.gameUuid ?? null)
    }))
    const choice = pickBreed(plan.nextStep.breed, mounts, { now, skip })
    const clone = pickClone(plan.nextStep.clone, mounts, { now, skip: cloneSkip })
    const toRaise = plan.nextStep.raise.reduce((n, r) => n + r.mountIds.length, 0)
    // The Optimakina goes to the highest target generation first (core optimakina.ts): what this
    // cross asks of the stock, given the run's other crosses the game can make and what the roadmap
    // still has to produce in each generation.
    const passed = new Set(choice.passed.map((x) => breedPairKey(x.aId, x.bId)))
    const needByGen: Record<number, number> = {}
    for (const g of plan.roadmap.gens) needByGen[g.gen] = g.rows.reduce((n, r) => n + r.need, 0)
    const optimakina = choice.pick
      ? optimakinaAsk(plan.nextStep.breed.filter((b) => !passed.has(breedPairKey(b.aId, b.bId))), choice.pick, needByGen)
      : false
    return { choice, clone, toRaise, optimakina }
  })

interface Cmd {
  readonly kind: string
  readonly payload: string
  readonly state: string
  readonly acked_at?: number | null
  readonly last_error: string | null
  readonly result?: string | null
}

/**
 * One step of the run. `open`: the commands not yet settled; `recent`: breed commands settled
 * during the run (newest first). Returns what it queued, or null.
 */
export const runBreeding = (
  species: Species,
  q: { open: ReadonlyArray<Cmd>; recent: ReadonlyArray<Cmd>; waveRunning: boolean; now?: number }
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const key = keyOf(uid, species)
    const run = runs.get(key)
    if (!run?.on) return null
    const now = q.now ?? Date.now()
    const hold = (message: string) => {
      runs.set(key, { ...run, message })
      return null
    }
    if (q.waveRunning) return hold('a raising wave is running: waiting')
    if (q.open.length) return hold(`${q.open.length} game command(s) still running: waiting`)

    // Count this run's results; a pair that failed twice is not asked again in it. Once is not
    // enough: the first cross after a run of moves was refused (the window stayed empty, state 0)
    // with both parents ready, and the pair — a gen-7 recipe — was lost for the whole run.
    const failures = new Map<string, number>()
    let bred = 0
    for (const c of q.recent) {
      const p = JSON.parse(c.payload) as { aId?: number; bId?: number }
      if (c.state === 'done') bred++
      else if (c.state === 'failed' && !c.last_error?.startsWith('expired') && typeof p.aId === 'number' && typeof p.bId === 'number') {
        const k = breedPairKey(p.aId, p.bId)
        failures.set(k, (failures.get(k) ?? 0) + 1)
      }
    }
    const skip = new Set([...failures].filter(([, n]) => n >= 2).map(([k]) => k))
    const last = q.recent[0]
    // An Animakina cross must give the sex asked; otherwise the switch mapping is wrong and every
    // later child would be the wrong sex: stop the run and say so.
    if (last?.state === 'done' && last.result) {
      const r = JSON.parse(last.result) as { asked?: string; makina?: unknown; sexes?: unknown[] }
      // The makina note is one object, or a list when an Optimakina was refused before the Animakina.
      const notes = (Array.isArray(r.makina) ? r.makina : [r.makina]) as Array<{ sex?: string } | null>
      const sexSet = notes.some((n) => typeof n?.sex === 'string')
      if (r.asked && sexSet && Array.isArray(r.sexes) && r.sexes.length && r.sexes[0] !== r.asked) {
        const why = `animakina: asked ${r.asked}, the game gave ${String(r.sexes[0])} — sex switch mapping is wrong, run stopped`
        runs.set(key, { ...run, on: false, bred, skip: [...skip], message: why, halted: why })
        yield* Effect.logError(`breeding ${species}: animakina sex mismatch (asked ${r.asked}, got ${String(r.sexes[0])}): run stopped`)
        return null
      }
    }
    if (last?.state === 'done' && last.acked_at && now - last.acked_at < SETTLE_MS) {
      runs.set(key, { ...run, bred, skip: [...skip], message: 'waiting for the reads to show the last child' })
      return null
    }

    const herd = (yield* repo.herd).filter((m) => m.species === species)
    // The last child must be in the database, with its parents, before planning on.
    if (last?.state === 'done' && last.result) {
      const children = (JSON.parse(last.result) as { children?: unknown }).children
      const known = new Set(herd.map((m) => m.gameUuid))
      if (Array.isArray(children) && children.some((c) => typeof c === 'string' && !known.has(c))) {
        runs.set(key, { ...run, bred, skip: [...skip], message: 'waiting for the child to be read' })
        return null
      }
    }

    const { choice, optimakina } = yield* planNow(species, herd, now, skip)
    if (choice.withdraw) {
      for (const id of choice.withdraw) yield* repo.moveDrago(id, null)
      runs.set(key, { ...run, bred, skip: [...skip], message: `taking ${choice.withdraw.length} parent(s) back to the étable` })
      return { withdraw: choice.withdraw }
    }
    if (!choice.pick) {
      const why = choice.passed.length ? ` (${choice.passed.length} passed over: ${choice.passed[0]!.why})` : ''
      runs.set(key, { ...run, on: false, bred, skip: [...skip], message: `no cross left to make${why}` })
      yield* Effect.logInfo(`breeding ${species}: run over after ${bred} cross(es)${why}`)
      return null
    }
    const { aId, bId, a, b, intended, sex, sexWhy } = choice.pick
    yield* repo.enqueueCommands(species, [
      { kind: 'breed', payload: { a, b, aId, bId, intended, optimakina, ...(sex ? { sex, sexWhy } : {}) } }
    ])
    const sexed = sex ? ` as ${sex === 'M' ? '♂' : '♀'} (${sexWhy})` : ''
    runs.set(key, { ...run, bred, skip: [...skip], message: `crossing ${aId} × ${bId} for ${intended}${sexed}` })
    const opti = optimakina
      ? ` · Optimakina (gen ${optimakina.targetGen}+) after ${optimakina.ahead.length} owed to higher crosses`
      : ' · no Optimakina (fallback cross)'
    yield* Effect.logInfo(`breeding ${species}: crossing ${aId} × ${bId} for ${intended}${sexed}${opti}`)
    return { pick: choice.pick }
  })
