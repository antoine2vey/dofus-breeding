// Backend side of the cloning run (packages/core/src/cloning.ts): start, stop, and one step on
// every bridge read. A step queues at most one game cloning, and only when the game is idle: no
// command of any kind open, no raising wave under way, no breeding run, and the last cloning's
// outcome applied (which row the game kept, which one is gone: Repo.trackClones). The planner is
// asked again after every cloning, so each pair is chosen on the herd the game shows now. The run
// ends by itself when the planner has no cloning left the game can make.
//
// The run lives in memory: a backend restart stops it (the autopilot starts it again).

import { clonePairKey, type Species } from '@dd/core'
import { Effect } from 'effect'
import { planNow } from './Breeding.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

export interface CloningRun {
  readonly on: boolean
  readonly startedAt: number
  readonly cloned: number
  readonly message: string
  /** Pairs that failed in the game during this run: never asked again in it. */
  readonly skip: ReadonlyArray<string>
}

const runs = new Map<string, CloningRun>()
const keyOf = (uid: string, species: Species) => `${uid}:${species}`

/** After a cloning is confirmed, give reads this long to show the kept ride's new state. */
const SETTLE_MS = 20_000

export const startCloning = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const run: CloningRun = { on: true, startedAt: Date.now(), cloned: 0, message: 'started', skip: [] }
    runs.set(keyOf(uid, species), run)
    return run
  })

export const stopCloning = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const prev = runs.get(keyOf(uid, species))
    if (prev) runs.set(keyOf(uid, species), { ...prev, on: false, message: 'stopped' })
  })

export const cloningStatus = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    return runs.get(keyOf(uid, species)) ?? null
  })

interface Cmd {
  readonly payload: string
  readonly state: string
  readonly acked_at?: number | null
  readonly last_error: string | null
  readonly result?: string | null
}

/**
 * One step of the run. `open`: the commands not yet settled; `recent`: clone commands of the run
 * (newest first). Returns what it queued, or null.
 */
export const runCloning = (
  species: Species,
  q: { open: ReadonlyArray<unknown>; recent: ReadonlyArray<Cmd>; waveRunning: boolean; breedingOn: boolean; now?: number }
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const key = keyOf(uid, species)
    const run = runs.get(key)
    if (!run?.on) return null
    const now = q.now ?? Date.now()
    const hold = (message: string, extra: Partial<CloningRun> = {}) => {
      runs.set(key, { ...run, ...extra, message })
      return null
    }
    if (q.waveRunning) return hold('a raising wave is running: waiting')
    if (q.breedingOn) return hold('a breeding run is running: waiting')
    if (q.open.length) return hold(`${q.open.length} game command(s) still running: waiting`)

    // Count this run's results; a failed pair is not asked again in it, nor one whose outcome the
    // engine could not decide (that pair is left to a person).
    const skip = new Set(run.skip)
    let cloned = 0
    for (const c of q.recent) {
      const p = JSON.parse(c.payload) as { aId?: number; bId?: number }
      const pair = typeof p.aId === 'number' && typeof p.bId === 'number' ? clonePairKey(p.aId, p.bId) : null
      const applied = c.result ? (JSON.parse(c.result) as { applied?: { error?: string } }).applied : undefined
      if (c.state === 'done') {
        cloned++
        if (applied?.error && pair) skip.add(pair)
      } else if (c.state === 'failed' && !c.last_error?.startsWith('expired') && pair) skip.add(pair)
    }
    const last = q.recent[0]
    if (last?.state === 'done' && last.acked_at && now - last.acked_at < SETTLE_MS)
      return hold('waiting for the reads to show the kept ride', { cloned, skip: [...skip] })
    if (last?.state === 'done' && last.result && (JSON.parse(last.result) as { applied?: unknown }).applied === undefined)
      return hold('waiting for the last cloning to be applied', { cloned, skip: [...skip] })

    const herd = (yield* repo.herd).filter((m) => m.species === species)
    const { clone: choice } = yield* planNow(species, herd, now, new Set(), skip)
    if (choice.withdraw) {
      for (const id of choice.withdraw) yield* repo.moveDrago(id, null)
      runs.set(key, { ...run, cloned, skip: [...skip], message: `taking ${choice.withdraw.length} ride(s) back to the étable` })
      return { withdraw: choice.withdraw }
    }
    if (!choice.pick) {
      const why = choice.passed.length ? ` (${choice.passed.length} passed over: ${choice.passed[0]!.why})` : ''
      runs.set(key, { ...run, on: false, cloned, skip: [...skip], message: `no cloning left to make${why}` })
      yield* Effect.logInfo(`cloning ${species}: run over after ${cloned} cloning(s)${why}`)
      return null
    }
    const { aId, bId, a, b, color } = choice.pick
    yield* repo.enqueueCommands(species, [{ kind: 'clone', payload: { a, b, aId, bId, color } }])
    runs.set(key, { ...run, cloned, skip: [...skip], message: `cloning ${aId} × ${bId} (${color})` })
    yield* Effect.logInfo(`cloning ${species}: cloning ${aId} × ${bId} (${color})`)
    return { pick: choice.pick }
  })
