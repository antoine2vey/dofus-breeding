// What happened, told on Discord: a colour born for the first time, a finished round of births, and
// the day's recap. Each is worked out from stored facts and queued under a key of its own, so doing
// it again after a restart adds nothing.

import { readFileSync } from 'node:fs'
import { byNameOf, colorsOf, genOf, type Ledger, SPECIES, type Species } from '@dd/core'
import { Effect } from 'effect'
import { Repo } from './Repo.js'
import { colorKey } from './repo/outbox.js'

/** « 1 naissance », « 5 naissances ». */
const count = (n: number, one: string, many = `${one}s`) =>
  `${String(n).replace(/\B(?=(\d{3})+$)/g, ' ')} ${n < 2 ? one : many}`

export const colorText = (
  species: Species,
  color: string,
  sex: string | null,
  owned: number
): string => {
  const sign = sex === 'M' ? ' ♂' : sex === 'F' ? ' ♀' : ''
  return `${SPECIES[species].icon} 🏆 Nouvelle couleur : **${color}**${sign} (génération ${genOf(species, color)}) · ${owned}/${colorsOf(species).length}`
}

/** `color` null: born, but not read yet. */
export interface Birth {
  readonly color: string | null
  readonly intended: string
}

export const roundText = (species: Species, births: ReadonlyArray<Birth>): string => {
  const wanted = births.filter((b) => b.color === b.intended).length
  const byColor = new Map<string, number>()
  for (const { color } of births) {
    const name = color ?? 'couleur pas encore lue'
    byColor.set(name, (byColor.get(name) ?? 0) + 1)
  }
  return [
    `${SPECIES[species].icon} 🍼 Accouplements terminés : ${count(births.length, 'naissance')}, ${wanted || 'aucune'} de la couleur visée`,
    ...[...byColor].sort((a, b) => b[1] - a[1]).map(([name, n]) => `• ${n} × ${name}`)
  ].join('\n')
}

export interface Recap {
  readonly births: number
  readonly clonings: number
  readonly colors: ReadonlyArray<{ readonly species: Species; readonly color: string }>
  /** null: not known. */
  readonly kamas: number | null
}

export const recapText = ({ births, clonings, colors, kamas }: Recap): string => {
  const names = colors.map((c) => `${SPECIES[c.species].icon} ${c.color}`).join(', ')
  const lines = [
    ...(births ? [count(births, 'naissance')] : []),
    ...(clonings ? [count(clonings, 'clonage')] : []),
    ...(colors.length
      ? [`${count(colors.length, 'nouvelle couleur', 'nouvelles couleurs')} : ${names}`]
      : []),
    ...(kamas ? [`${count(kamas, 'kama dépensé', 'kamas dépensés')}`] : [])
  ]
  const title = '☀️ Récap des dernières 24 h'
  return lines.length
    ? [title, ...lines.map((l) => `• ${l}`)].join('\n')
    : `${title} : rien de nouveau`
}

interface Cross {
  readonly payload: string
  readonly state: string
  readonly result?: string | null
}

/** The children of a cross that is done, by uuid; null: one the companion could not tell. */
const childrenOf = (c: Pick<Cross, 'result'>): ReadonlyArray<string | null> => {
  const children = c.result && (JSON.parse(c.result) as { children?: unknown }).children
  return Array.isArray(children) && children.length ? children : [null]
}

/** On every read: the colours it, or the end of a cross, shows born for the first time. */
export const queueNewColors = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const fresh = yield* repo.colorsToAnnounce(species)
    if (!fresh.length) return
    const known = byNameOf(species)
    const owned = (yield* repo.getAchievements(species)).filter((c) => known.has(c)).length
    // Two at once: the first is one colour short of the second.
    for (const [i, { color, sex }] of fresh.entries())
      yield* repo.queueMessage(
        colorKey(species, color),
        colorText(species, color, sex, owned - fresh.length + i + 1)
      )
  })

/** A breeding run that ended by itself, `crosses` the commands queued during it. Never fails: the run
 *  is stored as over after this, and would go on for good. */
export const queueRound = (species: Species, startedAt: number, crosses: ReadonlyArray<Cross>) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const colorOf = new Map((yield* repo.allMounts).map((m) => [m.gameUuid, m.color]))
    const births = crosses
      .filter((c) => c.state === 'done')
      .flatMap((c) => {
        const { intended } = JSON.parse(c.payload) as { intended: string }
        return childrenOf(c).map((uuid) => ({
          color: (uuid && colorOf.get(uuid)) || null,
          intended
        }))
      })
    if (births.length)
      yield* repo.queueMessage(`round:${species}:${startedAt}`, roundText(species, births))
  }).pipe(Effect.catchAllCause((cause) => Effect.logError('round message failed', cause)))

const RECAP_HOUR = 9

/** The day the recap due at `now` covers, 9:00 to 9:00 on this PC's clock; null before 9:00. */
export const recapWindow = (now: number) => {
  const to = new Date(now)
  to.setHours(RECAP_HOUR, 0, 0, 0)
  if (now < to.getTime()) return null
  // By the calendar, not 24 h: the day the clocks change has 23 or 25.
  const from = new Date(to)
  from.setDate(from.getDate() - 1)
  const two = (n: number) => String(n).padStart(2, '0')
  const day = `${to.getFullYear()}-${two(to.getMonth() + 1)}-${two(to.getDate())}`
  return { key: `recap:${day}`, from: from.getTime(), to: to.getTime() }
}

/** Kamas spent in [from, to), from the companion's accounts; null when they cannot be read. */
const kamasSpent = (file: string | undefined, from: number, to: number): number | null => {
  if (!file) return null
  try {
    // In one go: the companion cannot replace the file while it is open here.
    const { ledger } = JSON.parse(readFileSync(file, 'utf8')) as { ledger: Ledger }
    return ledger.spent
      .filter((s) => s.at >= from && s.at < to)
      .reduce((sum, s) => sum + s.kamas, 0)
  } catch {
    return null
  }
}

/** Kamas spent on the calendar day before today, on this PC's clock; null when not known. */
export const spentYesterday = (now: number): number | null => {
  const to = new Date(now)
  to.setHours(0, 0, 0, 0)
  const from = new Date(to)
  from.setDate(from.getDate() - 1)
  return kamasSpent(process.env.SPENDING_FILE, from.getTime(), to.getTime())
}

export const queueRecap = (now: number) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const due = recapWindow(now)
    if (!due || (yield* repo.hasMessage(due.key))) return
    const { key, from, to } = due
    const done = yield* repo.labDoneBetween(from, to)
    const recap: Recap = {
      births: done.filter((c) => c.kind === 'breed').flatMap(childrenOf).length,
      clonings: done.filter((c) => c.kind === 'clone').length,
      colors: yield* repo.colorsAnnounced(from, to),
      kamas: kamasSpent(process.env.SPENDING_FILE, from, to)
    }
    yield* repo.queueMessage(key, recapText(recap), now)
  })
