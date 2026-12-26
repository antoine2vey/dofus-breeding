// The "reserve" way of running a herd to its last colours: every mount, spare or not, goes into the
// cross where it is worth the most, and no colour still needed is let go of. Pure.
//
// What went wrong with one mount per needed colour, lowest generation first (scripts/strategy-lab,
// 2026-12-26, a real herd of 174 muldos, 87 colours missing): a cross sterilises both parents and a
// cloning gives one mount back for two, so colours drift, and a generation 1 colour that dies out
// never comes back. The herd ran dry with 8 of the 50 gen 10 on average. Priced as here, 34 of 48
// simulated games got every colour with nothing captured, against 0 of 48.
//
// A price per colour: its generation, times how short the herd is of it. A cross is worth what its
// child may be, less part of the parents' price. Colours about to die out are dear, and the missing
// colours that hang on them are crossed first.

import type { CloneAction } from './assistant.js'
import { crossOdds, pTargetFor } from './odds.js'
import type { BreedAction, InvMount } from './recommend.js'
import { childSexFor } from './sex.js'
import { colorsOf, genOf, type Species } from './species.js'

/** Worth of a generation over the one below. */
const BASE = 3
/** Part of its price a parent loses in a cross: a cloning gives about half of it back. */
const COST = 0.5
/** A mount is also worth this part of its best parent's colour: it carries that lineage. */
const CARRY = 0.5
/** Parents used up for each cross, clonings and misses given back. */
const USE = 0.5
/** How many times its price a colour may reach when far more are needed than there are. */
const SCARCE = 4
/** A needed single colour with fewer mounts than this is in danger. */
const KEEP = 4
/** A missing colour is worth this many times more when one of its parents is in danger. */
const URGENT = 8
/** With nothing worth its cost left, the parents count for less, then for nothing. */
const RELENT = [COST, COST / 3, 0]
/** More féconde mounts than this without a cross worth making: the herd is short of partners. */
const STUCK = 20
/** What is left of a missing colour's worth after a cross aimed at it whose child is not known. */
const AIMED = 0.65

export interface ReserveMount extends InvMount {
  readonly enclosId: number | null
}
export interface ReserveInput {
  readonly mounts: ReadonlyArray<ReserveMount>
  readonly obtained: ReadonlySet<string>
  readonly targetGen: number
  /** The level the parents are taken to be at. */
  readonly level: number
  /** Places to fill in the enclos. */
  readonly room: number
  /** Clone two stériles of a generation when their colours are odd ones out. */
  readonly acrossColours?: boolean
  /** Missing colours that crosses already decided on aim at, one entry a cross. */
  readonly aimed?: ReadonlyArray<string>
}
export interface ReservePlan {
  /** Fertile mounts of the étable to raise, best first, at most `room`. */
  readonly raise: ReadonlyArray<number>
  /** Crosses that share no mount, best first. */
  readonly breed: ReadonlyArray<BreedAction>
  readonly clone: ReadonlyArray<CloneAction>
}

type Share = readonly [colour: string, share: number]
interface Odds {
  readonly targetGen: number
  /** Shares of the target generation, and of the rest; each sums to 1 (or is empty). */
  readonly hit: ReadonlyArray<Share>
  readonly miss: ReadonlyArray<Share>
}
const lineageOf = (m: InvMount) => [m.color, ...m.grandparents.filter(Boolean).sort()].join('|')
const known = new Map<string, Odds>()
/** The odds of two lineages, whichever comes first. */
const oddsOf = (species: Species, x: string, y: string): Odds => {
  const key = `${species}#${x < y ? `${x}#${y}` : `${y}#${x}`}`
  const seen = known.get(key)
  if (seen) return seen
  const [a, b] = [x, y].sort().map((l) => {
    const [race, ...grandparents] = l.split('|')
    return { race: race!, grandparents }
  })
  const r = crossOdds(species, a!, b!, 0, false)
  const shares = (target: boolean): Share[] => {
    const xs = r.outcomes.filter((o) => o.isTarget === target)
    const sum = xs.reduce((n, o) => n + o.prob, 0)
    return xs.map((o) => [o.race, o.prob / sum] as const)
  }
  const odds = { targetGen: r.targetGen, hit: shares(true), miss: shares(false) }
  known.set(key, odds)
  return odds
}

interface Pair {
  readonly m: ReserveMount
  readonly f: ReserveMount
  gain: number
}

export function reservePlan(species: Species, input: ReserveInput): ReservePlan {
  const { obtained, targetGen } = input
  const colours = colorsOf(species).filter((c) => c.gen <= targetGen)
  const gen = (c: string) => genOf(species, c)
  const mounts = input.mounts.filter((m) => m.color && !m.keeper)
  const usable = mounts.filter((m) => m.status !== 'sterile')
  const p = pTargetFor(2 * input.level, false)
  const lineage = new Map(mounts.map((m) => [m.id, lineageOf(m)]))
  const oddsFor = (m: InvMount, f: InvMount) =>
    oddsOf(species, lineage.get(m.id)!, lineage.get(f.id)!)

  // ── prices ──
  const count = (ms: ReadonlyArray<ReserveMount>, w: (m: ReserveMount) => number) => {
    const n = new Map<string, number>()
    for (const m of ms) n.set(m.color, (n.get(m.color) ?? 0) + w(m))
    return n
  }
  const stock = count(usable, () => 1)
  const uses = new Map<string, number>()
  const needed = new Set<string>()
  const hit = p * 0.8 // a fifth of the hits go to a cousin of the colour aimed at
  for (const c of [...colours].sort((a, b) => b.gen - a.gen)) {
    if (!obtained.has(c.name)) needed.add(c.name)
    if (!c.parents) continue
    if (needed.has(c.name)) for (const x of c.parents) needed.add(x)
    const make =
      (obtained.has(c.name) ? 0 : 1) +
      Math.max(0, (uses.get(c.name) ?? 0) - (stock.get(c.name) ?? 0))
    if (make) for (const x of c.parents) uses.set(x, (uses.get(x) ?? 0) + (make / hit) * USE)
  }
  /** The needed single colours about to die out, up to 1 with none left. */
  const alive = count(mounts, (m) => (m.status === 'sterile' ? 0.5 : 1))
  const danger = new Map<string, number>()
  for (const c of colours) {
    const short = 1 - (alive.get(c.name) ?? 0) / KEEP
    if (short > 0 && c.gen % 2 === 1 && needed.has(c.name)) danger.set(c.name, short)
  }
  const parentWorth = new Map<string, number>()
  const prize = new Map<string, number>()
  for (const c of colours) {
    const short = Math.min(SCARCE, (uses.get(c.name) ?? 0) / (1 + (stock.get(c.name) ?? 0)))
    parentWorth.set(c.name, BASE ** c.gen * short + (danger.get(c.name) ?? 0) * BASE ** targetGen)
    if (obtained.has(c.name)) continue
    const tries = (input.aimed ?? []).filter((a) => a === c.name).length
    const hurry = c.parents?.some((x) => danger.has(x)) ? URGENT : 1
    prize.set(c.name, hurry * BASE ** c.gen * AIMED ** tries)
  }
  const parent = (c: string) => parentWorth.get(c) ?? 0
  const worth = (c: string) => parent(c) + (prize.get(c) ?? 0)

  // ── crosses: disjoint pairs, best first ──
  /** A missing colour aimed at by an earlier pair counts for the chance that pair still misses it. */
  const bestPairs = (ms: ReadonlyArray<ReserveMount>, cost: number, most: number): Pair[] => {
    const left = new Map<string, number>()
    const costs = new Map(
      ms.map((m) => [
        m.id,
        cost * Math.max(parent(m.color), CARRY * Math.max(0, ...m.grandparents.map(parent)))
      ])
    )
    const costOf = (m: ReserveMount, f: ReserveMount) => costs.get(m.id)! + costs.get(f.id)!
    const value = ([c, share]: Share) =>
      share * (parent(c) + (prize.get(c) ?? 0) * (left.get(c) ?? 1))
    const gross = (m: ReserveMount, f: ReserveMount) => {
      const odds = oddsFor(m, f)
      const sum = (xs: ReadonlyArray<Share>) => xs.reduce((n, x) => n + value(x), 0)
      return odds.miss.length ? p * sum(odds.hit) + (1 - p) * sum(odds.miss) : sum(odds.hit)
    }
    // Pairs of the same two lineages are worth the same.
    const seen = new Map<string, number>()
    const pairs: Pair[] = []
    for (const m of ms) {
      if (m.sex !== 'M') continue
      for (const f of ms) {
        if (f.sex !== 'F') continue
        const key = `${lineage.get(m.id)}#${lineage.get(f.id)}`
        let g = seen.get(key)
        if (g === undefined) {
          g = gross(m, f)
          seen.set(key, g)
        }
        const gain = g - costOf(m, f)
        if (gain > 1e-6) pairs.push({ m, f, gain })
      }
    }
    pairs.sort((a, b) => b.gain - a.gain)
    const out: Pair[] = []
    const taken = new Set<number>()
    for (let i = 0; i < pairs.length && out.length < most; i++) {
      const x = pairs[i]!
      if (taken.has(x.m.id) || taken.has(x.f.id)) continue
      const now = gross(x.m, x.f) - costOf(x.m, x.f)
      if (now < x.gain - 1e-9) {
        // Prizes only go down: back in its place among those still to come.
        if (now <= 1e-6) continue
        x.gain = now
        let j = i + 1
        while (j < pairs.length && pairs[j]!.gain > now) j++
        if (j > i + 1) {
          pairs.splice(j, 0, x)
          continue
        }
      }
      out.push(x)
      taken.add(x.m.id).add(x.f.id)
      for (const [c, share] of oddsFor(x.m, x.f).hit)
        if (prize.has(c)) left.set(c, (left.get(c) ?? 1) * (1 - p * share))
    }
    return out
  }

  const raise = new Set<number>()
  for (const cost of input.room > 0 ? RELENT : []) {
    if (raise.size >= input.room) break
    for (const { m, f } of bestPairs(usable, cost, Number.POSITIVE_INFINITY))
      for (const x of [m, f]) if (x.status === 'fertile' && x.enclosId === null) raise.add(x.id)
  }

  const ready = usable.filter((m) => m.status === 'feconde')
  let pairs = bestPairs(ready, COST, Number.POSITIVE_INFINITY)
  // Féconde mounts nobody wants pile up, or nothing is being raised: take the best there is.
  const stuck = ready.length > STUCK || !mounts.some((m) => m.enclosId !== null)
  for (const cost of stuck ? RELENT.slice(1) : [])
    if (!pairs.length) pairs = bestPairs(ready, cost, 1)

  const label = (m: ReserveMount) => m.name || `${m.color} ${m.sex === 'F' ? '♀' : '♂'} #${m.id}`
  const breed = pairs.map(({ m, f, gain }): BreedAction => {
    const odds = oddsFor(m, f)
    const outcomes = [
      ...odds.hit.map(([race, s]) => ({ race, prob: odds.miss.length ? s * p : s })),
      ...odds.miss.map(([race, s]) => ({ race, prob: s * (1 - p) }))
    ].sort((a, b) => b.prob - a.prob)
    // What it is for: the missing colour it may give, else what is worth the most.
    const missing = outcomes.filter((o) => o.prob > 0.02 && prize.has(o.race))
    const by = missing.length ? (c: string) => prize.get(c) ?? 0 : worth
    const aim = (missing.length ? missing : outcomes).reduce((x, o) =>
      o.prob * by(o.race) > x.prob * by(x.race) ? o : x
    ).race
    const sexed = childSexFor(species, outcomes, mounts, [m.id, f.id], (c) => worth(c) > 0)
    return {
      aId: m.id,
      bId: f.id,
      aLabel: label(m),
      bLabel: label(f),
      targetGen: odds.targetGen,
      top: outcomes
        .filter((o) => o.prob > 0.02)
        .slice(0, 4)
        .map((o) => ({ ...o, gen: gen(o.race) })),
      intended: aim,
      score: gain,
      rationale: obtained.has(aim)
        ? `garde ou refait « ${aim} » (gen ${gen(aim)})`
        : `vise « ${aim} » (couleur manquante, gen ${gen(aim)})`,
      sex: sexed.sex,
      sexWhy: sexed.why,
      makina: 'animakina'
    }
  })

  // ── clonings: two of a colour, then the odd ones out, two of a generation ──
  const clone: CloneAction[] = []
  const pairUp = (ms: ReadonlyArray<ReserveMount>, key: (m: ReserveMount) => string | number) => {
    const waiting = new Map<string | number, ReserveMount>()
    for (const m of ms) {
      const other = waiting.get(key(m))
      if (!other) {
        waiting.set(key(m), m)
        continue
      }
      waiting.delete(key(m))
      clone.push({
        aId: other.id,
        bId: m.id,
        color: other.color,
        ...(other.color === m.color ? {} : { otherColor: m.color }),
        reason: '2 stériles → 1 survivante fertile'
      })
    }
    return [...waiting.values()]
  }
  const odd = pairUp(
    mounts.filter((m) => m.status === 'sterile'),
    (m) => m.color
  )
  // One of the two colours is lost: never one in danger.
  if (input.acrossColours)
    pairUp(
      odd.filter((m) => !danger.has(m.color)),
      (m) => gen(m.color)
    )

  return { raise: [...raise].slice(0, input.room), breed, clone }
}
