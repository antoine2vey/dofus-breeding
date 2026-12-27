// What the first screen says: the one thing the player must know, worst first. Pure.

import type { Forecast } from '@dd/core'
import { day } from './format.js'
import type { DesktopStatus, GameRestart, LiveFeed } from './types.js'

type Failed = 'failed' | 'will-not-close' | 'return-failed'
type Lacking = ReadonlyArray<{ readonly bar: number; readonly paddock: number }>

/** Something the player can act on. */
export type Problem =
  /** The engine does not answer. */
  | { readonly kind: 'lost' }
  | {
      readonly kind: 'relaunch-failed'
      readonly why: Failed
      readonly since: number
    }
  | { readonly kind: 'game-closed' }
  /** `note`: what the app knows of it. */
  | { readonly kind: 'game-unread'; readonly note: string | null }
  /** The companion is down, or gave up acting. */
  | { readonly kind: 'idle' }
  | { readonly kind: 'halted'; readonly why: string }
  | { readonly kind: 'supply-halt'; readonly text: string }
  | {
      readonly kind: 'budget'
      readonly short: number
      readonly retryAt: number
      readonly lacking: Lacking
    }
  | {
      readonly kind: 'extracts'
      readonly lacking: Lacking
      /** What came of buying some. */
      readonly text: string | null
      readonly purchasesOff: boolean
    }
  | { readonly kind: 'check'; readonly text: string }
  /** Waits for the player's word before its next step. */
  | { readonly kind: 'held'; readonly text: string }
  | { readonly kind: 'stopped'; readonly enclos: number }
  | { readonly kind: 'dry'; readonly captures: Forecast['captures'] }

export type State =
  | Problem
  | { readonly kind: 'complete' }
  | {
      readonly kind: 'restarting'
      readonly why: Exclude<GameRestart['kind'], Failed>
      readonly since: number
    }
  | {
      readonly kind: 'calm'
      readonly enclos: { readonly at: number; readonly measured: boolean } | null
      /** What goes on when no enclos has a time. */
      readonly doing: 'trip' | 'breeding' | 'cloning' | { readonly pausedUntil: number } | null
    }

export interface Verdict {
  readonly state: State
  /** The worst problem after `state`. */
  readonly next: Problem | null
}

export interface World {
  /** Null: nothing received yet. */
  readonly feed: LiveFeed | null
  /** Null on the hosted version. */
  readonly status: DesktopStatus | null
  /** The engine has not answered for a while. */
  readonly lost: boolean
  /** The companion has been down for a while: it is for a moment each time the options change. */
  readonly companionDown: boolean
  /** Colours obtained, of `total`. */
  readonly owned: number
  readonly total: number
  readonly now: number
}

export type Tone = 'red' | 'amber' | 'grey' | 'white'
const TONE: Record<State['kind'], Tone> = {
  lost: 'red',
  'relaunch-failed': 'red',
  'game-closed': 'red',
  'game-unread': 'red',
  idle: 'red',
  halted: 'red',
  'supply-halt': 'amber',
  budget: 'amber',
  extracts: 'amber',
  check: 'amber',
  held: 'amber',
  stopped: 'grey',
  dry: 'amber',
  complete: 'white',
  restarting: 'white',
  calm: 'white'
}
export const toneOf = (s: State): Tone => TONE[s.kind]

const TITLE: Record<Exclude<State['kind'], 'extracts'>, string> = {
  lost: 'L’app ne répond plus.',
  'relaunch-failed': 'Dofus ne se relance pas.',
  'game-closed': 'Dofus est fermé.',
  'game-unread': 'Dofus n’est plus lu.',
  idle: 'L’app n’agit plus en jeu.',
  halted: 'L’élevage s’est arrêté.',
  'supply-halt': 'Achats bloqués.',
  budget: 'Budget du jour atteint.',
  check: 'À vérifier.',
  held: 'À vérifier.',
  stopped: 'Élevage arrêté.',
  dry: 'Plus rien à croiser.',
  complete: 'Toutes les couleurs sont là.',
  restarting: 'Dofus redémarre.',
  calm: 'Tout va bien.'
}
export const titleOf = (s: State): string =>
  s.kind === 'extracts' ? lackingText(s.lacking).join(' ') : TITLE[s.kind]

/** By bridge bar kind. */
const OF_BAR = [
  'de Sérénité en baisse',
  'de Sérénité en hausse',
  'd’Endurance',
  'de Maturité',
  'd’Amour',
  'd’XP'
]

/** « L’enclos 3 », « n’a plus de Maturité. »: the enclos apart, for a link to them. */
export const lackingText = (lacking: Lacking): readonly [who: string, what: string] => {
  const paddocks = [...new Set(lacking.map((l) => l.paddock))]
  const bars = [...new Set(lacking.map((l) => l.bar))].sort((a, b) => a - b)
  const none = `plus ${bars.map((b) => OF_BAR[b] ?? 'd’extraits').join(' ni ')}.`
  if (paddocks.length === 1) return [`L’enclos ${paddocks[0]}`, `n’a ${none}`]
  const who = `${paddocks.length} enclos`
  return bars.length === 1 ? [who, `n’ont ${none}`] : [who, 'manquent d’extraits.']
}

/** The times of the enclos hold only while the breeding goes on. */
export const goesOn = (s: State): boolean =>
  s.kind === 'calm' || (toneOf(s) === 'amber' && s.kind !== 'dry' && s.kind !== 'held')

/** After a planned pause, the longest the game takes to be read again (src/Pause.ts). */
const RETURN_MS = 12 * 60_000

const hasFailed = (kind: GameRestart['kind']): kind is Failed =>
  kind === 'failed' || kind === 'will-not-close' || kind === 'return-failed'

const held = ({ cycle }: LiveFeed): boolean => !!(cycle?.holdSteps?.length || cycle?.hold)

/** Worst first. */
const problemsOf = (feed: LiveFeed, w: World): Problem[] => {
  const { status, now } = w
  const { cycle } = feed
  const open = feed.problems.filter((p) => p.level === 'problem')
  const take = (match: (p: (typeof open)[number]) => boolean) => {
    const i = open.findIndex(match)
    return i < 0 ? undefined : open.splice(i, 1)[0]
  }
  const out: Problem[] = []

  const restart = status?.game.restart
  if (restart && hasFailed(restart.kind))
    out.push({ kind: 'relaunch-failed', why: restart.kind, since: restart.since })

  const automate = status?.options.automate ?? true
  const unread = take((p) => p.key === 'game')
  const paused = feed.pausedUntil !== null && now < feed.pausedUntil + RETURN_MS
  if (!restart && !paused) {
    // Dry, the player may well have closed it.
    const needed = !!cycle?.on && !cycle.dry && automate
    if (status && !status.game.running && (unread || needed)) out.push({ kind: 'game-closed' })
    else if (unread) out.push({ kind: 'game-unread', note: status?.game.note ?? null })
  }
  if (take((p) => p.key === 'keep-alive') || w.companionDown) out.push({ kind: 'idle' })

  const halted = take((p) => p.key.startsWith('halted:'))
  if (halted || cycle?.halted)
    out.push({
      kind: 'halted',
      why: (cycle?.halted ? cycle.message : (halted?.text ?? '')).replace(/^arrêté : /, '')
    })

  const supplyHalt = take((p) => p.key === 'supply-halt')
  if (supplyHalt) out.push({ kind: 'supply-halt', text: supplyHalt.text })

  const budget = take((p) => p.about?.kind === 'budget')?.about
  const extracts = take((p) => p.about?.kind === 'extracts')?.about
  const lacking = extracts?.kind === 'extracts' ? extracts.lacking : []
  if (budget?.kind === 'budget') out.push({ ...budget, lacking })
  else if (lacking.length)
    out.push({
      kind: 'extracts',
      lacking,
      text: take((p) => p.key === 'supply')?.text ?? null,
      purchasesOff: status?.options.restock === false
    })

  for (const { text } of open) out.push({ kind: 'check', text })
  // The page has no way to hold a step any more, but one may still be from before.
  if (cycle?.on && !cycle.dry && held(feed) && cycle.message.startsWith('en pause'))
    out.push({ kind: 'held', text: cycle.message })

  if (!halted && !cycle?.halted && !(cycle?.on && automate))
    out.push({ kind: 'stopped', enclos: feed.enclos.filter((e) => e.gameId).length })
  if (cycle?.on && cycle.dry && w.owned < w.total)
    out.push({ kind: 'dry', captures: feed.forecast?.captures ?? [] })
  return out
}

/** The next enclos to finish. When a step is held an enclos takes no new mounts: the wave ends with
 *  its last one. */
const nextEnclos = (feed: LiveFeed): { at: number; measured: boolean } | null => {
  const etas = feed.wave.enclos.flatMap((e) => (e.phase !== 'done' && e.eta ? [e.eta] : []))
  etas.sort((a, b) => a.waveMs - b.waveMs)
  const eta = held(feed) ? etas.at(-1) : etas[0]
  return eta ? { at: feed.now + eta.waveMs, measured: eta.measured } : null
}

const quietState = (feed: LiveFeed, { status, now }: World): State => {
  if (feed.cycle?.dry) return { kind: 'complete' }
  const restart = status?.game.restart
  if (restart && !hasFailed(restart.kind))
    return { kind: 'restarting', why: restart.kind, since: restart.since }
  return {
    kind: 'calm',
    enclos: nextEnclos(feed),
    doing: feed.problems.some((p) => p.key === 'supply-trip')
      ? 'trip'
      : feed.pausedUntil !== null && now < feed.pausedUntil
        ? { pausedUntil: feed.pausedUntil }
        : feed.breeding?.on
          ? 'breeding'
          : feed.cloning?.on
            ? 'cloning'
            : null
  }
}

export const verdictOf = (w: World): Verdict => {
  if (w.lost || !w.feed) return { state: { kind: 'lost' }, next: null }
  const [worst, next] = problemsOf(w.feed, w)
  return { state: worst ?? quietState(w.feed, w), next: next ?? null }
}

const BUDGET_STEP = 200_000
/** The daily budget that covers what is short. */
export const raisedBudget = (budget: number, short: number): number =>
  budget + Math.max(1, Math.ceil(short / BUDGET_STEP)) * BUDGET_STEP

/** What the herd as it stands will give, from the games the engine plays; null when nothing says so
 *  or the breeding does not go on. */
export const outlookOf = (
  state: State,
  f: Forecast | null | undefined,
  now: number
): { readonly result: string; readonly luck: string | null } | null => {
  if (!f || !(goesOn(state) || state.kind === 'restarting')) return null
  const end = f.at + f.endMs.mid
  if (!f.gained.mid || end < now) return null
  const owned = f.total - f.missing
  const between = (a: string, b: string) =>
    a === b ? null : `Selon la chance, entre ${a} et ${b}.`
  const counts = between(String(owned + f.gained.low), String(owned + f.gained.high))
  const first = `le ${day(Math.max(now, f.at + f.endMs.low))}`
  const latest = `le ${day(f.at + f.endMs.high)}`
  return f.gained.mid === f.missing
    ? {
        result: `toutes vers le ${day(end)}`,
        // A game that ran dry never gets them all, and one cut at the horizon ends later than it.
        luck:
          f.all + f.unfinished < f.games
            ? counts
            : f.unfinished
              ? `Selon la chance, dès ${first} ou après ${latest}.`
              : between(first, latest)
      }
    : {
        result: `${owned + f.gained.mid} sur ${f.total} vers le ${day(end)}`,
        luck: counts
      }
}
