// The ways of running the herd that are compared. `app` is the app's own planner; the others are
// ideas, each a handful of settings of the same few parts, so what helps can be told apart.

import { type AssistantPlan, assistantPlan } from '../../packages/core/src/assistant.js'
import { LAB_GROUP } from '../../packages/core/src/breeding.js'
import { childSexFor } from '../../packages/core/src/sex.js'
import {
  ancestorsOf,
  COLOURS,
  type Cross,
  gen,
  type Mount,
  oddsOf,
  pBase,
  RECIPES,
  S,
  SLOTS,
  type Strategy,
  type World
} from './model.js'

const PLAN_LEVEL = 39 // what the app takes its parents to be at
const usable = (m: Mount) => m.state !== 'sterile'
const idle = (m: Mount) => m.pen === null

// ── the app's planner ────────────────────────────────────────────────────────

const planOf = (
  w: World,
  ahead: number,
  reserve?: { readonly aimed: ReadonlyArray<string> }
): AssistantPlan => {
  const busy = new Set(w.mounts.flatMap((m) => (m.pen === null ? [] : [m.pen])))
  return assistantPlan(S, {
    mounts: w.mounts.map((m) => ({
      id: m.id,
      name: '',
      color: m.color,
      sex: m.sex,
      status: m.state,
      keeper: false,
      enclosId: m.pen,
      grandparents: m.parents,
      ...(m.received ? { received: true } : {})
    })),
    enclos: [
      ...[...busy].map((id) => ({ id, name: '', focus: [], count: SLOTS })),
      ...Array.from({ length: ahead }, (_, i) => ({ id: -1 - i, name: '', focus: [], count: 0 }))
    ],
    targetGen: 10,
    level: PLAN_LEVEL,
    optimakina: false,
    animakina: true,
    achievements: [...w.obtained],
    ...(reserve ? { reserve: { acrossColours: true, ...reserve } } : {})
  })
}
const byId = (w: World) => new Map(w.mounts.map((m) => [m.id, m]))

const app = (): Strategy => ({
  raise: (w, room) => {
    const at = byId(w)
    return planOf(w, room / SLOTS + 1).nextStep.raise.flatMap((r) =>
      r.mountIds.map((id) => at.get(id)!)
    )
  },
  breed: (w) => {
    const at = byId(w)
    return planOf(w, 0)
      .nextStep.breed.slice(0, LAB_GROUP)
      .map((b) => {
        const [x, y] = [at.get(b.aId)!, at.get(b.bId)!]
        return {
          m: x.sex === 'M' ? x : y,
          f: x.sex === 'M' ? y : x,
          ...(b.sex ? { sex: b.sex } : {})
        }
      })
  },
  clone: sameColour
})

/** Reserve as the app has it (core reserve.ts), its crosses decided a group at a time before any of
 *  their children is known, as src/Breeding.ts planCrosses. */
const appReserve = (): Strategy => ({
  raise: (w, room) => {
    const at = byId(w)
    return planOf(w, room / SLOTS + 1, { aimed: [] }).nextStep.raise.flatMap((r) =>
      r.mountIds.map((id) => at.get(id)!)
    )
  },
  breed: (w) => {
    const at = byId(w)
    const crosses: Cross[] = []
    const aimed: string[] = []
    let mounts = w.mounts
    while (crosses.length < LAB_GROUP) {
      const b = planOf({ ...w, mounts }, 0, { aimed }).nextStep.breed[0]
      if (!b) break
      const [m, f] = [at.get(b.aId)!, at.get(b.bId)!]
      crosses.push({ m, f, ...(b.sex ? { sex: b.sex } : {}) })
      aimed.push(b.intended)
      const child: Mount = {
        id: -crosses.length,
        color: b.intended,
        parents: [m.color, f.color],
        sex: b.sex ?? 'F',
        state: 'fertile',
        pen: null,
        serenity: 0,
        endurance: 0,
        maturite: 0,
        amour: 0,
        xp: 0,
        received: true
      }
      mounts = [
        ...mounts.map((x) => (x === m || x === f ? { ...x, state: 'sterile' as const } : x)),
        child
      ]
    }
    return crosses
  },
  clone: (w) => {
    const at = byId(w)
    return planOf(w, 0, { aimed: [] }).nextStep.clone.map(
      (c) => [at.get(c.aId)!, at.get(c.bId)!] as const
    )
  }
})

// ── cloning ──────────────────────────────────────────────────────────────────

const pairsBy = (ms: ReadonlyArray<Mount>, key: (m: Mount) => string | number) => {
  const waiting = new Map<string | number, Mount>()
  const pairs: Array<[Mount, Mount]> = []
  for (const m of ms) {
    const k = key(m)
    const other = waiting.get(k)
    if (!other) waiting.set(k, m)
    else {
      pairs.push([other, m])
      waiting.delete(k)
    }
  }
  return { pairs, left: [...waiting.values()] }
}
/** Two of the same colour, as the app. */
function sameColour(w: World) {
  return pairsBy(
    w.mounts.filter((m) => !usable(m)),
    (m) => m.color
  ).pairs
}
/** Then the odd ones left, two of the same generation: one of the two comes back. */
function sameGeneration(w: World, held: (c: string) => boolean = () => false) {
  const { pairs, left } = pairsBy(
    w.mounts.filter((m) => !usable(m)),
    (m) => m.color
  )
  return [
    ...pairs,
    ...pairsBy(
      left.filter((m) => !held(m.color)),
      (m) => gen(m.color)
    ).pairs
  ]
}

// ── prices: what one more mount of a colour is worth ─────────────────────────

export interface MarketOpts {
  /** Worth of a generation over the one below. */
  readonly base: number
  /** A missing colour, over a parent of the same generation the herd is short of. */
  readonly prize: number
  /** Part of its price a parent loses in a cross (a cloning gives about half of it back). */
  readonly cost: number
  /** A mount is also worth this part of its best parent's colour: it carries that lineage. */
  readonly carry: number
  /** Parents used up for each cross, clonings and misses given back. */
  readonly use: number
  readonly clone: 'colour' | 'generation'
  /** Hold a cross back when a clearly better one is coming from the enclos (0 = never). */
  readonly patience: number
  /** Never sit idle: with nothing worth its cost left, take the best there is all the same. */
  readonly relent: boolean
  /** A generation 1 colour, which no recipe makes, is worth one of this generation. */
  readonly rootAs: number
  /** How many times its price a colour may reach when far more are needed than there are. */
  readonly scarce: number
  /** A needed colour with fewer mounts than this is in danger: dearer and dearer, down to none. */
  readonly keep: number
  /** Which colours the reserve is for. */
  readonly keepOf: 'gen1' | 'single' | 'all'
  /** Leave the stériles of a colour in danger to their own colour. */
  readonly careful: boolean
  /** A missing colour is worth this many times more when one of its parents is in danger. */
  readonly urgent: number
  /** Generations an Optimakina goes on, aimed at a missing colour. */
  readonly optimakinaFrom?: number
}
export const MARKET: MarketOpts = {
  base: 1.6,
  prize: 1,
  cost: 0.5,
  carry: 0.5,
  use: 0.5,
  clone: 'generation',
  patience: 0,
  relent: true,
  rootAs: 1,
  scarce: 1,
  keep: 0,
  keepOf: 'single',
  careful: false,
  urgent: 1
}

/** How many parents of each colour the missing ones still take, misses counted. */
const needs = (w: World, o: MarketOpts): Map<string, number> => {
  const stock = new Map<string, number>()
  for (const m of w.mounts) if (usable(m)) stock.set(m.color, (stock.get(m.color) ?? 0) + 1)
  const uses = new Map<string, number>()
  const hit = pBase(2 * w.level) * 0.8 // a fifth of the hits go to a cousin of the colour aimed at
  for (const c of [...COLOURS].sort((a, b) => b.gen - a.gen)) {
    if (!c.parents) continue
    const make =
      (w.obtained.has(c.name) ? 0 : 1) +
      Math.max(0, (uses.get(c.name) ?? 0) - (stock.get(c.name) ?? 0))
    if (!make) continue
    for (const p of c.parents) uses.set(p, (uses.get(p) ?? 0) + (make / hit) * o.use)
  }
  return uses
}

/** The needed colours the herd is about to lose, from 0 (enough of them) to 1 (none left). */
const dangerOf = (w: World, o: MarketOpts): Map<string, number> => {
  if (!o.keep) return new Map()
  const all = new Map<string, number>()
  for (const m of w.mounts) all.set(m.color, (all.get(m.color) ?? 0) + (usable(m) ? 1 : 0.5))
  const needed = ancestorsOf(COLOURS.flatMap((c) => (w.obtained.has(c.name) ? [] : [c.name])))
  return new Map(
    COLOURS.flatMap((c) => {
      const short = 1 - (all.get(c.name) ?? 0) / o.keep
      const kept = o.keepOf === 'all' || (o.keepOf === 'gen1' ? !c.parents : c.gen % 2 === 1)
      return short > 0 && kept && c.gen < 10 && needed.has(c.name) ? [[c.name, short] as const] : []
    })
  )
}

interface Prices {
  readonly parent: (c: string) => number
  readonly prize: (c: string) => number
}
const pricesOf = (w: World, o: MarketOpts): Prices => {
  const uses = needs(w, o)
  const stock = new Map<string, number>()
  for (const m of w.mounts) if (usable(m)) stock.set(m.color, (stock.get(m.color) ?? 0) + 1)
  const danger = dangerOf(w, o)
  const parent = new Map(
    COLOURS.map((c) => [
      c.name,
      o.base ** (c.parents ? c.gen : o.rootAs) *
        Math.min(o.scarce, (uses.get(c.name) ?? 0) / (1 + (stock.get(c.name) ?? 0))) +
        // What it would cost not to have it: the missing colours that hang on it.
        (danger.get(c.name) ?? 0) * o.base ** 10
    ])
  )
  const hurry = (c: string) => (RECIPES.get(c)?.some((p) => danger.has(p)) ? o.urgent : 1)
  return {
    parent: (c) => parent.get(c) ?? 0,
    prize: (c) => (w.obtained.has(c) ? 0 : o.prize * hurry(c) * o.base ** gen(c))
  }
}

/** More féconde mounts than this without a cross worth making: the herd is short of partners. */
const STUCK = 20

interface Pair {
  readonly m: Mount
  readonly f: Mount
  gain: number
}

/**
 * Disjoint pairs, best first. A missing colour already aimed at counts for what is left of the
 * chance it still misses, so the pairs spread over the colours.
 */
const bestPairs = (
  ms: ReadonlyArray<Mount>,
  w: World,
  o: MarketOpts,
  prices: Prices,
  most: number,
  bias: (m: Mount) => number = () => 0
): Pair[] => {
  const males = ms.filter((m) => m.sex === 'M')
  const females = ms.filter((m) => m.sex === 'F')
  const left = new Map<string, number>()
  const p = pBase(2 * w.level)
  const worth = (m: Mount) =>
    o.cost *
    Math.max(
      prices.parent(m.color),
      o.carry * Math.max(0, ...m.parents.map((c) => prices.parent(c)))
    )
  const costs = new Map(ms.map((m) => [m.id, worth(m) + bias(m)]))
  const seen = new Map<string, number>()
  const gross = (m: Mount, f: Mount): number => {
    const odds = oddsOf(m, f)
    const v = (c: string) => prices.parent(c) + prices.prize(c) * (left.get(c) ?? 1)
    let hit = 0
    for (const [c, share] of odds.hit) hit += share * v(c)
    if (!odds.miss.length) return hit
    let miss = 0
    for (const [c, share] of odds.miss) miss += share * v(c)
    return p * hit + (1 - p) * miss
  }
  // Pairs of the same two lineages are worth the same: only the count of each matters.
  const kind = (m: Mount) => `${m.color}|${[...m.parents].sort().join('|')}`
  const kinds = new Map(ms.map((m) => [m.id, kind(m)]))
  const pairs: Pair[] = []
  for (const m of males)
    for (const f of females) {
      const k = `${kinds.get(m.id)}#${kinds.get(f.id)}`
      let g = seen.get(k)
      if (g === undefined) {
        g = gross(m, f)
        seen.set(k, g)
      }
      const gain = g - costs.get(m.id)! - costs.get(f.id)!
      if (gain > 1e-6) pairs.push({ m, f, gain })
    }
  pairs.sort((a, b) => b.gain - a.gain)
  const out: Pair[] = []
  const taken = new Set<number>()
  // Prizes only go down, so a gain worked out anew that still beats the next one is the best.
  for (let i = 0; i < pairs.length && out.length < most; i++) {
    const x = pairs[i]!
    if (taken.has(x.m.id) || taken.has(x.f.id)) continue
    const now = gross(x.m, x.f) - costs.get(x.m.id)! - costs.get(x.f.id)!
    if (now < x.gain - 1e-9) {
      if (now <= 1e-6) continue
      x.gain = now
      // Back in its place among those still to come.
      let j = i + 1
      while (j < pairs.length && pairs[j]!.gain > now) j++
      if (j > i + 1) {
        pairs.splice(j, 0, x)
        continue
      }
    }
    out.push(x)
    taken.add(x.m.id).add(x.f.id)
    const odds = oddsOf(x.m, x.f)
    for (const [c, share] of odds.hit)
      if (!w.obtained.has(c)) left.set(c, (left.get(c) ?? 1) * (1 - p * share))
  }
  return out
}

const sexOf = (w: World, prices: Prices, m: Mount, f: Mount) => {
  const odds = oddsOf(m, f)
  const p = pBase(2 * w.level)
  return childSexFor(
    S,
    [
      ...odds.hit.map(([race, s]) => ({ race, prob: s * p })),
      ...odds.miss.map(([race, s]) => ({ race, prob: s * (1 - p) }))
    ],
    w.mounts.map((x) => ({ id: x.id, color: x.color, sex: x.sex, status: x.state, keeper: false })),
    [m.id, f.id],
    (c) => prices.parent(c) > 0 || prices.prize(c) > 0
  ).sex
}

/** Every mount, spare or not, goes where it is worth the most. */
const market = (o: MarketOpts): Strategy => {
  const costs = o.relent ? [o.cost, o.cost / 3, 0] : [o.cost]
  const cross = (w: World, prices: Prices, x: Pair): Cross => {
    const odds = oddsOf(x.m, x.f)
    const aims = odds.hit.some(([c, s]) => s > 0.3 && !w.obtained.has(c))
    return o.optimakinaFrom !== undefined && odds.targetGen >= o.optimakinaFrom && aims
      ? { m: x.m, f: x.f, optimakina: true }
      : { m: x.m, f: x.f, sex: sexOf(w, prices, x.m, x.f) }
  }
  return {
    raise: (w, room) => {
      const prices = pricesOf(w, o)
      const all = w.mounts.filter(usable)
      const wanted = new Set<Mount>()
      for (const cost of costs) {
        for (const x of bestPairs(all, w, { ...o, cost }, prices, Number.POSITIVE_INFINITY)) {
          for (const m of [x.m, x.f]) if (m.state === 'fertile' && idle(m)) wanted.add(m)
          if (wanted.size >= room) return [...wanted]
        }
      }
      return [...wanted]
    },
    breed: (w) => {
      const prices = pricesOf(w, o)
      const ready = w.mounts.filter((m) => m.state === 'feconde')
      if (!ready.length) return []
      let now = bestPairs(ready, w, o, prices, LAB_GROUP)
      // Féconde mounts nobody wants pile up, or nothing is left in the enclos: take what there is.
      const stuck = ready.length > STUCK || !w.mounts.some((m) => m.pen !== null)
      if (stuck)
        for (const cost of costs.slice(1))
          if (!now.length) now = bestPairs(ready, w, { ...o, cost }, prices, 1)
      const raising = o.patience ? w.mounts.filter((m) => m.pen !== null) : []
      if (!raising.length) return now.slice(0, 1).map((x) => cross(w, prices, x))
      // What each would do with the mounts now in the enclos as well.
      const later = bestPairs([...ready, ...raising], w, o, prices, Number.POSITIVE_INFINITY)
      const best = new Map(
        later.flatMap((x) => [[x.m.id, x.gain] as const, [x.f.id, x.gain] as const])
      )
      return now
        .filter(
          (x) => 2 * x.gain >= o.patience * ((best.get(x.m.id) ?? 0) + (best.get(x.f.id) ?? 0))
        )
        .slice(0, 1)
        .map((x) => cross(w, prices, x))
    },
    clone: (w) => {
      if (o.clone === 'colour') return sameColour(w)
      const danger = o.careful ? dangerOf(w, o) : undefined
      return sameGeneration(w, (c) => danger?.has(c) ?? false)
    }
  }
}

/** The app first; what it leaves idle (places, féconde mounts) goes to the market. */
const appThenMarket = (o: MarketOpts): Strategy => {
  const [a, b] = [app(), market(o)]
  return {
    raise: (w, room) => {
      const first = a.raise(w, room)
      if (first.length >= room) return first
      const has = new Set(first.map((m) => m.id))
      return [...first, ...b.raise(w, room).filter((m) => !has.has(m.id))]
    },
    breed: (w) => {
      const first = a.breed(w)
      return first.length ? first : b.breed(w)
    },
    clone: b.clone
  }
}

/** The app's crosses over the market's raising, and the other way round: which half matters. */
const mixed = (raise: Strategy, breed: Strategy, last: Strategy): Strategy => ({
  raise: raise.raise,
  breed: (w) => {
    const first = breed.breed(w)
    return first.length ? first : last.breed(w)
  },
  clone: last.clone
})

const RESERVE: Partial<MarketOpts> = {
  base: 3,
  scarce: 4,
  keep: 4,
  careful: true,
  urgent: 8
}

export interface Entry {
  readonly what: string
  readonly make: () => Strategy
}
const m = (x: Partial<MarketOpts> = {}) => market({ ...MARKET, ...x })

export const STRATEGIES: Readonly<Record<string, Entry>> = {
  app: { what: 'the app until 2026-12-26', make: app },
  appReserve: { what: 'reserve as the app has it (core reserve.ts)', make: appReserve },
  appCloneGen: {
    what: 'the app + odd steriles cloned by generation',
    make: () => ({ ...app(), clone: (w) => sameGeneration(w) })
  },
  appSpares: {
    what: 'the app + idle places and leftovers given to spare mounts',
    make: () => appThenMarket({ ...MARKET, clone: 'colour' })
  },
  appBoth: { what: 'the app + both', make: () => appThenMarket(MARKET) },
  marketRaise: {
    what: 'market raising, app crosses, market leftovers',
    make: () => mixed(m(), app(), m())
  },
  marketBreed: { what: 'app raising, market crosses', make: () => mixed(app(), m(), m()) },
  market: { what: 'every mount goes where it is worth the most', make: () => m() },
  marketQuits: {
    what: 'market that stops when no cross is worth its cost',
    make: () => m({ relent: false })
  },
  marketColour: { what: 'market, same-colour clonings only', make: () => m({ clone: 'colour' }) },
  marketRoots: {
    what: 'market, generation 1 protected (worth a gen 5)',
    make: () => m({ rootAs: 5 })
  },
  marketFlat: { what: 'market, generations worth alike', make: () => m({ base: 1.25 }) },
  marketSteep: { what: 'market, high generations worth more', make: () => m({ base: 2.2 }) },
  marketPrize: { what: 'market, missing colours worth 4x', make: () => m({ prize: 4 }) },
  marketSupply: { what: 'market, parents before missing colours', make: () => m({ prize: 0.3 }) },
  marketPatient: { what: 'market, waits for a better partner', make: () => m({ patience: 0.8 }) },
  reserve: {
    what: 'market that never lets go of a needed colour, endangered ones first',
    make: () => m(RESERVE)
  },
  reserveColour: {
    what: 'reserve, same-colour clonings only',
    make: () => m({ ...RESERVE, clone: 'colour' })
  },
  reserveOpti: {
    what: 'reserve, Optimakinas on missing colours from generation 6',
    make: () => m({ ...RESERVE, optimakinaFrom: 6 })
  }
}
/** Settings for a sweep: "base=1.6,prize=2". */
const tuned = (text: string): Entry => ({
  what: text,
  make: () =>
    m(
      Object.fromEntries(
        text.split(',').map((kv) => {
          const [k, v] = kv.split('=') as [string, string]
          return [
            k,
            v === 'true' || v === 'false' ? v === 'true' : Number.isNaN(Number(v)) ? v : Number(v)
          ]
        })
      )
    )
})

export const entryOf = (name: string): Entry => {
  const e = name.includes('=') ? tuned(name) : STRATEGIES[name]
  if (!e) throw new Error(`no strategy ${name}`)
  return e
}
