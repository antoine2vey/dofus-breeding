// Purchase planner — "what should I buy to finish the current succès step faster?"
//
// The step is the lowest generation that still has a colour you neither own nor have the succès
// for (the frontier). Only that step is planned: nothing above it.
//
// Each option cuts the recipe tree at a depth: depth 0 buys the missing colour itself, depth 1 buys
// its two parents and breeds once, depth 2 buys the grandparents and breeds twice, and so on, down to
// "buy nothing" (breed everything, capture the gen-1 bases). Above the cut, every needed mount is
// bred; at the cut it is bought; gen-1 bases on the way are captured (never bought). Usable stock
// (non-sterile, non-keeper) is spent first, highest in the tree first.
//
// Counts follow the same rules as the main planner (colors.ts solve): a cross sterilises both
// parents, so a miss costs a fresh pair; clonage turns two same-colour steriles into one fertile,
// which saves floor((uses−1)/2) mounts of a colour used `uses` times. A cross's chance of giving the
// wanted colour comes from the genealogy-aware odds engine (crossOdds), with a bought or bred mount's
// own parents assumed to be its recipe parents.
//
// Sexes: a cross needs a ♂ and a ♀. Stock mounts keep their sex; each bought mount gets the sex
// that pairs it with its partner. Captures can be taken at any sex, so they are listed by count and
// the sexes they should have.

import { crossOdds } from './odds.js'
import { byNameOf, colorsOf, type Species } from './species.js'

export interface PurchaseMount {
  readonly color: string
  readonly sex: 'M' | 'F'
  readonly status: 'sterile' | 'fertile' | 'feconde'
  readonly keeper: boolean
}

export interface PurchaseInput {
  readonly mounts: ReadonlyArray<PurchaseMount>
  /** Colours whose succès is unlocked. */
  readonly achievements?: ReadonlyArray<string>
  /** Parent level the crosses are planned at (the autopilot uses 60). */
  readonly level: number
  readonly optimakina: boolean
}

/** A colour to buy or capture, with the sexes it should have. */
export interface SexedCount {
  readonly color: string
  readonly gen: number
  readonly qty: number
  readonly male: number
  readonly female: number
  /** Either sex will do (a colour wanted for itself, not as a parent). */
  readonly either: number
}

export interface PurchaseCross {
  readonly color: string
  readonly gen: number
  readonly parents: readonly [string, string]
  /** Chance one cross gives this colour. */
  readonly chance: number
  /** Crosses expected, misses included (before clonage). */
  readonly expected: number
}

export interface PurchaseOption {
  /** Tree depth bought at: 0 = the colour itself; null = buy nothing. */
  readonly depth: number | null
  readonly buys: ReadonlyArray<SexedCount>
  readonly captures: ReadonlyArray<SexedCount>
  readonly crosses: ReadonlyArray<PurchaseCross>
  /** Mounts bought in all. */
  readonly bought: number
  /** Crosses expected in all (misses included). */
  readonly expectedCrosses: number
  /** Stock mounts this option uses, per colour. */
  readonly fromStock: Readonly<Record<string, number>>
}

export interface PurchasePlan {
  /** The step planned (lowest gen with a missing colour); null when every colour is obtained. */
  readonly gen: number | null
  readonly done: number
  readonly total: number
  /** The colours still missing in that step. */
  readonly missing: ReadonlyArray<string>
  readonly options: ReadonlyArray<PurchaseOption>
}

/** Chance that crossing parent colours a × b gives `child`, from the odds engine. */
export function crossChance(
  species: Species,
  a: string,
  b: string,
  child: string,
  level: number,
  optimakina: boolean
): number {
  const byName = byNameOf(species)
  const gp = (c: string) => [...(byName.get(c)?.parents ?? [])]
  const r = crossOdds(
    species,
    { race: a, grandparents: gp(a) },
    { race: b, grandparents: gp(b) },
    2 * level,
    optimakina
  )
  return r.outcomes.find((o) => o.race === child)?.prob ?? 0
}

/** Mounts needed when a colour is used `uses` times as a parent, with clonage recycling steriles. */
export const freshForUses = (uses: number): number =>
  uses >= 2 ? uses - Math.floor((uses - 1) / 2) : uses

export function purchasePlan(species: Species, input: PurchaseInput): PurchasePlan {
  const byName = byNameOf(species)
  const colors = colorsOf(species)
  const done = new Set((input.achievements ?? []).filter((c) => byName.has(c)))
  const owned = new Set(input.mounts.map((m) => m.color).filter(Boolean))
  const obtained = (c: string) => done.has(c) || owned.has(c)

  const gens = [...new Set(colors.map((c) => c.gen))].sort((a, b) => a - b)
  const gen = gens.find((g) => colors.some((c) => c.gen === g && !obtained(c.name))) ?? null
  if (gen === null)
    return { gen: null, done: done.size, total: colors.length, missing: [], options: [] }
  const step = colors.filter((c) => c.gen === gen)
  const missing = step.filter((c) => !obtained(c.name)).map((c) => c.name)

  // Deepest useful cut: the tallest bred chain under a missing colour.
  const height = (c: string): number => {
    const p = byName.get(c)?.parents
    return p ? 1 + Math.max(height(p[0]), height(p[1])) : 0
  }
  const maxDepth = Math.max(...missing.map(height))
  const depths: Array<number | null> = []
  for (let d = 0; d < maxDepth; d++) depths.push(d)
  depths.push(null)

  const options = depths.map((depth) => planAt(species, input, missing, depth))
  // Two cuts can come out the same (a short branch); keep the first of each distinct plan.
  const seen = new Set<string>()
  const distinct = options.filter((o) => {
    const key = JSON.stringify([o.buys, o.captures, o.crosses.map((c) => c.color)])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return {
    gen,
    done: step.length - missing.length,
    total: step.length,
    missing,
    options: distinct
  }
}

function planAt(
  species: Species,
  input: PurchaseInput,
  missing: ReadonlyArray<string>,
  depth: number | null
): PurchaseOption {
  const byName = byNameOf(species)
  const genOf = (c: string) => byName.get(c)?.gen ?? 0

  // Usable stock, by colour, each mount with its sex (spent first, highest in the tree first).
  const stock = new Map<string, Array<'M' | 'F'>>()
  for (const m of input.mounts)
    if (m.color && m.status !== 'sterile' && !m.keeper)
      (stock.get(m.color) ?? stock.set(m.color, []).get(m.color)!).push(m.sex)
  const fromStock: Record<string, number> = {}
  const take = (c: string, n: number, prefer?: 'M' | 'F'): Array<'M' | 'F'> => {
    const pool = stock.get(c) ?? []
    const out: Array<'M' | 'F'> = []
    while (out.length < n && pool.length) {
      const i = prefer ? pool.indexOf(prefer) : -1
      out.push(pool.splice(i >= 0 ? i : 0, 1)[0])
    }
    if (out.length) fromStock[c] = (fromStock[c] ?? 0) + out.length
    return out
  }

  const buys = new Map<string, { male: number; female: number; either: number }>()
  const captures = new Map<string, { male: number; female: number; either: number }>()
  const add = (into: typeof buys, c: string, sex: 'M' | 'F' | null) => {
    const e = into.get(c) ?? into.set(c, { male: 0, female: 0, either: 0 }).get(c)!
    if (sex === 'M') e.male++
    else if (sex === 'F') e.female++
    else e.either++
  }
  const crosses: PurchaseCross[] = []

  // Breadth-first by tree depth: everything a level needs is known before the level below.
  // Each want: a colour, how many fresh mounts, and the sexes they should have (null = either).
  type Want = { color: string; sexes: Array<'M' | 'F' | null> }
  let level: Want[] = missing.map((c) => ({ color: c, sexes: [null] }))
  for (let d = 0; level.length; d++) {
    const next: Want[] = []
    // Merge wants of the same colour on this level.
    const merged = new Map<string, Array<'M' | 'F' | null>>()
    for (const w of level) merged.set(w.color, [...(merged.get(w.color) ?? []), ...w.sexes])
    for (const [color, sexes] of merged) {
      const def = byName.get(color)
      // Stock first: a wanted sex takes a stock mount of that sex when there is one.
      const left: Array<'M' | 'F' | null> = []
      for (const s of sexes) if (take(color, 1, s ?? undefined).length === 0) left.push(s)
      if (!left.length) continue
      if (!def?.parents) {
        // Gen-1 base: captured, at the sex wanted.
        for (const s of left) add(captures, color, s)
        continue
      }
      if (depth !== null && d === depth) {
        for (const s of left) add(buys, color, s)
        continue
      }
      // Bred: each success needs crosses; each cross uses one of each parent colour.
      const [a, b] = def.parents
      const chance = Math.max(
        0.02,
        crossChance(species, a, b, color, input.level, input.optimakina)
      )
      const expected = left.length / chance
      crosses.push({ color, gen: def.gen, parents: def.parents, chance, expected })
      const uses = Math.ceil(expected - 1e-9)
      const n = freshForUses(uses)
      // Pair them: stock of one parent fixes the other's sex; otherwise a is ♂ and b is ♀.
      const aStock = (stock.get(a) ?? []).slice(0, n)
      const bStock = (stock.get(b) ?? []).slice(0, n)
      const aSex: Array<'M' | 'F' | null> = []
      const bSex: Array<'M' | 'F' | null> = []
      for (let i = 0; i < n; i++) {
        const sa = aStock[i]
        const sb = bStock[i]
        if (sa && sb) aSex.push(sa), bSex.push(sb)
        else if (sa) aSex.push(sa), bSex.push(sa === 'M' ? 'F' : 'M')
        else if (sb) bSex.push(sb), aSex.push(sb === 'M' ? 'F' : 'M')
        else aSex.push('M'), bSex.push('F')
      }
      next.push({ color: a, sexes: aSex }, { color: b, sexes: bSex })
    }
    level = next
  }

  const sexed = (m: typeof buys): SexedCount[] =>
    [...m]
      .map(([color, s]) => ({ color, gen: genOf(color), qty: s.male + s.female + s.either, ...s }))
      .sort((x, y) => y.gen - x.gen || x.color.localeCompare(y.color))
  const buyList = sexed(buys)
  return {
    depth,
    buys: buyList,
    captures: sexed(captures),
    crosses,
    bought: buyList.reduce((n, b) => n + b.qty, 0),
    expectedCrosses: crosses.reduce((n, c) => n + c.expected, 0),
    fromStock
  }
}
