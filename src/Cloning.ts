// Backend side of the cloning run (packages/core/src/cloning.ts): start, stop, and one step on
// every bridge read. A step queues at most LAB_GROUP game clonings that share no ride, and only when
// the game is idle: no command open that could touch them, no closed raising wave under way, no
// breeding run, and every outcome of the last group applied (which row the game kept, which one is
// gone: Repo.trackClones). The planner is asked again after every group, so its pairs are chosen on
// the herd the game shows now. The run ends by itself when the planner has no cloning left the game
// can make.
//
// The run is stored in the database: a backend restart resumes it.

import { type AcrossColours, type ClonePick, clonePairKey, type Species } from '@dd/core'
import { Effect } from 'effect'
import { lastDone, planNow, shownSince } from './Breeding.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

export interface CloningRun {
  readonly on: boolean
  readonly startedAt: number
  readonly cloned: number
  /** Clonings of the run in all, those left to make included; absent before the first ones. */
  readonly total?: number
  readonly message: string
  /** Pairs that failed in the game during this run: never asked again in it. */
  readonly skip: ReadonlyArray<string>
}

/** After a cloning is confirmed, the longest to wait for a read that shows the kept ride fertile. */
const SETTLE_MS = 20_000

export const startCloning = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const run: CloningRun = {
      on: true,
      startedAt: Date.now(),
      cloned: 0,
      message: 'démarrés',
      skip: []
    }
    yield* repo.setRun(species, 'clone', run)
    return run
  })

export const stopCloning = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const prev = yield* cloningStatus(species)
    if (prev) yield* repo.setRun(species, 'clone', { ...prev, on: false, message: 'arrêtés' })
  })

export const cloningStatus = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    return yield* repo.getRun<CloningRun>(species, 'clone')
  })

interface Cmd {
  readonly kind: string
  readonly payload: string
  readonly state: string
  readonly acked_at?: number | null
  readonly last_error: string | null
  readonly result?: string | null
  readonly created_at?: number
}

const appliedOf = (c: Cmd) =>
  c.result
    ? (JSON.parse(c.result) as { applied?: { survivorId?: number; error?: string } }).applied
    : undefined

/** What the clonings of two colours among these said, kept: does the game do them? */
const learnAcross = (species: Species, recent: ReadonlyArray<Cmd>) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const known = (yield* repo.getRun<AcrossColours>(species, 'across')) ?? {}
    if (known.works) return true
    const tried = recent.filter(
      (c) => (JSON.parse(c.payload) as { otherColor?: unknown }).otherColor
    )
    const works = tried.some((c) => c.state === 'done' && appliedOf(c)?.survivorId !== undefined)
    const refused = tried.filter(
      (c) => c.state === 'failed' && !c.last_error?.startsWith('expired')
    )
    const failedAt = [
      ...new Set([...(known.failedAt ?? []), ...refused.flatMap((c) => c.created_at ?? [])])
    ]
    if (works) yield* Effect.logInfo(`cloning ${species}: the game clones two colours`)
    else if (failedAt.length > (known.failedAt ?? []).length)
      yield* Effect.logWarning(
        `cloning ${species}: a cloning of two colours failed: ${refused[0]!.last_error}`
      )
    if (works || failedAt.length)
      yield* repo.setRun(species, 'across', works ? { works } : { failedAt })
    return works
  })

/** Until the game has done one, a cloning of two colours goes alone, after those of one colour. */
const oneAtFirst = (picks: ReadonlyArray<ClonePick>, works: boolean): ReadonlyArray<ClonePick> => {
  if (works) return picks
  const same = picks.filter((p) => !p.otherColor)
  return same.length ? same : picks.slice(0, 1)
}

/**
 * One step of the run. `open`: the commands not yet settled; `recent`: clone commands of the run
 * (newest first). Returns what it queued, or null.
 */
export const runCloning = (
  species: Species,
  q: {
    open: ReadonlyArray<unknown>
    recent: ReadonlyArray<Cmd>
    waveRunning: boolean
    breedingOn: boolean
    now?: number
  }
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const run = yield* cloningStatus(species)
    const save = (r: CloningRun) => repo.setRun(species, 'clone', r)
    if (!run?.on) return null
    const now = q.now ?? Date.now()
    const hold = (message: string, extra: Partial<CloningRun> = {}) =>
      Effect.as(save({ ...run, ...extra, message }), null)
    if (q.waveRunning) return yield* hold('en attente de la fin de la vague')
    if (q.breedingOn) return yield* hold('en attente de la fin des accouplements')
    if (q.open.length) return yield* hold(`${q.open.length} action(s) encore en cours dans le jeu`)

    // Count this run's results; a failed pair is not asked again in it, nor one whose outcome the
    // engine could not decide (that pair is left to a person).
    const skip = new Set(run.skip)
    let cloned = 0
    for (const c of q.recent) {
      const p = JSON.parse(c.payload) as { aId?: number; bId?: number }
      const pair =
        typeof p.aId === 'number' && typeof p.bId === 'number' ? clonePairKey(p.aId, p.bId) : null
      if (c.state === 'done') {
        cloned++
        if (appliedOf(c)?.error && pair) skip.add(pair)
      } else if (c.state === 'failed' && !c.last_error?.startsWith('expired') && pair)
        skip.add(pair)
    }
    const last = lastDone(q.recent)
    if (last.some((c) => c.result && appliedOf(c) === undefined))
      return yield* hold('en attente du résultat du dernier clonage', { cloned, skip: [...skip] })

    const herd = (yield* repo.herd).filter((m) => m.species === species)
    // The kept rides must show as fertile again before planning on; usually the very next read.
    const settled = last.every((c) => {
      if (!c.acked_at || now - c.acked_at >= SETTLE_MS) return true
      const kept = herd.find((m) => m.id === appliedOf(c)?.survivorId)
      return shownSince(uid, kept, c.acked_at, (m) => m.status !== 'sterile')
    })
    if (!settled)
      return yield* hold('en attente de la lecture de la monture gardée', {
        cloned,
        skip: [...skip]
      })
    const works = yield* learnAcross(species, q.recent)
    const { clone: choice, toClone } = yield* planNow(species, herd, now, new Set(), skip)
    if (choice.withdraw) {
      for (const id of choice.withdraw) yield* repo.moveDrago(id, null)
      yield* save({
        ...run,
        cloned,
        skip: [...skip],
        message: `${choice.withdraw.length} monture(s) ramenée(s) à l'étable`
      })
      return { withdraw: choice.withdraw }
    }
    if (!choice.pick) {
      const why = choice.passed.length
        ? ` (${choice.passed.length} écarté(s) : ${choice.passed[0]!.why})`
        : ''
      yield* save({
        ...run,
        on: false,
        cloned,
        skip: [...skip],
        message: `plus aucun clonage à faire${why}`
      })
      yield* Effect.logInfo(`cloning ${species}: run over after ${cloned} cloning(s)${why}`)
      return null
    }
    const nameOf = (id: number) => herd.find((m) => m.id === id)?.name ?? `#${id}`
    const picks = oneAtFirst(choice.picks, works)
    const colours = (p: ClonePick) => (p.otherColor ? `${p.color} ou ${p.otherColor}` : p.color)
    yield* repo.enqueueCommands(
      species,
      picks.map(({ aId, bId, a, b, color, otherColor }) => ({
        kind: 'clone',
        payload: { a, b, aId, bId, color, ...(otherColor ? { otherColor } : {}) }
      }))
    )
    yield* save({
      ...run,
      cloned,
      total: cloned + toClone,
      skip: [...skip],
      message: picks.map((p) => `${nameOf(p.aId)} + ${nameOf(p.bId)} (${colours(p)})`).join(' · ')
    })
    for (const p of picks)
      yield* Effect.logInfo(`cloning ${species}: cloning ${p.aId} × ${p.bId} (${colours(p)})`)
    return { picks }
  })
