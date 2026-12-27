// Breeding run: which of the planner's crosses the game should do next. Pure.
//
// The planner (recommend → assistantPlan.nextStep.breed) ranks féconde pairs. In the game a cross
// is made in the breeding window's mating tab with both parents in the étable, and the game itself
// checks gauges, sex, family and senility. This picks the first ranked pair the game can take now:
//   - both parents identified in the game (game uuid) and seen in a read within `freshMs`, so the
//     status judged is the game's, not a stale row;
//   - both féconde and not keepers (keepers are trophies, never bred);
//   - not a pair that already failed in this run (`skip`).
// A parent sitting in an enclos is first taken back to the étable (`withdraw`); nothing is crossed
// until both are there.

import type { BreedAction, ReproStatus } from './recommend.js'

export interface BreedMount {
  readonly id: number
  readonly gameUuid: string | null
  readonly status: ReproStatus
  readonly keeper: boolean
  readonly enclosId: number | null
  /** When a game read last showed this mount; null = never this session. */
  readonly seenAt: number | null
}

export interface BreedPick {
  readonly aId: number
  readonly bId: number
  readonly a: string
  readonly b: string
  readonly intended: string
  readonly targetGen: number
  /** With an Animakina: the child's sex the planner asks for (childSexFor), and why. */
  readonly sex?: 'M' | 'F'
  readonly sexWhy?: string
}

/** The most crosses, or clonings, queued at once: the planner is asked again after them. */
export const LAB_GROUP = 4

export interface BreedChoice {
  /** The cross to make now, when both parents are ready in the étable. */
  readonly pick?: BreedPick
  /** Parents of the first usable pair still in an enclos: take them back first. */
  readonly withdraw?: ReadonlyArray<number>
  /** Why the pairs ahead of the pick were passed over (for the app). */
  readonly passed: ReadonlyArray<{
    readonly aId: number
    readonly bId: number
    readonly why: string
  }>
}

export const breedPairKey = (aId: number, bId: number) =>
  aId < bId ? `${aId}-${bId}` : `${bId}-${aId}`

export function pickBreed(
  breeds: ReadonlyArray<BreedAction>,
  mounts: ReadonlyArray<BreedMount>,
  opts: { readonly now: number; readonly freshMs?: number; readonly skip?: ReadonlySet<string> }
): BreedChoice {
  const freshMs = opts.freshMs ?? 180_000
  const byId = new Map(mounts.map((m) => [m.id, m]))
  const passed: Array<{ aId: number; bId: number; why: string }> = []
  for (const br of breeds) {
    const why = (() => {
      if (opts.skip?.has(breedPairKey(br.aId, br.bId))) return 'a échoué plus tôt dans cette série'
      for (const id of [br.aId, br.bId]) {
        const m = byId.get(id)
        if (!m) return `monture ${id} inconnue`
        if (!m.gameUuid) return `monture ${id} non identifiée dans le jeu`
        if (m.keeper) return `monture ${id} à garder`
        if (m.status !== 'feconde') return `monture ${id} pas féconde`
        if (m.seenAt === null || opts.now - m.seenAt > freshMs)
          return `monture ${id} pas vue récemment`
      }
      return undefined
    })()
    if (why) {
      passed.push({ aId: br.aId, bId: br.bId, why })
      continue
    }
    const a = byId.get(br.aId)!
    const b = byId.get(br.bId)!
    const away = [a, b].filter((m) => m.enclosId !== null).map((m) => m.id)
    if (away.length) return { withdraw: away, passed }
    return {
      pick: {
        aId: a.id,
        bId: b.id,
        a: a.gameUuid!,
        b: b.gameUuid!,
        intended: br.intended,
        targetGen: br.targetGen,
        ...(br.sex ? { sex: br.sex, sexWhy: br.sexWhy ?? '' } : {})
      },
      passed
    }
  }
  return { passed }
}

/** How many of these crosses the game could make as things stand, no mount in two of them. */
export const countBreeds = (
  breeds: ReadonlyArray<BreedAction>,
  mounts: ReadonlyArray<BreedMount>,
  opts: Parameters<typeof pickBreed>[2]
): number => {
  const used = new Set<number>()
  return breeds.filter((br) => {
    if (used.has(br.aId) || used.has(br.bId)) return false
    const { pick, withdraw } = pickBreed([br], mounts, opts)
    if (!pick && !withdraw) return false
    used.add(br.aId).add(br.bId)
    return true
  }).length
}

/**
 * Did an Animakina cross give another sex than the one asked (what the companion reports of it)?
 * Then the sex switch is read the wrong way round and every later child would come out wrong.
 */
export const wrongSex = (report: {
  readonly asked?: unknown
  /** The makina steps' notes: one, or a list when an Optimakina was refused before the Animakina. */
  readonly makina?: unknown
  readonly sexes?: unknown
}): { readonly asked: string; readonly got: string } | undefined => {
  const notes = (Array.isArray(report.makina) ? report.makina : [report.makina]) as Array<{
    sex?: unknown
  } | null>
  const chosen = notes.some((n) => typeof n?.sex === 'string')
  const got = Array.isArray(report.sexes) ? report.sexes[0] : undefined
  return chosen && typeof report.asked === 'string' && got !== undefined && got !== report.asked
    ? { asked: report.asked, got: String(got) }
    : undefined
}
