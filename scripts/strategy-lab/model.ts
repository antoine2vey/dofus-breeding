// A fast model of a herd's coming weeks, to compare ways of running it: which mounts to raise, which
// to cross, which to clone. Much coarser than packages/core/src/wave-game.ts (a raised group is one
// event, not thousands of ticks), so a strategy can be played on dozens of lucks in seconds.
//
// Real: the cross odds, the recipes, the parents' level (from the XP bar), the makina rule (one a
// cross: an Animakina chooses the sex, an Optimakina adds 20 %), one cloning = one of the two rides
// kept at random with its serenity, ten places an enclos, two bars at once.
// Left out: failed commands, twins, bars that run dry, the breaks and the PC being off.

import { crossOdds } from '../../packages/core/src/odds.js'
import { GROUP_MIN, GROUP_WAIT_MS } from '../../packages/core/src/pipeline.js'
import { colorsOf, genOf, type Species } from '../../packages/core/src/species.js'
import { type Rng, rng } from '../../packages/core/src/wave-game.js'

export const S: Species = 'muldo'
export const DAY = 24 * 3600_000
export const COLOURS = colorsOf(S)
export const SLOTS = 10
const TICK_MS = 10_000
const FULL = 20_000
/** Moves, bar changes and reads around a group. */
const OVERHEAD_MS = 6 * 60_000
/** A cross or a cloning, one after the other. */
const LAB_MS = 6_000

export const gen = (() => {
  const g = new Map(COLOURS.map((c) => [c.name, genOf(S, c.name)]))
  return (c: string) => g.get(c) ?? 0
})()
export const RECIPES = new Map(COLOURS.flatMap((c) => (c.parents ? [[c.name, c.parents]] : [])))

const UP = [...COLOURS].sort((a, b) => a.gen - b.gen)
/** The colours that lead to these, themselves included. */
export const ancestorsOf = (cs: Iterable<string>): Set<string> => {
  const out = new Set(cs)
  for (const c of [...UP].reverse())
    if (out.has(c.name)) for (const p of c.parents ?? []) out.add(p)
  return out
}

export type State = 'fertile' | 'feconde' | 'sterile'
export interface Mount {
  readonly id: number
  readonly color: string
  readonly parents: ReadonlyArray<string>
  sex: 'M' | 'F'
  state: State
  /** The enclos it is raised in. */
  pen: number | null
  serenity: number
  endurance: number
  maturite: number
  amour: number
  xp: number
  received?: boolean
}

/** Level by XP, as read on the herd's mounts (2026-12-26). */
const LEVELS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [170, 5],
  [960, 10],
  [2520, 16],
  [5080, 22],
  [10080, 29],
  [11370, 31],
  [13400, 33],
  [15060, 35],
  [25500, 43],
  [30010, 47],
  [60880, 63]
]
export const levelOf = (xp: number): number => {
  const i = LEVELS.findIndex(([x]) => x > xp)
  if (i < 0) return 63
  const [x0, l0] = LEVELS[i - 1]!
  const [x1, l1] = LEVELS[i]!
  return l0 + ((l1 - l0) * (xp - x0)) / (x1 - x0)
}

// ── odds, once per pair of lineages ──────────────────────────────────────────

interface Odds {
  readonly targetGen: number
  /** Shares of the target generation, and of the rest; each sums to 1 (or is empty). */
  readonly hit: ReadonlyArray<readonly [string, number]>
  readonly miss: ReadonlyArray<readonly [string, number]>
}
const lineage = new WeakMap<Mount, string>()
export const lineageOf = (m: Mount): string => {
  let k = lineage.get(m)
  if (k === undefined) {
    k = [m.color, ...[...m.parents].sort()].join('|')
    lineage.set(m, k)
  }
  return k
}
const known = new Map<string, Odds>()
export const oddsOf = (a: Mount, b: Mount): Odds => {
  const [x, y] = [lineageOf(a), lineageOf(b)]
  const key = x < y ? `${x}#${y}` : `${y}#${x}`
  let o = known.get(key)
  if (!o) {
    // From the key alone, never from who came first: a seed has to give the same game every time.
    const [one, two] = key.split('#').map((k) => {
      const [race, ...grandparents] = k.split('|')
      return { race: race!, grandparents }
    })
    const r = crossOdds(S, one!, two!, 0, false)
    const share = (target: boolean) => {
      const xs = r.outcomes.filter((x) => x.isTarget === target)
      const sum = xs.reduce((n, x) => n + x.prob, 0)
      return xs.map((x) => [x.race, x.prob / sum] as const)
    }
    o = { targetGen: r.targetGen, hit: share(true), miss: share(false) }
    known.set(key, o)
  }
  return o
}
/** Odds of the target generation, Optimakina aside. */
export const pBase = (levels: number) => 0.3 + 0.0015 * levels

// ── the world ────────────────────────────────────────────────────────────────

export interface Cross {
  readonly m: Mount
  readonly f: Mount
  readonly sex?: 'M' | 'F'
  readonly optimakina?: boolean
}
export interface World {
  readonly now: number
  readonly mounts: ReadonlyArray<Mount>
  readonly obtained: ReadonlySet<string>
  /** Optimakinas left, by the generation they carry. */
  readonly optimakinas: ReadonlyMap<number, number>
  readonly level: number
}
export interface Strategy {
  /** Fertile mounts of the étable to put in now, best first; `room` places are free. */
  raise(w: World, room: number): ReadonlyArray<Mount>
  /** Féconde pairs to cross now; asked again until it gives none. */
  breed(w: World): ReadonlyArray<Cross>
  /** Stérile pairs to clone now; asked again until it gives none. */
  clone(w: World): ReadonlyArray<readonly [Mount, Mount]>
}
export interface Setup {
  /** Points a tick. The bars at step 1, 2, 3, 4 give 10, 20, 30, 40. */
  readonly rate: number
  readonly xpRate: number
  /** Optimakinas in the bag, by generation; 'any' = as many as asked for. */
  readonly optimakinas: ReadonlyMap<number, number> | 'any'
  /** Gen 1 of each colour that come in every day, and for how many days. */
  readonly captures?: { readonly perDay: number; readonly days: number }
  /** Gen 1 caught only when needed: a colour still needed and down to fewer than `below` mounts
   *  gets `add` more, at most once a day. */
  readonly topUp?: { readonly below: number; readonly add: number }
  /** The level of every parent, in place of the XP bar's. */
  readonly level?: number
  readonly horizonMs: number
}
export interface Start {
  readonly mounts: ReadonlyArray<Mount>
  readonly achievements: ReadonlyArray<string>
  readonly pens: ReadonlyArray<number>
}
export interface Result {
  readonly end: 'all' | 'dry' | 'horizon'
  readonly days: number
  /** Colours that came, in order: day and generation. */
  readonly got: ReadonlyArray<{ readonly color: string; readonly day: number }>
  readonly missing: ReadonlyArray<string>
  /** The herd at the end: mounts by colour, and by a parent's colour. */
  readonly herd: Readonly<Record<string, number>>
  readonly carried: Readonly<Record<string, number>>
  readonly captured: number
  readonly crosses: number
  readonly clones: number
  readonly raised: number
  readonly optimakinas: number
  readonly animakinas: number
  /** Points the bars burnt, in millions. */
  readonly fuel: number
}

const tally = (xs: ReadonlyArray<string>) => {
  const n: Record<string, number> = {}
  for (const x of xs) n[x] = (n[x] ?? 0) + 1
  return n
}
const serenityOf = (r: Rng) => Math.round(r() * 10_000) - 5000

/** How long a group takes, and what it burns. */
export const raiseTime = (ms: ReadonlyArray<Mount>, rate: number) => {
  const most = (f: (m: Mount) => number) => Math.max(0, ...ms.map(f))
  const build = ms.filter((m) => m.endurance < FULL || m.maturite < FULL)
  const calm = build.length
    ? Math.max(0, ...build.map((m) => m.serenity + 1)) +
      Math.max(0, ...build.map((m) => -100 - m.serenity))
    : 0
  const grow = most((m) => Math.max(FULL - m.endurance, FULL - m.maturite))
  const love = most((m) => FULL - m.amour)
  const ticks = (calm + 100) / rate + grow / rate + love / rate
  return {
    ms: ticks * TICK_MS + OVERHEAD_MS,
    /** XP shares the enclos with a serenity bar or with amour, never with endurance + maturité. */
    xpTicks: (calm + 100) / rate + love / rate,
    fuel: calm + 100 + 2 * grow + love
  }
}

export const play = (
  start: Start,
  setup: Setup,
  make: (r: Rng) => Strategy,
  seed: number
): Result => {
  const luck = rng(seed)
  const strategy = make(rng(seed ^ 0x77))
  let mounts = start.mounts.map((m) => ({ ...m }))
  let nextId = 1 + Math.max(...mounts.map((m) => m.id))
  const obtained = new Set([
    ...start.achievements,
    ...mounts.filter((m) => !m.received).map((m) => m.color)
  ])
  const missing = new Set(COLOURS.map((c) => c.name).filter((c) => !obtained.has(c)))
  const got: Array<{ color: string; day: number }> = []
  const optimakinas = new Map(setup.optimakinas === 'any' ? [] : setup.optimakinas)
  const any = setup.optimakinas === 'any'
  if (any) optimakinas.set(10, Number.POSITIVE_INFINITY)
  let now = 0
  let crosses = 0
  let clones = 0
  let raised = 0
  let optis = 0
  let anis = 0
  let fuel = 0
  const levelNow = (m: Mount) => setup.level ?? levelOf(m.xp)
  const typical = setup.level ?? levelOf((1000 + 150) * setup.xpRate * (20 / setup.rate))
  const world = (): World => ({ now, mounts, obtained, optimakinas, level: typical })

  interface Pen {
    readonly id: number
    ends: number | null
    freeSince: number
  }
  const pens: Pen[] = start.pens.map((id) => ({ id, ends: null, freeSince: 0 }))
  const begin = (pen: Pen, ms: ReadonlyArray<Mount>) => {
    const t = raiseTime(ms, setup.rate)
    for (const m of ms) {
      m.pen = pen.id
      m.xp += t.xpTicks * setup.xpRate
    }
    pen.ends = now + t.ms
    fuel += t.fuel + t.xpTicks * setup.xpRate
  }
  for (const p of pens) {
    const inside = mounts.filter((m) => m.pen === p.id)
    if (inside.length) begin(p, inside)
  }

  const cross = (c: Cross): boolean => {
    const { m, f } = c
    if (m.state !== 'feconde' || f.state !== 'feconde' || m.sex !== 'M' || f.sex !== 'F')
      throw new Error('a cross the game refuses')
    const o = oddsOf(m, f)
    let bonus = 0
    if (c.optimakina) {
      // The lowest stack that serves this generation.
      const g = [...optimakinas.keys()]
        .sort((a, b) => a - b)
        .find((g) => g >= o.targetGen && optimakinas.get(g)! > 0)
      if (g !== undefined) {
        optimakinas.set(g, optimakinas.get(g)! - 1)
        optis++
        bonus = 0.2
      }
    }
    const p = o.miss.length ? Math.min(1, pBase(levelNow(m) + levelNow(f)) + bonus) : 1
    const pool = luck() < p ? o.hit : o.miss
    let x = luck()
    const color = (pool.find(([, share]) => {
      x -= share
      return x <= 0
    }) ?? pool.at(-1)!)[0]
    const coin = luck() < 0.5 ? 'M' : 'F'
    if (!bonus) anis++
    m.state = f.state = 'sterile'
    m.serenity = f.serenity = 50
    mounts.push({
      id: nextId++,
      color,
      parents: [m.color, f.color],
      sex: bonus ? coin : (c.sex ?? coin),
      state: 'fertile',
      pen: null,
      serenity: serenityOf(luck),
      endurance: 0,
      maturite: 0,
      amour: 0,
      xp: 0
    })
    obtained.add(color)
    crosses++
    now += LAB_MS
    if (missing.delete(color)) got.push({ color, day: now / DAY })
    return !missing.size
  }
  const clone = (a: Mount, b: Mount) => {
    if (a === b || a.state !== 'sterile' || b.state !== 'sterile' || gen(a.color) !== gen(b.color))
      throw new Error('a cloning the game refuses')
    const [kept, gone] = luck() < 0.5 ? [a, b] : [b, a]
    mounts = mounts.filter((m) => m !== gone)
    Object.assign(kept, { state: 'fertile', endurance: 0, maturite: 0, amour: 0, xp: 0 })
    clones++
    now += LAB_MS
  }
  /** True once every colour is there. */
  const lab = (): boolean => {
    for (;;) {
      const cs = strategy.breed(world())
      for (const c of cs) if (cross(c)) return true
      const ks = strategy.clone(world())
      for (const [a, b] of ks) clone(a, b)
      if (!cs.length && !ks.length) return false
    }
  }
  const fill = () => {
    const free = pens.filter((p) => p.ends === null)
    if (!free.length) return
    const picks = [...strategy.raise(world(), free.length * SLOTS)].slice(0, free.length * SLOTS)
    const idle = pens.length === free.length
    const waited = now - Math.min(...free.map((p) => p.freeSince)) >= GROUP_WAIT_MS
    let n = Math.floor(picks.length / SLOTS)
    const rest = picks.length % SLOTS
    if (rest && (idle || (waited && rest >= GROUP_MIN))) n++
    n = Math.min(n, free.length)
    if (!n) return
    // Mounts of a like serenity together, as waveFill does.
    const taken = picks.slice(0, n * SLOTS).sort((a, b) => a.serenity - b.serenity)
    for (let i = 0; i < n; i++) {
      const size = Math.floor((taken.length + i) / n)
      const from = Array.from({ length: i }, (_, k) => Math.floor((taken.length + k) / n)).reduce(
        (a, b) => a + b,
        0
      )
      begin(free[i]!, taken.slice(from, from + size))
    }
  }

  const bases = COLOURS.filter((c) => !c.parents).map((c) => c.name)
  let caught = 0
  let captured = 0
  const wild = (color: string, side: number) => {
    captured++
    mounts.push({
      id: nextId++,
      color,
      parents: [],
      sex: side ? 'M' : 'F',
      state: 'fertile',
      pen: null,
      serenity: serenityOf(luck),
      endurance: 0,
      maturite: 0,
      amour: 0,
      xp: 0
    })
  }
  const capture = () => {
    const c = setup.captures
    if (!c) return
    while (caught < c.days && now >= caught * DAY) {
      for (const color of bases) for (let i = 0; i < c.perDay; i++) wild(color, (i + caught) % 2)
      caught++
    }
  }
  let toppedUp = Number.NEGATIVE_INFINITY
  const topUp = () => {
    const t = setup.topUp
    if (!t || now - toppedUp < DAY) return
    const needed = ancestorsOf(missing)
    let any = false
    for (const color of bases) {
      if (!needed.has(color) || mounts.filter((m) => m.color === color).length >= t.below) continue
      any = true
      for (let i = 0; i < t.add; i++) wild(color, i % 2)
    }
    if (any) toppedUp = now
  }
  /** Some missing colour can still be bred from the colours the herd has or carries. */
  const alive = () => {
    if (setup.captures || setup.topUp) return true
    const has = new Set(mounts.flatMap((m) => [m.color, ...m.parents]))
    for (const c of UP) if (c.parents?.every((p) => has.has(p))) has.add(c.name)
    return [...missing].some((c) => has.has(c))
  }

  let end: Result['end'] = 'horizon'
  while (now < setup.horizonMs) {
    capture()
    topUp()
    if (lab()) {
      end = 'all'
      break
    }
    if (!alive()) {
      end = 'dry'
      break
    }
    fill()
    const ends = pens.flatMap((p) => (p.ends === null ? [] : [p.ends]))
    const waits = pens.some((p) => p.ends === null && now - p.freeSince < GROUP_WAIT_MS)
      ? [
          Math.min(
            ...pens
              .flatMap((p) => (p.ends === null ? [p.freeSince + GROUP_WAIT_MS] : []))
              .filter((t) => t > now)
          )
        ]
      : []
    const comes = setup.captures && caught < setup.captures.days ? [caught * DAY] : []
    if (!ends.length && !comes.length) {
      end = 'dry'
      break
    }
    now = Math.max(now, Math.min(...ends, ...waits, ...comes))
    for (const p of pens)
      if (p.ends !== null && p.ends <= now) {
        for (const m of mounts)
          if (m.pen === p.id) {
            m.pen = null
            m.state = 'feconde'
            m.serenity = 50
            m.endurance = m.maturite = m.amour = FULL
            raised++
          }
        p.ends = null
        p.freeSince = now
      }
  }
  return {
    end,
    days: now / DAY,
    got,
    missing: [...missing],
    herd: tally(mounts.map((m) => m.color)),
    carried: tally(mounts.flatMap((m) => [...new Set(m.parents)])),
    captured,
    crosses,
    clones,
    raised,
    optimakinas: optis,
    animakinas: anis,
    fuel: fuel / 1e6
  }
}
