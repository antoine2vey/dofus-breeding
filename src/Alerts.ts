// What is wrong right now, for the app's first screen and for Discord: the game lost, the autopilot
// stopped on a problem, actions that keep failing, and what the companion reports by itself (extracts
// missing, the keep-alive unavailable, purchases). A problem lasts: it is said once when it shows up.
// What the companion only informs of is an event, said each time. AlertsLive also sends whatever is
// queued.

import { randomUUID } from 'node:crypto'
import { type NoticeAbout, SPECIES, SPECIES_LIST, type Species } from '@dd/core'
import { Duration, Effect, Layer, Schedule } from 'effect'
import { cycleStatus } from './Cycle.js'
import { guard, stuckNow } from './Engine.js'
import { lastReadAt } from './LiveFeed.js'
import { queueRecap } from './News.js'
import { loseUnsettled, sendQueued } from './Outbox.js'
import { pausedUntil, RETURN_MS } from './Pause.js'
import { Repo } from './Repo.js'
import type { Announced } from './repo/outbox.js'
import { requireUserId, withUser } from './tenant.js'

export interface Problem {
  readonly key: string
  readonly level: 'problem' | 'info'
  readonly text: string
  readonly about?: NoticeAbout
}

/** No read for this long while the autopilot runs: the game or the companion is gone. */
const SILENT_MS = 3 * 60_000
/** The same problem coming back is not sent again within this long. */
const REPEAT_MS = 6 * 3600_000
const EVERY_MS = 30_000
/** After a start, the time for a problem that lasts to show again: until then none is over. */
const SETTLE_MS = 5 * 60_000

const ICON = { problem: '⚠️', info: 'ℹ️' } as const

const startedAt = Date.now()
/** What the companion said, by user, until it says it is over. */
interface Notice extends Omit<Problem, 'key'> {
  readonly at: number
}
const notices = new Map<string, Map<string, Notice>>()

/** The companion is away buying fuel: the breeding window is closed, so nothing is read. */
const TRIP = 'supply-trip'
/** Longer than any trip: past this, one still said to be under way hides nothing. */
const TRIP_MAX_MS = 45 * 60_000
export const readsPaused = (trip: { readonly at: number } | undefined, now: number): boolean =>
  trip !== undefined && now - trip.at < TRIP_MAX_MS

/** Several times an hour, and only for the page: Discord is not told. */
const REFUEL = 'refuel'

/** `text` null: over. An 'info' is queued for Discord here: by the next pass it may be gone. */
export const setNotice = (
  key: string,
  text: string | null,
  level: Problem['level'] = 'problem',
  about?: NoticeAbout
) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const mine = notices.get(uid) ?? new Map<string, Notice>()
    notices.set(uid, mine)
    const was = mine.get(key)
    if (text && level === 'info' && key !== REFUEL && was?.text !== text)
      yield* (yield* Repo).queueMessage(`notice:${key}:${randomUUID()}`, `${ICON.info} ${text}`)
    if (text) mine.set(key, { text, level, at: Date.now(), ...(about ? { about } : {}) })
    else mine.delete(key)
  })

const noticesOf = (uid: string): Problem[] =>
  [...(notices.get(uid) ?? [])].map(([key, { at: _at, ...said }]) => ({ key, ...said }))

/** The engine's own, for one species. */
const problemsIn = (species: Species, now: number) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const cycle = yield* cycleStatus(species)
    const out: Problem[] = []
    if (cycle?.on) {
      const silent = now - Math.max(lastReadAt(uid, species) ?? startedAt, startedAt)
      const until = pausedUntil()
      const away = until !== null && now < until + RETURN_MS
      // Dry, nothing waits for the game: the player may well have closed it.
      if (
        silent > SILENT_MS &&
        !cycle.dry &&
        !away &&
        !readsPaused(notices.get(uid)?.get(TRIP), now)
      )
        out.push({
          key: 'game',
          level: 'problem',
          text: `Aucune lecture du jeu depuis ${Math.round(silent / 60_000)} min : le jeu est-il lancé, fenêtre d'élevage ouverte ?`
        })
      const stuck = stuckNow(uid, species)
      if (stuck.length)
        out.push({
          key: 'stuck',
          level: 'problem',
          text: `${stuck.length} action(s) échouent à répétition et sont laissées de côté 15 min`
        })
      if (cycle.blocked)
        out.push({
          key: `blocked:${cycle.startedAt}:${cycle.rounds}`,
          level: 'problem',
          text: `Pilote auto : ${cycle.message}`
        })
      if (cycle.dry)
        out.push({
          // A step was started between two dry spells.
          key: `over:${cycle.startedAt}:${cycle.rounds}`,
          level: 'info',
          text: "Plus rien à accoupler, cloner ou élever : l'élevage reprendra seul après une capture"
        })
    }
    if (cycle && !cycle.on && cycle.halted)
      out.push({
        key: `halted:${cycle.startedAt}`,
        level: 'problem',
        text: `Pilote auto ${cycle.message}`
      })
    return out
  })

/** What the page shows for a species: its own problems, and all the companion says. */
export const problemsOf = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    return [...(yield* problemsIn(species, Date.now())), ...noticesOf(uid)]
  })

/** The problems to announce now, given when each was last announced. Updates `sent`. Not `settled`
 *  (just started): one not seen may still be there. */
export const toAnnounce = (
  problems: ReadonlyArray<Problem>,
  sent: Map<string, { at: number; active: boolean }>,
  now: number,
  settled = true
): { readonly fresh: Problem[]; readonly over: string[] } => {
  const keys = new Set(problems.map((p) => p.key))
  const over = settled ? [...sent].filter(([k, s]) => s.active && !keys.has(k)).map(([k]) => k) : []
  for (const k of over) sent.set(k, { ...sent.get(k)!, active: false })
  const fresh = problems.filter((p) => {
    const s = sent.get(p.key)
    return !s || (!s.active && now - s.at >= REPEAT_MS)
  })
  for (const p of problems) {
    const s = sent.get(p.key)
    sent.set(p.key, { at: fresh.includes(p) || !s ? now : s.at, active: true })
  }
  return { fresh, over }
}

/** Queue what is new among the current user's problems, and remember it as said. */
const announceProblems = (now: number) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const before = yield* repo.announced
    const settled = now - startedAt >= SETTLE_MS
    const after: Record<string, Announced[string]> = {}
    const messages: Array<{ key: string; content: string }> = []
    const say = (scope: string, icon: string, problems: ReadonlyArray<Problem>) => {
      const sent = new Map(before[scope] ?? [])
      const { fresh, over } = toAnnounce(problems, sent, now, settled)
      if (sent.size) after[scope] = [...sent]
      const lines = [
        ...fresh.map((p) => `${ICON[p.level]} ${p.text}`),
        ...(over.includes('game') ? ['✅ Le jeu répond de nouveau'] : [])
      ]
      if (lines.length)
        messages.push({ key: `alert:${scope}:${now}`, content: `${icon}${lines.join('\n')}` })
    }
    say(
      'companion',
      '',
      noticesOf(uid).filter((p) => p.level === 'problem')
    )
    for (const species of SPECIES_LIST)
      say(species, `${SPECIES[species].icon} `, yield* problemsIn(species, now))
    if (!messages.length && JSON.stringify(after) === JSON.stringify(before)) return
    yield* repo.announce(after, messages, now)
    for (const m of messages) yield* Effect.logInfo(`${m.key}: ${m.content}`)
  })

/** One pass: queue what is new, then send what waits. */
export const alertsPass = (now: number) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    for (const uid of yield* repo.liveUsers) {
      yield* guard('alert check', withUser(uid, announceProblems(now)))
      yield* guard('daily recap', withUser(uid, queueRecap(now)))
    }
    yield* guard('discord sending', sendQueued(now))
  })

export const AlertsLive = Layer.scopedDiscard(
  Effect.gen(function* () {
    yield* guard('discord outbox', loseUnsettled)
    const pass = guard(
      'alerts',
      Effect.suspend(() => alertsPass(Date.now()))
    )
    yield* Effect.forkScoped(Effect.repeat(pass, Schedule.spaced(Duration.millis(EVERY_MS))))
  })
)
