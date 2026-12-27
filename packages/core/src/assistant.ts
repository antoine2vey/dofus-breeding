// Assistant planner: the two-layer plan that drives the agentic Assistant.
//
//   Layer A — Roadmap:   the full cheptel-aware bill-of-materials to reach the target generation
//                        (computePlan), grouped by generation with per-colour owned/need progress.
//   Layer B — Next step: the concrete batch to do RIGHT NOW given live state — raise (ripen a
//                        fertile mount in an enclos), breed (féconde pairs), clone (sterile pairs),
//                        capture (gen-1 still owed). Deterministic; the AI presents/executes it.
//
// Pure. The deterministic source of truth for the Assistant; the AI orchestrates on top of it.

import { cheptelAccounting, stillGives } from './cheptel.js'
import { type ExtractionCandidate, extractionCandidates } from './extraction.js'
import { type BreedAction, type InvMount, recommend } from './recommend.js'
import { reservePlan } from './reserve.js'
import { baseColorsOf, colorsOf, genOf, type Species } from './species.js'

const ENCLOS_CAP = 10

/** A mount with its location, for the live-state-aware planner. A superset of the recommender's
 *  InvMount (adds enclosId, requires a name), so an AssistMount can be handed straight to
 *  recommend() without re-projecting it. */
export interface AssistMount extends InvMount {
  readonly name: string // required here (InvMount's is optional — the assistant always has it)
  readonly enclosId: number | null // null = stable
}

export interface AssistEnclos {
  readonly id: number
  readonly name: string
  readonly focus: ReadonlyArray<string>
  readonly count: number // current occupants
}

export interface AssistantInput {
  readonly mounts: ReadonlyArray<AssistMount>
  readonly enclos: ReadonlyArray<AssistEnclos>
  readonly targetGen: number
  readonly level: number
  readonly optimakina: boolean
  /** An Animakina is used on each cross: the planner picks each child's sex. */
  readonly animakina?: boolean
  /** See RecommendInput.optimakinaWhenSexFree. */
  readonly optimakinaWhenSexFree?: boolean
  /** Colours whose achievement (succès) is already unlocked — satisfy the goal even if not owned,
   *  but never breeding supply (a done colour that's a parent of the target is still produced). */
  readonly achievements?: ReadonlyArray<string>
  /** Raise, cross and clone by price, keeping some of every colour still needed (reserve.ts). */
  readonly reserve?: ReserveChoice
}
/** `acrossColours`: also clone two stériles of a generation when their colours are odd ones out.
 *  `aimed`: see ReserveInput. */
export interface ReserveChoice {
  readonly acrossColours: boolean
  readonly aimed?: ReadonlyArray<string>
}

// ── Layer A: roadmap ──────────────────────────────────────────────────────
export interface RoadmapRow {
  readonly color: string
  readonly gen: number
  readonly owned: number // total held of this colour (any state)
  readonly done: boolean // achievement (succès) already unlocked
  readonly need: number // fresh still to produce (floor demand, minus usable stock)
  readonly recipe: readonly [string, string] | null
}
export interface RoadmapGenGroup {
  readonly gen: number
  readonly rows: ReadonlyArray<RoadmapRow>
}
export interface Roadmap {
  readonly targetGen: number
  readonly reached: boolean
  readonly obtainedColors: number
  readonly totalColors: number
  readonly baseCaptures: Readonly<Record<string, number>> // gen-1 still owed
  readonly totalCaptures: number
  readonly totalCrosses: number
  readonly gens: ReadonlyArray<RoadmapGenGroup>
}

// ── Layer B: next step ────────────────────────────────────────────────────
export interface RaiseAction {
  readonly enclosId: number
  readonly enclosName: string
  readonly mountIds: ReadonlyArray<number>
  readonly colors: ReadonlyArray<string>
  readonly reason: string
}
export interface CloneAction {
  readonly aId: number
  readonly bId: number
  readonly color: string
  /** The second one's colour when it is another: the game keeps one of the two. */
  readonly otherColor?: string
  readonly reason: string
}
export interface CaptureNeed {
  readonly color: string
  readonly count: number
  /** The sex wanted for one of them (its stock is all of the other sex). */
  readonly sex?: 'M' | 'F'
}
export interface NextStep {
  readonly raise: ReadonlyArray<RaiseAction>
  readonly breed: ReadonlyArray<BreedAction>
  readonly clone: ReadonlyArray<CloneAction>
  readonly capture: ReadonlyArray<CaptureNeed>
  /** OPTIONAL extra base captures to occupy enclos slots the raise list + plan-required captures
   *  leave idle. Pure capacity-fill — never plan-required; capped at each base's remaining
   *  parent-consumption so we never suggest catching a mount the plan can't use. */
  readonly fillCaptures: ReadonlyArray<CaptureNeed>
  /** Free enclos capacity left after placing every existing raise candidate (before captures). */
  readonly idleSlots: number
  readonly done: boolean
  readonly summary: string
}

export interface AssistantPlan {
  readonly roadmap: Roadmap
  readonly nextStep: NextStep
  /** Done colours with surplus copies you can extract (sacrifice) for a reward. */
  readonly extraction: ReadonlyArray<ExtractionCandidate>
}

// NOTE: single-species. `mounts` must already be filtered to `species`; the enclos `count` is the
// TOTAL (mixed-species) occupancy so free capacity is correct. Cross-species slot arbitration of
// the next-step lives in the arbiter (arbiter.ts) — this produces one species' roadmap + next-step.
export function assistantPlan(species: Species, input: AssistantInput): AssistantPlan {
  const { mounts, enclos, targetGen, level, optimakina } = input
  const gen = (c: string) => genOf(species, c)

  // ── Layer A: roadmap from the shared cheptel accounting (stock sets + deterministic plan) ──
  const acc = cheptelAccounting(species, {
    mounts,
    achievements: input.achievements,
    targetGen,
    level,
    optima: optimakina
  })
  const { done, obtained, ownedStock, plan } = acc
  const gens: RoadmapGenGroup[] = plan.groups
    .map((g) => ({
      gen: g.gen,
      rows: g.rows
        .map(
          (r): RoadmapRow => ({
            color: r.name,
            gen: r.gen,
            owned: ownedStock[r.name] ?? 0,
            done: done.has(r.name),
            need: r.fresh,
            recipe: r.recipe
          })
        )
        .filter((r) => r.need > 0 || r.owned > 0 || r.done)
    }))
    .filter((g) => g.rows.length > 0)

  const targetColors = colorsOf(species).filter((c) => c.gen <= targetGen)
  const obtainedColors = targetColors.filter((c) => obtained.has(c.name)).length
  const reached = obtainedColors === targetColors.length

  const roadmap: Roadmap = {
    targetGen,
    reached,
    obtainedColors,
    totalColors: targetColors.length,
    baseCaptures: plan.baseCaptures,
    totalCaptures: plan.totalCaptures,
    totalCrosses: plan.totalCrosses,
    gens
  }

  // ── Layer B: next step. Breed / clone / capture come straight from `recommend` (same
  //    deterministic source — an AssistMount IS an InvMount); `raise` is the live-state piece. ──
  const rec = recommend(species, {
    // Reserve pairs the féconde mounts itself: only the captures are taken from here.
    mounts: input.reserve ? mounts.filter((m) => m.status !== 'feconde') : mounts,
    targetGen,
    freeSlots: 999, // we want every productive féconde pair, not a per-round cap
    level,
    optimakina,
    ...(input.animakina ? { animakina: true } : {}),
    ...(input.optimakinaWhenSexFree ? { optimakinaWhenSexFree: true } : {}),
    achievements: input.achievements,
    accounting: acc // reuse the accounting already built — don't derive the plan a second time
  })

  // How many usable (féconde) parents each colour still wants = how many times the plan breeds it
  // away (computePlan.consumed). With fertility = 1 every cross sterilises its parents, so a big
  // backlog (e.g. 170 crosses to gen 10) needs many parents ripening in PARALLEL — not one pair at
  // a time. We therefore fill all the spare enclos capacity, not just a single breedable pair.
  const want = (c: string) => Math.round(plan.consumed[c] ?? 0)

  // "Ripening / on hand" = féconde anywhere + fertile ALREADY in an enclos (usable parent soon).
  const ripening: Record<string, { M: number; F: number }> = {}
  const ripeOf = (c: string) => {
    ripening[c] ??= { M: 0, F: 0 }
    return ripening[c]
  }
  for (const d of mounts)
    if (d.color && (d.status === 'feconde' || (d.status === 'fertile' && d.enclosId !== null)))
      ripeOf(d.color)[d.sex]++

  // Raise candidates: STABLE, fertile, non-keeper, of a colour the plan still consumes as a parent.
  // Grouped by colour so we can fill capacity round-robin (a spread of colours), bottom-up.
  const byColor = new Map<string, AssistMount[]>()
  // A colour held back for its sex (cheptel `sexNeed`: its recipe partner is all of the same sex)
  // is raised for that sex even when the colour count says enough are ripening.
  const sexNeed = acc.sexNeed
  for (const m of mounts)
    if (
      m.enclosId === null &&
      m.status === 'fertile' &&
      !m.keeper &&
      m.color &&
      (want(m.color) > 0 || sexNeed[m.color])
    )
      (byColor.get(m.color) ?? byColor.set(m.color, []).get(m.color)!).push(m)
  const colorsByGen = [...byColor.keys()].sort((a, b) => gen(a) - gen(b))

  // The sex a colour's ripening partner lacks: for each recipe the plan still has to cross with
  // this colour as a parent, if the other parent's ripening mounts are all ♂ (or all ♀), only a ♀
  // (or a ♂) of this colour can be crossed with them. A féconde Prune ♂ does not cover a cross
  // with the two féconde Emeraude ♂: the Prune ♀ in the étable has to be raised.
  const partnerOf = new Map<string, string[]>()
  for (const c of colorsOf(species))
    if (c.parents && (plan.demand[c.name] ?? 0) > 0 && !plan.reborn.has(c.name)) {
      const [x, y] = c.parents
      ;(partnerOf.get(x) ?? partnerOf.set(x, []).get(x)!).push(y)
      ;(partnerOf.get(y) ?? partnerOf.set(y, []).get(y)!).push(x)
    }
  const partnerLacks = (color: string): 'M' | 'F' | undefined => {
    for (const p of partnerOf.get(color) ?? []) {
      const pr = ripening[p]
      if (!pr) continue
      if (pr.M > 0 && pr.F === 0) return 'F'
      if (pr.F > 0 && pr.M === 0) return 'M'
    }
    return undefined
  }

  const freeByEnclos = enclos
    .map((e) => ({
      id: e.id,
      name: e.name,
      free: Math.max(0, ENCLOS_CAP - e.count),
      ids: [] as number[],
      colors: [] as string[]
    }))
    .filter((e) => e.free > 0)
  let totalFree = freeByEnclos.reduce((n, e) => n + e.free, 0)

  // Round-robin passes: each pass gives every still-short colour one more mount (the under-
  // represented sex first, so we ripen toward a breedable pair), bottom-up, until capacity or
  // candidates run out. Pass 1 reproduces the old "a pair of each colour" coverage; later passes
  // deepen the bottleneck colours to put spare slots to work instead of leaving them idle.
  const picks: AssistMount[] = []
  const reserve = input.reserve
    ? reservePlan(species, {
        mounts,
        obtained,
        targetGen,
        level,
        room: totalFree,
        ...input.reserve
      })
    : undefined
  if (reserve) {
    const byId = new Map(mounts.map((m) => [m.id, m]))
    for (const id of reserve.raise) picks.push(byId.get(id)!)
    totalFree -= picks.length
  }
  for (let progress = !reserve; progress && totalFree > 0; ) {
    progress = false
    for (const color of colorsByGen) {
      if (totalFree <= 0) break
      const list = byColor.get(color)!
      if (!list.length) continue
      const r = ripeOf(color)
      const need = sexNeed[color] ?? partnerLacks(color)
      const sexShort = !!need && r[need] === 0 && list.some((mt) => mt.sex === need)
      // Enough of this colour already ripening/on hand, unless none of them is of the sex needed
      // (by the stock, or by the partner colour's ripening mounts).
      if (r.M + r.F >= want(color) && !sexShort) continue
      let idx = sexShort
        ? list.findIndex((mt) => mt.sex === need)
        : list.findIndex((mt) => (r.M <= r.F ? mt.sex === 'M' : mt.sex === 'F'))
      if (idx < 0) idx = 0 // only one sex left — take it
      const cand = list.splice(idx, 1)[0]
      r[cand.sex]++
      picks.push(cand)
      totalFree--
      progress = true
    }
  }

  // Places still free take received mounts the plan has no use for as parents, for the lower
  // generations their crosses give: colours not obtained first, the scarcer sex of these picks each
  // time so that they pair up.
  const picked = new Set(picks.map((m) => m.id))
  const spare = mounts
    .filter(
      (m) =>
        m.enclosId === null &&
        m.status === 'fertile' &&
        !m.keeper &&
        !!m.color &&
        !picked.has(m.id) &&
        stillGives(acc, m)
    )
    .sort((a, b) => Number(obtained.has(a.color)) - Number(obtained.has(b.color)))
  const spareSex = { M: 0, F: 0 }
  while (!reserve && totalFree > 0 && spare.length) {
    const sex = spareSex.M <= spareSex.F ? 'M' : 'F'
    const [m] = spare.splice(
      Math.max(
        0,
        spare.findIndex((x) => x.sex === sex)
      ),
      1
    )
    spareSex[m!.sex]++
    picks.push(m!)
    totalFree--
  }

  // Place the picks into free enclos slots in order (fill enclos 1, then 2, …).
  let ei = 0
  for (const cand of picks) {
    while (ei < freeByEnclos.length && freeByEnclos[ei].free <= 0) ei++
    if (ei >= freeByEnclos.length) break
    const slot = freeByEnclos[ei]
    slot.free--
    slot.ids.push(cand.id)
    slot.colors.push(cand.color)
  }
  const raise: RaiseAction[] = freeByEnclos
    .filter((e) => e.ids.length > 0)
    .map((e) => ({
      enclosId: e.id,
      enclosName: e.name,
      mountIds: e.ids,
      colors: e.colors,
      reason: `monte ${e.ids.length} monture(s) jusqu'à féconde (endurance/maturité/amour à 20K)`
    }))

  // ── Capacity-fill captures. After raising every existing candidate AND the plan-required
  //    captures (which each need a slot once caught), any STILL-idle enclos capacity is wasted: the
  //    clonage plan would otherwise recycle steriles slowly, serially, to make these parents. So
  //    surface extra base captures to occupy the spare slots and ripen those parents in parallel —
  //    optional, never plan-required, and capped per base at its remaining parent-consumption so we
  //    never suggest catching a mount the plan can't ever breed. ──
  const idleSlots = totalFree // free capacity the existing raise candidates couldn't fill
  const planCaptureTotal = rec.capture.reduce((n, c) => n + c.count, 0)
  const fillCaptures: CaptureNeed[] = []
  // Slots still empty once the plan-required captures (also raised) take theirs.
  let spareSlots = Math.max(0, idleSlots - planCaptureTotal)
  if (spareSlots > 0) {
    const planReq = (c: string) => Math.round(plan.baseCaptures[c] ?? 0)
    // Headroom = parent-uses the plan still needs of this base beyond usable stock + planned
    // captures. Catching past it just makes idle mounts the plan never breeds.
    const headroom = (c: string) => Math.max(0, want(c) - (acc.usableStock[c] ?? 0) - planReq(c))
    const bases = baseColorsOf(species)
      .filter((c) => headroom(c) > 0)
      .sort((a, b) => headroom(b) - headroom(a) || gen(a) - gen(b))
    const take: Record<string, number> = {}
    // Round-robin the catchable bases (neediest first) so the fill spreads the pipeline evenly.
    for (let progress = true; progress && spareSlots > 0; ) {
      progress = false
      for (const c of bases) {
        if (spareSlots <= 0) break
        if ((take[c] ?? 0) >= headroom(c)) continue
        take[c] = (take[c] ?? 0) + 1
        spareSlots--
        progress = true
      }
    }
    for (const c of bases) if ((take[c] ?? 0) > 0) fillCaptures.push({ color: c, count: take[c] })
  }

  const clone: ReadonlyArray<CloneAction> =
    reserve?.clone ??
    rec.recycle
      .filter((r) => r.kind === 'clone' && r.ids.length >= 2)
      .map((r) => ({ aId: r.ids[0], bId: r.ids[1], color: r.color, reason: r.reason }))

  // Stalled herd: no cross passes the "aimed colour on top" test (a lineage-polluted pair gives
  // "Ivoire 29% · Ivoire et Turquoise 21%" forever). Fall back to the best crosses without that test
  // nor the target-generation one: still a step up, just not the most probable outcome. Clones,
  // raises and captures do not wait for this: they only fill the NEXT wave, while the féconde mounts
  // left uncrossed stay féconde, hold their enclos slots and block that wave (sim: 59/60 runs froze
  // before gen 10 with ~35 idle féconde mounts and one clone always pending).
  let breedList = reserve?.breed ?? rec.breed
  if (!reserve && !reached && !breedList.length) {
    breedList = recommend(species, {
      mounts,
      targetGen,
      freeSlots: 999,
      level,
      optimakina,
      ...(input.animakina ? { animakina: true } : {}),
      ...(input.optimakinaWhenSexFree ? { optimakinaWhenSexFree: true } : {}),
      achievements: input.achievements,
      accounting: acc,
      relaxTop: true
    }).breed.map((b) => ({ ...b, rationale: `${b.rationale} (repli : troupeau bloqué)` }))
  }

  const summaryParts: string[] = []
  if (breedList.length) summaryParts.push(`${breedList.length} croisement(s)`)
  if (raise.length)
    summaryParts.push(`${raise.reduce((n, r) => n + r.mountIds.length, 0)} à élever`)
  if (clone.length) summaryParts.push(`${clone.length} clonage(s)`)
  const totalCapture = rec.capture.reduce((n, c) => n + c.count, 0)
  if (totalCapture) summaryParts.push(`${totalCapture} à capturer`)
  const totalFill = fillCaptures.reduce((n, c) => n + c.count, 0)
  if (totalFill) summaryParts.push(`${totalFill} à capturer (remplissage)`)

  // Once the objective is met there is no work — don't recommend wasteful breed/clone/capture.
  const nextStep: NextStep = reached
    ? {
        raise: [],
        breed: [],
        clone: [],
        capture: [],
        fillCaptures: [],
        idleSlots: 0,
        done: true,
        summary: `Objectif gen ${targetGen} atteint 🎉`
      }
    : {
        raise,
        breed: breedList,
        clone,
        capture: rec.capture,
        fillCaptures,
        idleSlots,
        done: false,
        summary:
          summaryParts.join(' · ') || 'Rien à faire ce tour — capture des bases pour amorcer.'
      }

  // Extraction surplus — derived from the same accounting (done colours not needed as parent supply).
  const extraction = extractionCandidates(species, mounts, acc)

  return { roadmap, nextStep, extraction }
}
