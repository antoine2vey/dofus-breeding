// Deterministic "next best actions" recommender for ONE species. Given the live inventory, free
// enclos slots and a target generation, it ranks: which pairs to breed now, what Gen-1 to capture,
// and what to recycle (clone same-colour steriles / extract dead-weight). Pure — reused by the
// /api/recommend endpoint, the cross-species arbiter, and exposed as a tool to the AI agent.

import { type Cheptel, cheptelAccounting } from './cheptel.js'
import { maxWeightMatching } from './matching.js'
import type { Sex } from './naming.js'
import { crossOdds } from './odds.js'
import { childSexFor } from './sex.js'
import { baseColorsOf, colorsOf, genOf, potentialOf, type Species, speciesDef } from './species.js'

/** In-game reproduction state: sterile (used up) → fertile (not yet ready) → feconde (ready now). */
export type ReproStatus = 'sterile' | 'fertile' | 'feconde'

export interface InvMount {
  readonly id: number
  readonly name?: string // the in-game (convention) name — used for human-readable labels
  readonly color: string // "" if unset
  readonly sex: 'M' | 'F'
  readonly status: ReproStatus
  readonly keeper: boolean
  readonly grandparents: readonly string[] // parent colours, for odds genealogy
  readonly received?: boolean // from another player: see cheptel StockMount
}

export interface RecommendInput {
  readonly mounts: ReadonlyArray<InvMount>
  readonly targetGen: number
  readonly freeSlots: number // how many breedings to recommend this round
  readonly level: number // assumed parent level for odds
  readonly optimakina: boolean
  /** An Animakina is used on each cross: the child's sex is chosen (each BreedAction gets `sex`). */
  readonly animakina?: boolean
  /** With `animakina`: the Animakina only goes on a cross whose aimed colour is still needed as a
   *  parent (more consumed by the plan than usable in stock) — the child's sex then matters. Every
   *  other cross aims at a colour needed once (its succès), so its sex is irrelevant: it gets an
   *  Optimakina instead (+10% on the target generation) and no sex. */
  readonly optimakinaWhenSexFree?: boolean
  /** Colours whose achievement is already unlocked (succès). They satisfy the GOAL (sink/
   *  coverage) even if no mount is owned — but NOT breeding supply, so a done colour that's a
   *  parent of the target is still produced. */
  readonly achievements?: ReadonlyArray<string> | undefined
  /** Pre-built cheptel accounting (stock sets + plan). When omitted, recommend builds its own from
   *  mounts + achievements; assistantPlan passes the one it already computed so the plan isn't
   *  derived twice. */
  readonly accounting?: Cheptel
  /** Fallback for a stalled herd: accept a cross whose aimed colour is not the most probable
   *  outcome, or not of the cross's target generation (a lineage-polluted pair). assistantPlan sets
   *  it only when nothing else (cross, clone, raise, capture) is left. */
  readonly relaxTop?: boolean
}

export interface BreedAction {
  readonly aId: number
  readonly bId: number
  readonly aLabel: string
  readonly bLabel: string
  readonly targetGen: number
  readonly top: ReadonlyArray<{ race: string; prob: number; gen: number }>
  /** The colour the cross is actually FOR — the score-driver (max prob × value), which may not
   *  be the most probable outcome. The UI defaults the "couleur obtenue" picker to this. */
  readonly intended: string
  readonly score: number
  readonly rationale: string
  /** With an Animakina: the sex to ask for the child (childSexFor), and why. */
  readonly sex?: Sex
  readonly sexWhy?: string
  /** The makina to equip for this cross (only set with `animakina`). */
  readonly makina?: 'animakina' | 'optimakina'
}
export interface CaptureAction {
  readonly color: string
  readonly count: number
  /** The sex wanted for one of them: its stock is all of the other sex (cheptel `sexNeed`). */
  readonly sex?: Sex
  readonly reason: string
}
export interface RecycleAction {
  readonly kind: 'clone' | 'extract'
  readonly color: string
  readonly ids: ReadonlyArray<number>
  readonly reason: string
}
export interface Recommendation {
  readonly targetGen: number
  readonly highestGen: number
  readonly obtainedColors: number
  readonly missingToTarget: ReadonlyArray<string>
  readonly breed: ReadonlyArray<BreedAction>
  readonly capture: ReadonlyArray<CaptureAction>
  readonly recycle: ReadonlyArray<RecycleAction>
}

// Prefer the in-game (convention) name so the user can actually find the mount in the game;
// fall back to colour/sex/id only when a name isn't recorded.
const label = (m: InvMount) => m.name || `${m.color || '?'} ${m.sex === 'F' ? '♀' : '♂'} #${m.id}`

export function recommend(species: Species, input: RecommendInput): Recommendation {
  const { mounts, targetGen, freeSlots, level, optimakina } = input
  const POTENTIAL = potentialOf(species)
  const gen = (color: string) => genOf(species, color)

  // The stock sets + plan come from one cheptel accounting (built here when called standalone, or
  // reused from assistantPlan). `obtained` = own OR succès; `plan.demand` = what's still needed.
  const { obtained, plan, usableStock, sexNeed } =
    input.accounting ??
    cheptelAccounting(species, {
      mounts,
      achievements: input.achievements,
      targetGen,
      level,
      optima: optimakina
    })
  const highestGen = Math.max(0, ...mounts.map((m) => gen(m.color)))

  // Colours <= targetGen we don't yet own.
  const missingToTarget = colorsOf(species)
    .filter((c) => c.gen <= targetGen && !obtained.has(c.name))
    .map((c) => c.name)

  // Value of producing a colour. Spine progress applies when the colour is still needed as breeding
  // SUPPLY — i.e. it's consumed as a parent toward the target MORE times than we have usable mounts
  // of it. Keyed on parent-requirement (consumed vs real stock), NOT on the post-recycling `demand`:
  // cloning refreshes a sterile's fertility but never climbs a generation, so the climb itself must
  // still be bred. A goal colour we still lack also gets a coverage bonus (done colours are
  // `obtained` → excluded from coverage, so we don't re-breed an already-achieved terminal colour).
  const spine = (race: string) => {
    const pot = POTENTIAL[race] ?? gen(race)
    const short = (plan.consumed[race] ?? 0) > (usableStock[race] ?? 0)
    return pot >= targetGen && short ? 3 ** gen(race) : 0.001
  }
  const value = (race: string) => spine(race) + (obtained.has(race) ? 0 : 1e6)
  // What a cross uses up. No coverage bonus: a parent of a colour not obtained was received, and
  // only a birth obtains it, so two of them are worth crossing for one.
  const parentsWorth = (m: InvMount, f: InvMount) => Math.max(spine(m.color), spine(f.color))

  // A colour still needed as a PARENT (its child's sex matters): the plan consumes more of it than the
  // usable stock holds. Same test as the spine bonus in `value`.
  const neededAsParent = (race: string) =>
    (POTENTIAL[race] ?? gen(race)) >= targetGen &&
    (plan.consumed[race] ?? 0) > (usableStock[race] ?? 0)
  const split = !!input.animakina && !!input.optimakinaWhenSexFree

  // The outcome a cross is really FOR: the one contributing the most to its score (prob × value),
  // not necessarily the most probable. Reused for the self-cross filter and the rationale/label.
  const driverOf = (outcomes: ReturnType<typeof crossOdds>['outcomes']) =>
    outcomes
      .filter((o) => o.prob > 0.02)
      .sort((a, b) => b.prob * value(b.race) - a.prob * value(a.race))[0]

  // ── Breed: only FÉCONDE mounts can pair now. Score every opposite-sex pair, then choose the set
  //    of non-overlapping pairs with the highest total score (a max-weight matching, not best-first:
  //    best-first leaves the polluted leftovers to the last pairs). Merely-fertile mounts are future
  //    capacity, not pairable. ──
  const feconde = mounts.filter((m) => m.status === 'feconde' && m.color && !m.keeper)
  const males = feconde.filter((m) => m.sex === 'M')
  const females = feconde.filter((m) => m.sex === 'F')
  type Scored = {
    m: InvMount
    f: InvMount
    score: number
    r: ReturnType<typeof crossOdds>
    optima: boolean
  }
  const scored: Scored[] = []
  for (const m of males) {
    for (const f of females) {
      const odds = (optima: boolean) =>
        crossOdds(
          species,
          { race: m.color, grandparents: m.grandparents },
          { race: f.color, grandparents: f.grandparents },
          2 * level,
          optima
        )
      let r = odds(optimakina)
      // Split makinas: a cross aimed at a colour not needed as a parent is scored (and played) with
      // an Optimakina.
      let optima = optimakina
      if (split && !optimakina) {
        const aim = driverOf(r.outcomes)
        if (aim && !neededAsParent(aim.race)) {
          r = odds(true)
          optima = true
        }
      }
      let score = 0
      let maxOutVal = 0 // value of the best (most valuable) meaningfully-probable outcome
      for (const o of r.outcomes) {
        const v = value(o.race)
        score += o.prob * v
        if (o.prob > 0.02 && v > maxOutVal) maxOutVal = v
      }
      if (score <= 0.01) continue
      // A cross must step UP: produce — at meaningful odds — a colour strictly more valuable than
      // its priciest parent. With fertility = 1 both parents are sterilised by the cross, so a pair
      // whose best outcome is no better than a parent it consumes only destroys net supply. Every
      // real recipe yields a child of strictly higher generation — hence higher value — than BOTH
      // parents, so this never drops legitimate progress; it just stops cannibalising a scarce
      // colour to remake an equal/cheaper one.
      const parentVal = parentsWorth(m, f)
      if (maxOutVal <= parentVal) continue
      // A cross is only worth a féconde mount's life if its VISÉ colour (the one it's scored for)
      // sits at the TOP of the probability table — never a sub-top longshot the value-bonus
      // inflated (a 3% missing colour while 70% is junk) or a visé that loses to a more probable
      // sibling (42% vs 38%). But a TIE at the top is fine WHEN every colour sharing the top is
      // itself a step-up: a 35/35 split across two missing gen-4 colours is a 70% shot at new
      // progress, not a coin-flip half-wasted. So: the driver must be at the top prob tier, and
      // every outcome tied there must itself out-value the priciest parent (else half the odds
      // just remake a parent/junk — still a bad bet).
      const driver = driverOf(r.outcomes)
      if (!driver) continue
      // The aimed colour must be of the cross's target generation. Aiming below it (a parent is
      // already of a higher generation) leaves the aimed colour in the leftover share: the
      // target-generation odds go to copies of that parent and its cousins instead.
      if (!input.relaxTop && driver.gen !== r.targetGen) continue
      const probMax = r.outcomes.reduce((best, o) => (o.prob > best.prob ? o : best))
      const topOutcomes = r.outcomes.filter((o) => o.prob >= probMax.prob)
      if (!input.relaxTop) {
        if (!topOutcomes.some((o) => o.race === driver.race)) continue
        if (topOutcomes.some((o) => value(o.race) <= parentVal)) continue
      }
      scored.push({ m, f, score, r, optima })
    }
  }
  const mi = new Map(males.map((m, i) => [m.id, i]))
  const fi = new Map(females.map((f, j) => [f.id, j]))
  const chosen = maxWeightMatching(
    males.length,
    females.length,
    scored.map((s) => ({ i: mi.get(s.m.id)!, j: fi.get(s.f.id)!, w: s.score }))
  )
  const picked = scored
    .filter((s) => chosen.get(mi.get(s.m.id)!) === fi.get(s.f.id))
    .sort((a, b) => b.score - a.score)

  const breed: BreedAction[] = []
  for (const s of picked) {
    if (breed.length >= Math.max(1, freeSlots)) break
    // The outcome list stays sorted by probability (honest odds). But the RATIONALE must name the
    // outcome that actually EARNED the cross its score (max prob × value), not the most likely one.
    const top = s.r.outcomes
      .filter((o) => o.prob > 0.02)
      .slice(0, 4)
      .map((o) => ({ race: o.race, prob: o.prob, gen: o.gen }))
    const driver = driverOf(s.r.outcomes)
    const isNew = driver && !obtained.has(driver.race)
    const sexed =
      input.animakina && !(split && s.optima)
        ? childSexFor(species, s.r.outcomes, mounts, [s.m.id, s.f.id], (c) => value(c) >= 1)
        : undefined
    breed.push({
      ...(sexed ? { sex: sexed.sex, sexWhy: sexed.why } : {}),
      ...(input.animakina
        ? { makina: split && s.optima ? ('optimakina' as const) : ('animakina' as const) }
        : {}),
      aId: s.m.id,
      bId: s.f.id,
      aLabel: label(s.m),
      bLabel: label(s.f),
      targetGen: s.r.targetGen,
      top,
      intended: driver?.race ?? top[0]?.race ?? '',
      score: s.score,
      rationale: isNew
        ? `obtient « ${driver.race} » (couleur manquante, gen ${driver.gen})`
        : driver
          ? `pousse vers gen ${driver.gen} (${driver.race})`
          : 'avance la lignée'
    })
  }

  // ── Capture: only the species' Gen-1 base colours are wild-capturable; counts from the plan. ──
  const cap = speciesDef(species).capture
  const capReason = cap.location
    ? `captures pour la gen ${targetGen} — ${cap.location}`
    : `captures nécessaires pour la gen ${targetGen}`
  const capture: CaptureAction[] = []
  for (const c of baseColorsOf(species)) {
    const n = Math.round(plan.baseCaptures[c] ?? 0)
    if (n > 0)
      capture.push({
        color: c,
        count: n,
        ...(sexNeed[c] ? { sex: sexNeed[c] } : {}),
        reason: sexNeed[c]
          ? `${capReason} — au moins un${sexNeed[c] === 'F' ? 'e ♀' : ' ♂'} (le stock n'a que l'autre sexe)`
          : capReason
      })
  }

  // ── Recycle: clone same-colour sterile pairs; extract dead-weight steriles ──
  const sterile = mounts.filter((m) => m.status === 'sterile' && m.color && !m.keeper)
  const byColor = new Map<string, InvMount[]>()
  for (const m of sterile) (byColor.get(m.color) ?? byColor.set(m.color, []).get(m.color)!).push(m)
  const recycle: RecycleAction[] = []
  // Clone recycling is always available (a standard mechanic) — pair same-colour steriles, neediest
  // potential first, into a refreshed fertile survivor.
  {
    const cloneGroups = [...byColor.entries()]
      .filter(([, g]) => g.length >= 2)
      .sort((a, b) => (POTENTIAL[b[0]] ?? 0) - (POTENTIAL[a[0]] ?? 0))
    for (const [color, g] of cloneGroups.slice(0, 5)) {
      recycle.push({
        kind: 'clone',
        color,
        ids: g.slice(0, 2).map((m) => m.id),
        reason: `2 stériles → 1 survivante fertile (mène à gen ${POTENTIAL[color] ?? gen(color)})`
      })
    }
  }
  for (const [color, g] of byColor) {
    const pot = POTENTIAL[color] ?? gen(color)
    if (pot < targetGen && g.length < 2) {
      recycle.push({
        kind: 'extract',
        color,
        ids: g.map((m) => m.id),
        reason: `cul-de-sac (gen max ${pot}) — extraire pour des ressources`
      })
    }
  }

  return {
    targetGen,
    highestGen,
    obtainedColors: [...obtained].filter((c) => gen(c) <= targetGen).length,
    missingToTarget,
    breed,
    capture,
    recycle: recycle.slice(0, 12)
  }
}
