// Which sex to ask for the child of a cross, when an Animakina lets the player choose it. Pure.
//
// A child only matters for what it will be crossed with. For every colour the cross can give
// (weighted by its odds), the child's future partners are the colours it makes a still-useful
// colour with (the species' recipes, `useful` = the planner's own value judgement). A child of
// sex S needs a partner of the other sex, and competes with the usable mounts of its own colour
// and sex for those partners, so sex S scores
//     (1 + usable partners of the other sex) / (1 + usable mounts of the child's colour of sex S)
// summed over outcomes × probability. A colour with no useful partner left (a terminal colour,
// kept for its succès) scores on the herd's balance only: the scarcer sex among usable mounts.
// The two parents are left out of every count: the cross sterilises them. Ties go to the sex the
// usable herd has fewer of — the herd drifted female with random sexes.

import type { Sex } from './naming.js'
import { pairKey, recipeOf, type Species } from './species.js'

export interface SexMount {
  readonly id: number
  readonly color: string
  readonly sex: Sex
  readonly status: 'sterile' | 'fertile' | 'feconde'
  readonly keeper: boolean
}

export interface SexChoice {
  readonly sex: Sex
  /** Score per sex, for the log and the app. */
  readonly scores: Readonly<Record<Sex, number>>
  readonly why: string
}

const other = (s: Sex): Sex => (s === 'M' ? 'F' : 'M')

export function partnersOf(
  species: Species
): ReadonlyMap<string, ReadonlyArray<{ partner: string; child: string }>> {
  const out = new Map<string, Array<{ partner: string; child: string }>>()
  const add = (a: string, b: string, child: string) => {
    const l = out.get(a) ?? []
    l.push({ partner: b, child })
    out.set(a, l)
  }
  for (const [key, child] of recipeOf(species)) {
    const [a, b] = key.split('|') as [string, string]
    add(a, b, child)
    if (a !== b) add(b, a, child)
  }
  return out
}

export function childSexFor(
  species: Species,
  outcomes: ReadonlyArray<{ readonly race: string; readonly prob: number }>,
  mounts: ReadonlyArray<SexMount>,
  parents: ReadonlyArray<number>,
  useful: (colour: string) => boolean
): SexChoice {
  const left = new Set(parents)
  const usable = mounts.filter(
    (m) => !left.has(m.id) && m.status !== 'sterile' && !m.keeper && m.color
  )
  const count = (colour: string, sex: Sex) =>
    usable.filter((m) => m.color === colour && m.sex === sex).length
  const herd: Record<Sex, number> = {
    M: usable.filter((m) => m.sex === 'M').length,
    F: usable.filter((m) => m.sex === 'F').length
  }
  const partners = partnersOf(species)
  const scores: Record<Sex, number> = { M: 0, F: 0 }
  const reasons: string[] = []
  for (const o of outcomes) {
    if (o.prob <= 0.02) continue
    const ps = (partners.get(o.race) ?? []).filter((p) => useful(p.child))
    for (const s of ['M', 'F'] as const) {
      const v = ps.length
        ? (1 + ps.reduce((n, p) => n + count(p.partner, other(s)), 0)) / (1 + count(o.race, s))
        : 1 / (1 + herd[s])
      scores[s] += o.prob * v
    }
    if (reasons.length < 2)
      reasons.push(
        ps.length
          ? `${o.race}: ${count(o.race, 'M')}♂/${count(o.race, 'F')}♀ utilisables, partenaires ${ps
              .slice(0, 3)
              .map((p) => `${p.partner} ${count(p.partner, 'M')}♂/${count(p.partner, 'F')}♀`)
              .join(', ')}`
          : `${o.race}: plus de croisement utile, équilibre du cheptel ${herd.M}♂/${herd.F}♀`
      )
  }
  const eps = 1e-9
  const sex: Sex =
    Math.abs(scores.M - scores.F) > eps
      ? scores.M > scores.F
        ? 'M'
        : 'F'
      : herd.M <= herd.F
        ? 'M'
        : 'F'
  return {
    sex,
    scores,
    why: `${sex === 'M' ? '♂' : '♀'} — ${reasons.join(' · ') || 'équilibre du cheptel'}`
  }
}

/** Is `key` a recipe of this species (exported for tests). */
export const isRecipe = (species: Species, a: string, b: string) =>
  recipeOf(species).has(pairKey(a, b))
