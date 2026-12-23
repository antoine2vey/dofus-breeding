// Cheptel accounting — the one place that turns your herd + unlocked succès into the stock sets
// and the breeding plan. recommend() and assistantPlan() both used to re-derive these independently
// (and each ran computePlan a second time); now they share one Cheptel, computed once.

import { computePlan, type GenPolicy, type Plan } from './colors.js'
import { byNameOf, colorsOf, genOf, maxGenOf, type Species } from './species.js'

/** The minimum a mount must expose for accounting — colour, repro status, keeper flag. Both
 *  InvMount (recommender) and AssistMount (assistant) satisfy it. */
export interface StockMount {
  readonly color: string
  readonly status: 'sterile' | 'fertile' | 'feconde'
  readonly keeper: boolean
  /** When known, the stock is counted per sex: a cross needs one ♂ and one ♀. */
  readonly sex?: 'M' | 'F'
  /** Came from another player. The game's succès asks for a birth ("Obtenir la naissance de tous
   *  les Volkornes de dixième génération"), so it never obtains its colour. */
  readonly received?: boolean
  /** Its parents' colours. */
  readonly grandparents?: ReadonlyArray<string>
}

export interface CheptelInput {
  readonly mounts: ReadonlyArray<StockMount>
  /** Colours whose succès is unlocked — satisfy the "own ≥1" sink, never breeding supply. */
  readonly achievements?: ReadonlyArray<string> | undefined
  readonly targetGen: number
  readonly level: number
  readonly optima: boolean
}

export interface Cheptel {
  /** Unlocked succès (∩ known colours). */
  readonly done: ReadonlySet<string>
  /** Colours you own (any state, received mounts aside) OR have the succès for — the goal set. */
  readonly obtained: ReadonlySet<string>
  /** Non-sterile, non-keeper count per colour — the breeding supply (covers parent-uses), less one
   *  copy of each colour held back by `sexNeed` (it cannot pair, so the plan makes another). */
  readonly usableStock: Readonly<Record<string, number>>
  /** Total held per colour, any state (no succès bump) — for "how many do I own" displays. */
  readonly ownedStock: Readonly<Record<string, number>>
  /** ownedStock of the obtained colours, each done one bumped to ≥1 — the "own ≥1" sink fed to
   *  the plan. */
  readonly sinkStock: Readonly<Record<string, number>>
  /** The deterministic plan for "own ≥1 of every colour ≤ targetGen", given the stock above. */
  readonly plan: Plan
  /** Colours of which the plan needs one more mount of this sex: the recipe it is a parent of has
   *  both parents in stock, but all of one sex, so no cross can be made. */
  readonly sexNeed: Readonly<Record<string, 'M' | 'F'>>
}

/** The colours that count towards the goal: unlocked, or held as a mount that was not received. */
export const obtainedColours = (
  mounts: ReadonlyArray<Pick<StockMount, 'color' | 'received'>>,
  done: Iterable<string>
): Set<string> =>
  new Set([...mounts.filter((m) => m.color && !m.received).map((m) => m.color), ...done])

/** Can crossing this received mount still give something the plan is after? A cross that misses its
 *  target gives the colour of a parent or of one of theirs, which is how a herd received from the
 *  top gets the lower generations. */
export const stillGives = (
  acc: Pick<Cheptel, 'obtained' | 'plan'>,
  m: Pick<StockMount, 'color' | 'received' | 'grandparents'>
): boolean =>
  !!m.received &&
  (!acc.obtained.has(m.color) ||
    (m.grandparents ?? []).some((c) => !acc.obtained.has(c) || (acc.plan.demand[c] ?? 0) > 0))

/** Derive the full Cheptel from a herd + succès. Pure; the deterministic source the planners share. */
export function cheptelAccounting(species: Species, input: CheptelInput): Cheptel {
  const byName = byNameOf(species)
  const done = new Set((input.achievements ?? []).filter((c) => byName.has(c)))

  const usableStock: Record<string, number> = {}
  const ownedStock: Record<string, number> = {}
  // "Obtained" for the GOAL = colours you own OR whose succès is unlocked.
  const obtained = obtainedColours(input.mounts, done)
  const unborn = new Map<string, boolean>()
  for (const m of input.mounts) {
    if (!m.color) continue
    if (!obtained.has(m.color)) unborn.set(m.color, false)
    ownedStock[m.color] = (ownedStock[m.color] ?? 0) + 1
    if (m.status !== 'sterile' && !m.keeper) usableStock[m.color] = (usableStock[m.color] ?? 0) + 1
  }
  // The sink ("own ≥1") is satisfied by an owned copy OR an unlocked succès — but NOT supply.
  const sinkStock: Record<string, number> = { ...ownedStock }
  for (const c of done) sinkStock[c] = Math.max(1, sinkStock[c] ?? 0)
  for (const c of unborn.keys()) delete sinkStock[c]
  const bySex: Record<string, { M: number; F: number }> = {}
  for (const m of input.mounts) {
    if (!m.color || !m.sex || m.status === 'sterile' || m.keeper) continue
    bySex[m.color] ??= { M: 0, F: 0 }
    bySex[m.color][m.sex]++
  }
  for (const c of unborn.keys()) unborn.set(c, !!bySex[c]?.M && !!bySex[c]?.F)

  const policy: Record<number, GenPolicy> = {}
  for (let g = 2; g <= maxGenOf(species); g++)
    policy[g] = { level: input.level, optima: input.optima }
  const planFor = (inventory: Record<string, number>) =>
    computePlan(species, {
      maxGen: input.targetGen,
      policy,
      reproducteur: false,
      inventory, // usable stock covers parent-uses
      ownedAny: sinkStock, // owned copy OR unlocked succès satisfies the sink
      unborn,
      clonage: true, // cloning is always available — steriles recycle into fertile parents
      gender: true
    })
  let plan = planFor(usableStock)

  // Sex: a recipe the plan still has to cross whose two parent colours are both in stock, but all
  // of one sex (two ♂ Ebène et Indigo, two ♂ Amande et Rousse), cannot be crossed, yet the colour
  // counts say it can, so the plan would wait for it forever. Hold back enough of the cheaper
  // parent (lower generation: quicker to remake) and ask for one of the other sex: the plan then
  // breeds or captures it. Repeated for what that uncovers (the cheaper parent's own recipe may be
  // blocked the same way).
  const sexNeed: Record<string, 'M' | 'F'> = {}
  const supply = { ...usableStock }
  const held = new Set<string>()
  for (let round = 0; round < 12; round++) {
    let changed = false
    for (const c of colorsOf(species)) {
      if (!c.parents || held.has(c.name) || (plan.demand[c.name] ?? 0) <= 0) continue
      if (plan.reborn.has(c.name)) continue // not from its recipe
      const [x, y] = c.parents
      const sx = bySex[x]
      const sy = bySex[y]
      if (!sx || !sy || sx.M + sx.F === 0 || sy.M + sy.F === 0) continue
      if ((sx.M > 0 && sy.F > 0) || (sx.F > 0 && sy.M > 0)) continue
      held.add(c.name)
      const cheap = genOf(species, x) <= genOf(species, y) ? x : y
      if (sexNeed[cheap]) continue
      sexNeed[cheap] = sx.M > 0 ? 'F' : 'M' // both colours are all of one and the same sex here
      // Hold back copies until the plan really makes a fresh one, however many of the wrong sex are
      // in stock (five ♀ Ivoire still make no ♂) and whatever cloning would have recovered.
      do {
        supply[cheap] = Math.max(0, (supply[cheap] ?? 0) - 1)
        plan = planFor(supply)
      } while ((plan.demand[cheap] ?? 0) <= 0 && (supply[cheap] ?? 0) > 0)
      changed = true
    }
    if (!changed) break
  }

  return { done, obtained, usableStock: supply, ownedStock, sinkStock, plan, sexNeed }
}
