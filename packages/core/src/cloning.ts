// Cloning run: which of the planner's clonings the game should do next, and — once the game has
// done one — which of the two rows is the ride it kept. Pure.
//
// The planner (recommend → assistantPlan.nextStep.clone) pairs same-colour stérile mounts. In the
// game a cloning is made in the breeding window's cloning tab with both rides in the étable; the
// game checks generation, family and senility. It keeps ONE ride, fertile again, under the same
// name, and the other is gone. Names cannot tell the two rows apart, so the survivor is decided on
// what the game showed:
//   1. a read that still lists exactly one of the two uuids: that ride is the one kept;
//   2. else the cloning window's result ride, when its uuid is one of the two;
//   3. else the input whose facts match the result ride. The game gives the kept ride a NEW uuid
//      (seen 2026-12-15: both inputs leave the lists, the result is level 1, XP 0, fertile, with one
//      input's name and parent colours), so level and XP say nothing; it is matched on colour, then
//      name (when the two differ), then sex, then parent colours, then level and XP, then the first of the pair.

import type { CloneAction } from './assistant.js'
import { breedPairKey, LAB_GROUP } from './breeding.js'
import type { ReproStatus } from './recommend.js'

export interface CloneMount {
  readonly id: number
  readonly gameUuid: string | null
  readonly status: ReproStatus
  readonly keeper: boolean
  readonly enclosId: number | null
  /** When a game read last showed this mount; null = never this session. */
  readonly seenAt: number | null
}

export interface ClonePick {
  readonly aId: number
  readonly bId: number
  readonly a: string
  readonly b: string
  readonly color: string
  /** The second one's colour when it is another: the game keeps one of the two. */
  readonly otherColor?: string
}

export interface CloneChoice {
  /** The cloning to make now, when both rides are ready in the étable. */
  readonly pick?: ClonePick
  /** The clonings to make now, the pick first; no ride is in two of them. */
  readonly picks: ReadonlyArray<ClonePick>
  /** Rides of the first usable pair still in an enclos: take them back first. */
  readonly withdraw?: ReadonlyArray<number>
  /** Why the pairs ahead of the pick were passed over (for the app). */
  readonly passed: ReadonlyArray<{
    readonly aId: number
    readonly bId: number
    readonly why: string
  }>
}

export const clonePairKey = breedPairKey

export function pickClone(
  clones: ReadonlyArray<CloneAction>,
  mounts: ReadonlyArray<CloneMount>,
  opts: {
    readonly now: number
    readonly freshMs?: number
    readonly skip?: ReadonlySet<string>
    readonly max?: number
  }
): CloneChoice {
  const freshMs = opts.freshMs ?? 180_000
  const byId = new Map(mounts.map((m) => [m.id, m]))
  const passed: Array<{ aId: number; bId: number; why: string }> = []
  const picks: ClonePick[] = []
  const used = new Set<number>()
  for (const cl of clones) {
    if (picks.length >= (opts.max ?? LAB_GROUP)) break
    if (used.has(cl.aId) || used.has(cl.bId)) continue
    const why = (() => {
      if (cl.aId === cl.bId) return 'deux fois la même monture'
      if (opts.skip?.has(clonePairKey(cl.aId, cl.bId))) return 'a échoué plus tôt dans cette série'
      for (const id of [cl.aId, cl.bId]) {
        const m = byId.get(id)
        if (!m) return `monture ${id} inconnue`
        if (!m.gameUuid) return `monture ${id} non identifiée dans le jeu`
        if (m.keeper) return `monture ${id} à garder`
        if (m.status !== 'sterile') return `monture ${id} pas stérile`
        if (m.seenAt === null || opts.now - m.seenAt > freshMs)
          return `monture ${id} pas vue récemment`
      }
      return undefined
    })()
    if (why) {
      passed.push({ aId: cl.aId, bId: cl.bId, why })
      continue
    }
    const a = byId.get(cl.aId)!
    const b = byId.get(cl.bId)!
    const away = [a, b].filter((m) => m.enclosId !== null).map((m) => m.id)
    if (away.length && !picks.length) return { withdraw: away, picks, passed }
    if (away.length) break // the pairs after it could use up its other ride
    used.add(a.id).add(b.id)
    picks.push({
      aId: a.id,
      bId: b.id,
      a: a.gameUuid!,
      b: b.gameUuid!,
      color: cl.color,
      ...(cl.otherColor ? { otherColor: cl.otherColor } : {})
    })
  }
  return { ...(picks[0] ? { pick: picks[0] } : {}), picks, passed }
}

/** What the companion reports once a cloning landed. */
export interface CloneReport {
  /** Which of the two input uuids the confirming read still lists. */
  readonly listed: ReadonlyArray<string>
  /** The ride the cloning window showed as its result. */
  readonly result?: {
    readonly uuid: string
    readonly name?: string
    readonly sex: 'M' | 'F'
    readonly level: number
    readonly xp: number
    readonly color?: string
    /** The result ride's parent colours, as colour names. */
    readonly grandparents?: ReadonlyArray<string>
  }
}

export interface CloneFacts {
  readonly name?: string | null
  readonly color?: string
  readonly sex: 'M' | 'F'
  readonly grandparents?: ReadonlyArray<string | null>
  readonly level: number | null
  readonly xp: number | null
}

export type CloneOutcomeRows =
  | {
      readonly survivorId: number
      readonly consumedId: number
      readonly uuid: string
      readonly by: 'read' | 'window' | 'facts'
    }
  | { readonly error: string }

export function cloneSurvivor(
  input: { readonly aId: number; readonly bId: number; readonly a: string; readonly b: string },
  report: CloneReport,
  facts: { readonly a: CloneFacts; readonly b: CloneFacts }
): CloneOutcomeRows {
  const pair = (keepA: boolean, uuid: string, by: 'read' | 'window' | 'facts') =>
    keepA
      ? { survivorId: input.aId, consumedId: input.bId, uuid, by }
      : { survivorId: input.bId, consumedId: input.aId, uuid, by }
  const listed = report.listed.filter((u) => u === input.a || u === input.b)
  if (listed.length === 2) return { error: 'the game still lists both rides' }
  if (listed.length === 1) return pair(listed[0] === input.a, listed[0]!, 'read')
  const r = report.result
  if (!r) return { error: 'neither ride is listed and the cloning window showed no result' }
  if (r.uuid === input.a || r.uuid === input.b) return pair(r.uuid === input.a, r.uuid, 'window')
  // A new uuid: the input that looks like the result ride.
  const gpKey = (gs: ReadonlyArray<string | null>) =>
    gs
      .filter((g): g is string => !!g)
      .sort()
      .join('|')
  const score = (f: CloneFacts) => [
    r.color && f.color ? (f.color === r.color ? 0 : 1) : 0,
    r.name && f.name ? (f.name === r.name ? 0 : 1) : 0,
    f.sex === r.sex ? 0 : 1,
    r.grandparents?.length ? (gpKey(f.grandparents ?? []) === gpKey(r.grandparents) ? 0 : 1) : 0,
    f.level === null ? Infinity : Math.abs(f.level - r.level),
    f.xp === null ? Infinity : Math.abs(f.xp - r.xp)
  ]
  const sa = score(facts.a)
  const sb = score(facts.b)
  let keepA = true
  for (let i = 0; i < sa.length; i++)
    if (sa[i] !== sb[i]) {
      keepA = sa[i]! < sb[i]!
      break
    }
  return pair(keepA, r.uuid, 'facts')
}

/** What the game said of clonings of two colours, when they fail (the times) and once one worked. */
export interface AcrossColours {
  readonly works?: boolean
  readonly failedAt?: ReadonlyArray<number>
}
const ACROSS_FAILURES = 2
const ACROSS_RETRY_MS = 24 * 3600_000
/** Are clonings of two colours to be planned? Until one worked, two refusals stop them for a day. */
export const acrossAllowed = (x: AcrossColours | null, now: number): boolean =>
  !!x?.works ||
  (x?.failedAt ?? []).filter((t) => now - t < ACROSS_RETRY_MS).length < ACROSS_FAILURES
