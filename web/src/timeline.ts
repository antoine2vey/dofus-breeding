// What the app does now and what comes next, for the first screen while all is well and for the page
// behind it. Only what the engine knows or can work out: a time that is a guess is written as one.
// Pure.

import { WAVE_STAT_MAX } from '@dd/core'
import { atHour, day, hour, lasting } from './format.js'
import type { LiveFeed, WaveEta } from './types.js'
import { type Outlook, outlookOf } from './verdict.js'

export type StepKind =
  | 'endurance'
  | 'maturite'
  | 'serenite'
  | 'amour'
  | 'pret'
  | 'croisements'
  | 'clonages'
  | 'montures'
  | 'recharge'
  | 'achat'
  | 'fabrication'
  | 'pause'
  | 'retour'
  | 'recap'
  | 'capture'
  | 'couleur'
  | 'toutes'
  | 'rien'

/** `about`: a guess. `day`: only the day is known, and that is a guess too. */
export interface At {
  readonly at: number
  readonly about?: boolean
  readonly day?: boolean
}

export interface Step {
  readonly kind: StepKind
  readonly title: string
  /** `now`: under way. `next`: as soon as the one before it is over. */
  readonly when: At | 'now' | 'next'
  /** What more there is to say of it. */
  readonly note?: string
  /** The mount to show. */
  readonly color?: string
  /** The two being crossed. */
  readonly pair?: readonly [string, string]
}

export interface Timeline {
  /** The one shown large: what goes on, else what comes first. */
  readonly hero: Step
  readonly rows: ReadonlyArray<Step>
  /** The next colour, when there is room for it under the rows. */
  readonly color: Step | null
  /** Everything known, in order. */
  readonly today: ReadonlyArray<Step>
  readonly later: ReadonlyArray<Step>
}

export interface TimelineWorld {
  readonly now: number
  /** The colours obtained. */
  readonly owned: ReadonlySet<string>
  readonly total: number
  /** The recap is sent somewhere. */
  readonly recap: boolean
}

const MIN = 60_000
/** Enclos that finish this close to each other are one step. */
const TOGETHER_MS = 5 * MIN
/** How long a colour just born stays the news. */
export const BORN_MS = 2 * MIN
const RECAP_HOUR = 9
const ROWS = 3

/** By bridge bar kind. */
const BAR = ['Sérénité en baisse', 'Sérénité en hausse', 'Endurance', 'Maturité', 'Amour', 'XP']

const list = (xs: ReadonlyArray<string | number>): string =>
  xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} et ${xs.at(-1)}`
const enclosList = (ids: ReadonlyArray<number>) => `enclos ${list([...ids].sort((a, b) => a - b))}`
const capital = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`

/** Something that happens to one enclos. */
interface Due extends At {
  readonly kind: StepKind
  readonly enclos: number
  /** The mounts that come after those in it now. */
  readonly following?: boolean
}

const PHASE_TITLE: Partial<Record<StepKind, string>> = {
  endurance: 'en endurance',
  maturite: 'en maturité',
  serenite: 'en sérénité',
  amour: 'en amour'
}

/** The same thing at nearly the same time in several enclos is one step, at the time of the last. */
const together = (due: ReadonlyArray<Due>): Step[] => {
  const groups: Due[][] = []
  for (const d of [...due].sort((a, b) => a.at - b.at)) {
    const same = groups.find(
      ([g]) => g!.kind === d.kind && g!.following === d.following && d.at - g!.at <= TOGETHER_MS
    )
    if (same) same.push(d)
    else groups.push([d])
  }
  return groups.map((g) => {
    const { kind, following } = g[0]!
    const who = capital(enclosList(g.map((d) => d.enclos)))
    return {
      kind,
      title: `${who} ${PHASE_TITLE[kind] ?? (g.length > 1 ? 'prêts' : 'prêt')}`,
      when: { at: g.at(-1)!.at, ...(g.some((d) => d.about) ? { about: true } : {}) },
      ...(following ? { note: 'tour suivant' } : {})
    }
  })
}

/** Do the enclos take new mounts? Not while a step is held. */
const refills = ({ cycle }: LiveFeed): boolean =>
  !!cycle?.on && !cycle.holdSteps?.length && !cycle.hold

/** Is the time an enclos is ready more than a guess? Only its last phase is all measured. */
export const readyMeasured = (phase: string, eta: WaveEta): boolean =>
  eta.measured && phase === 'love'

/** The next change of each enclos, when its mounts are ready, and the ones after them. */
const enclosDue = (feed: LiveFeed, now: number): Due[] => {
  const mounts = new Map(feed.mounts.map((m) => [m.id, m]))
  return feed.wave.enclos.flatMap(({ enclosId, phase, eta, roundMs, mountIds }): Due[] => {
    if (phase === 'done' || !eta) return []
    const place = feed.enclos.find((e) => e.id === enclosId)
    const enclos = Number(place?.gameId) || enclosId
    const about = eta.measured ? {} : { about: true }
    const ready = Math.max(now, feed.now + eta.waveMs)
    // Its own: in calm some of them wait in the étable.
    const inside = mountIds.flatMap((id) => mounts.get(id) ?? [])
    const tired = !inside.length || inside.some((m) => m.stats.endurance < WAVE_STAT_MAX)
    const next: StepKind | null =
      phase === 'calm'
        ? tired
          ? 'endurance'
          : 'maturite'
        : phase === 'build'
          ? 'serenite'
          : phase === 'warm'
            ? 'amour'
            : null
    return [
      ...(next
        ? [{ kind: next, enclos, at: Math.max(now, feed.now + eta.phaseMs), ...about }]
        : []),
      { kind: 'pret', enclos, at: ready, ...(readyMeasured(phase, eta) ? {} : { about: true }) },
      ...(refills(feed)
        ? [{ kind: 'pret' as const, enclos, at: ready + roundMs, about: true, following: true }]
        : [])
    ]
  })
}

/** An enclos is without mounts: the next ones go in as soon as they can. */
const hasFree = (feed: LiveFeed): boolean => {
  if (!refills(feed)) return false
  const raising = new Set(feed.wave.enclos.filter((e) => e.phase !== 'done').map((e) => e.enclosId))
  return feed.enclos.some((e) => Number(e.gameId) > 0 && !raising.has(e.id))
}

const progress = (done: number, total: number | null) =>
  total ? `${Math.min(done + 1, total)} sur ${total}` : undefined

/** What goes on in the game. */
const underWay = (feed: LiveFeed, { now, owned }: TimelineWorld): Step | null => {
  const { doing, born } = feed
  if (feed.pausedUntil !== null && now < feed.pausedUntil)
    return {
      kind: 'pause',
      title: 'En pause',
      when: 'now',
      note: `retour à ${hour(feed.pausedUntil)}`
    }
  const trip = feed.problems.find((p) => p.key === 'supply-trip')
  if (trip) {
    // Without more, it only ends one that was cut: nothing says something is bought.
    if (trip.about?.kind !== 'trip') return { kind: 'retour', title: 'Ravitaillement', when: 'now' }
    const { craft, bars } = trip.about
    return {
      kind: craft ? 'fabrication' : 'achat',
      title: craft ? 'Fabrication d’extraits' : 'Achat d’extraits',
      when: 'now',
      ...(bars.length && bars.length < 3 ? { note: list(bars.map((b) => BAR[b]!)) } : {})
    }
  }
  if (born && now - born.at < BORN_MS)
    return {
      kind: 'couleur',
      title: `${born.color} est né`,
      when: 'now',
      // The list of colours obtained is read a moment later.
      note: `nouvelle couleur${owned.has(born.color) ? `, la ${owned.size}${owned.size > 1 ? 'e' : 're'}` : ''}`,
      color: born.color
    }
  if (doing?.kind === 'breed' || doing?.kind === 'clone') {
    const { done, total } = doing
    const [kind, one, many] =
      doing.kind === 'breed'
        ? (['croisements', 'croisement', 'Croisements'] as const)
        : (['clonages', 'clonage', 'Clonages'] as const)
    const note = progress(done, total)
    return {
      kind,
      title: total ? `${total} ${one}${total > 1 ? 's' : ''}` : many,
      when: 'now',
      ...(note ? { note } : {}),
      ...(doing.kind === 'breed' && doing.pair ? { pair: doing.pair } : {})
    }
  }
  if (doing?.kind === 'fill') return { ...NEW_MOUNTS, when: 'now', note: enclosList(doing.enclos) }
  const refuel = feed.problems.flatMap((p) => (p.about?.kind === 'refuel' ? [p.about] : []))[0]
  return refuel
    ? {
        kind: 'recharge',
        title: 'Recharge des jauges',
        when: 'now',
        note: enclosList([refuel.paddock])
      }
    : null
}

const CLONINGS: Step = { kind: 'clonages', title: 'Clonages', when: 'next' }
const NEW_MOUNTS: Step = { kind: 'montures', title: 'Nouvelles montures', when: 'next' }

/** What follows at once. */
const following = (feed: LiveFeed): Step[] => {
  const { doing } = feed
  if (doing?.kind !== 'breed' && doing?.kind !== 'clone') return []
  return [
    ...(doing.kind === 'breed' && doing.clones ? [CLONINGS] : []),
    ...(hasFree(feed) ? [NEW_MOUNTS] : [])
  ]
}

const nextRecap = (now: number): number => {
  const at = new Date(now)
  at.setHours(RECAP_HOUR, 0, 0, 0)
  if (at.getTime() <= now) at.setDate(at.getDate() + 1)
  return at.getTime()
}

const nextColor = ({ forecast: f }: LiveFeed, { now, owned }: TimelineWorld): Step | null => {
  const next = f?.first.find((c) => !owned.has(c.color))
  return next
    ? {
        kind: 'couleur',
        title: 'Nouvelle couleur',
        when: { at: Math.max(now, f!.at + next.ms), about: true, day: true },
        note: next.color,
        color: next.color
      }
    : null
}

/** Where the herd as it stands gets to. */
const theEnd = (feed: LiveFeed, outlook: Outlook | null, total: number): Step[] => {
  const f = feed.forecast
  if (!f || !outlook) return []
  const when = { at: f.at + f.endMs.mid, about: true, day: true }
  if (f.gained.mid === f.missing) return [{ kind: 'toutes', title: `Les ${total} couleurs`, when }]
  return f.captures.length ? [{ kind: 'capture', title: 'Montures à capturer', when }] : []
}

/** While all is well (verdict.ts, `calm`). */
export const timelineOf = (feed: LiveFeed, w: TimelineWorld): Timeline => {
  const { now } = w
  const current = underWay(feed, w)
  const due = enclosDue(feed, now)
  const timed = together(due)
  const ready = timed.filter((s) => s.kind === 'pret')
  const after = current?.kind === 'pause' ? [] : following(feed)
  const color = nextColor(feed, w)
  const [hero, soon] = current ? [current, ready] : [ready[0], ready.slice(1)]
  const rows = [...after, ...soon].slice(0, Math.max(ROWS - 1, after.length + 1))

  const dated: Step[] = [
    ...timed,
    ...(current?.kind === 'pause'
      ? [{ kind: 'retour' as const, title: 'Retour en jeu', when: { at: feed.pausedUntil! } }]
      : []),
    ...(w.recap
      ? [{ kind: 'recap' as const, title: 'Récap sur Discord', when: { at: nextRecap(now) } }]
      : []),
    ...(color ? [color] : []),
    ...theEnd(feed, outlookOf({ kind: 'calm' }, feed.forecast, now), w.total)
  ].sort((a, b) => timeOf(a) - timeOf(b))
  const midnight = midnightIn(1, now)
  return {
    hero: hero ?? { kind: 'rien', title: 'Rien à faire', when: 'now' },
    rows,
    color: rows.length < ROWS && (hero || rows.length) ? color : null,
    today: [...(current ? [current] : []), ...after, ...dated.filter((s) => timeOf(s) < midnight)],
    later: dated.filter((s) => timeOf(s) >= midnight)
  }
}

const timeOf = (s: Step): number => (typeof s.when === 'string' ? 0 : s.when.at)

const midnightIn = (days: number, now: number): number => {
  const at = new Date(now)
  at.setHours(0, 0, 0, 0)
  at.setDate(at.getDate() + days)
  return at.getTime()
}

/** When, at the end of a row. */
export const whenText = (when: Step['when'], now: number): string => {
  if (when === 'now') return 'maintenant'
  if (when === 'next') return 'ensuite'
  if (when.day)
    return when.at < midnightIn(1, now)
      ? 'bientôt'
      : when.at < midnightIn(2, now)
        ? 'vers demain'
        : `vers le ${day(when.at)}`
  const weekday =
    when.at < midnightIn(2, now)
      ? ''
      : `${new Date(when.at).toLocaleDateString('fr-FR', { weekday: 'long' })} `
  return `${weekday}${when.about ? 'vers ' : ''}${hour(when.at)}`
}

/** The line under the step shown large. */
export const heroText = ({ kind, when, note }: Step, now: number): string => {
  if (typeof when !== 'string')
    return when.at - now < MIN / 2
      ? 'd’un instant à l’autre'
      : `${atHour(when.at, now, !when.about)}, dans ${lasting(when.at - now)}`
  if (kind === 'rien') return 'l’élevage continue seul'
  if (kind === 'pause' || kind === 'couleur') return note ?? ''
  return note ? `maintenant, ${note}` : 'maintenant'
}
