// What is wrong right now, for the app's first screen and for Discord: the game lost, the autopilot
// stopped on a problem, actions that keep failing, and what the companion reports by itself (extracts
// missing, the keep-alive unavailable, purchases). Each problem is sent to Discord once when it shows up.

import { SPECIES, SPECIES_LIST, type Species } from '@dd/core'
import { Duration, Effect, Layer, Schedule } from 'effect'
import { cycleStatus } from './Cycle.js'
import { Discord } from './Discord.js'
import { stuckNow } from './Engine.js'
import { lastReadAt } from './LiveFeed.js'
import { Repo } from './Repo.js'
import { requireUserId, withUser } from './tenant.js'

export interface Problem {
  readonly key: string
  readonly level: 'problem' | 'info'
  readonly text: string
}

/** No read for this long while the autopilot runs: the game or the companion is gone. */
const SILENT_MS = 3 * 60_000
/** The same problem coming back is not sent again within this long. */
const REPEAT_MS = 6 * 3600_000
const EVERY_MS = 30_000

const startedAt = Date.now()
/** What the companion said, by user, until it says it is over. */
interface Notice extends Pick<Problem, 'level' | 'text'> {
  readonly at: number
}
const notices = new Map<string, Map<string, Notice>>()

/** The companion is away buying fuel: the breeding window is closed, so nothing is read. */
const TRIP = 'supply-trip'
/** Longer than any trip: past this, one still said to be under way hides nothing. */
const TRIP_MAX_MS = 45 * 60_000
export const readsPaused = (trip: { readonly at: number } | undefined, now: number): boolean =>
  trip !== undefined && now - trip.at < TRIP_MAX_MS

/** `text` null: over. */
export const setNotice = (key: string, text: string | null, level: Problem['level'] = 'problem') =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const mine = notices.get(uid) ?? new Map<string, Notice>()
    notices.set(uid, mine)
    if (text) mine.set(key, { text, level, at: Date.now() })
    else mine.delete(key)
  })

export const problemsOf = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    const cycle = yield* cycleStatus(species)
    const out: Problem[] = []
    if (cycle?.on) {
      const silent = Date.now() - Math.max(lastReadAt(uid, species) ?? startedAt, startedAt)
      if (silent > SILENT_MS && !readsPaused(notices.get(uid)?.get(TRIP), Date.now()))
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
    }
    if (cycle && !cycle.on && cycle.halted)
      out.push({
        key: `halted:${cycle.startedAt}`,
        level: 'problem',
        text: `Pilote auto ${cycle.message}`
      })
    else if (cycle && !cycle.on && cycle.message.startsWith('terminé'))
      out.push({
        key: `over:${cycle.startedAt}`,
        level: 'info',
        text: `Pilote auto ${cycle.message}`
      })
    for (const [key, { level, text }] of notices.get(uid) ?? []) out.push({ key, level, text })
    return out
  })

/** The problems to announce now, given when each was last announced. Updates `sent`. */
export const toAnnounce = (
  problems: ReadonlyArray<Problem>,
  sent: Map<string, { at: number; active: boolean }>,
  now: number
): { readonly fresh: Problem[]; readonly over: string[] } => {
  const keys = new Set(problems.map((p) => p.key))
  const over = [...sent].filter(([k, s]) => s.active && !keys.has(k)).map(([k]) => k)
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

export const AlertsLive = Layer.scopedDiscard(
  Effect.gen(function* () {
    const repo = yield* Repo
    const discord = yield* Discord
    const sentBy = new Map<string, Map<string, { at: number; active: boolean }>>()

    const check = Effect.gen(function* () {
      for (const uid of yield* repo.liveUsers)
        for (const species of SPECIES_LIST) {
          const problems = yield* withUser(uid, problemsOf(species))
          const key = `${uid}:${species}`
          const sent = sentBy.get(key) ?? new Map()
          sentBy.set(key, sent)
          const { fresh, over } = toAnnounce(problems, sent, Date.now())
          const lines = [
            ...fresh.map((p) => `${p.level === 'problem' ? '⚠️' : 'ℹ️'} ${p.text}`),
            ...(over.includes('game') ? ['✅ Le jeu répond de nouveau'] : [])
          ]
          if (!lines.length) continue
          yield* Effect.logInfo(`alert ${species}: ${lines.join(' · ')}`)
          const url = yield* repo.webhookFor(uid)
          if (url) yield* discord.post(url, `${SPECIES[species].icon} ${lines.join('\n')}`)
        }
    }).pipe(Effect.catchAllCause((cause) => Effect.logError('alert check failed', cause)))

    yield* Effect.forkScoped(Effect.repeat(check, Schedule.spaced(Duration.millis(EVERY_MS))))
  })
)
