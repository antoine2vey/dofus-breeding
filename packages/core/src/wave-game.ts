// A small model of the game and of the engine around the raising pipeline, to run whole days of it:
// used by the wave tests, by scripts/wave-sim.ts, which compares two versions of the engine, and by
// forecast.ts, which plays the herd's coming weeks.
//
// The game: a tick every 10 s, every checked bar moves its stat by the bar's rate inside the
// client's serenity windows, 10 mounts an enclos, one command at a time. The engine sees stats
// through a survey every 30 s, and its store shows a queued move or bar as done at once, as the real
// one does. What it leaves out is listed in scripts/wave-sim.ts.

import type { FuelKey } from './live.js'
import type { WaveEnclos, WaveMount, WavePhase, WaveStats } from './pipeline.js'

const TICK = 10_000
const MIN = 60_000
const MAX = 20_000
export const DAY = 24 * 3600_000

export type Rng = () => number
export const rng = (seed: number): Rng => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The serenity of the 94 mounts left to raise on 2026-12-22: −4764 to +4977, 35 of them inside
 *  [−1500, −1]. */
export const herdSerenity = (r: Rng): number => {
  if (r() < 35 / 94) return -1500 + Math.floor(r() * 1500)
  const x = r() * (3264 + 4978)
  return Math.floor(x < 3264 ? -4764 + x : x - 3264)
}

export interface Ride {
  id: number
  sex: 'M' | 'F'
  state: 'fertile' | 'feconde' | 'sterile'
  at: number | null
  s: { -readonly [K in keyof WaveStats]: number }
  seen: { stats: WaveStats; at: number }
  /** What the store shows: queued moves are already done in it. */
  stored: number | null
  since: number
  /** Only when the herd's colours are played (scripts/herd-sim.ts). */
  color?: string
  parents?: ReadonlyArray<string>
  received?: boolean
}

export type Command =
  | { kind: 'move'; id: number; to: number | null; from: number | null }
  | { kind: 'focus'; enclosId: number; bars: ReadonlyArray<FuelKey> }
  | { kind: 'breed' | 'clone'; a: number; b: number }

/** What an engine sees, and the one thing it can do. */
export interface View {
  readonly now: number
  readonly rides: ReadonlyArray<Ride>
  readonly mounts: ReadonlyArray<WaveMount>
  readonly enclos: ReadonlyArray<WaveEnclos>
  readonly open: ReadonlyArray<Command>
  readonly queue: (c: Command) => void
}
export interface Engine {
  step(v: View): void
  /** Phase of each group or of the wave, for the measures. */
  phase(): WavePhase | null
  members(): ReadonlySet<number>
}

export interface SimConfig {
  readonly seed: number
  readonly ms: number
  readonly pens?: number
  /** The ids of the enclos, in place of 1 to `pens`. */
  readonly penIds?: ReadonlyArray<number>
  readonly herd?: number
  /** The herd to start from, in place of `herd` newborns. */
  readonly start?: ReadonlyArray<Ride>
  /** What the child of these two is, in place of the scarcer sex and no colour. */
  readonly child?: (a: Ride, b: Ride, now: number) => Partial<Ride>
  /** As the game (33 clonings of 2026-12-22): one of the two is kept, its serenity and sex with it. */
  readonly cloneKeeps?: boolean
  readonly serenity?: (r: Rng) => number
  /** So many times every 110 min, an enclos at rate 20 for 30 to 90 min. */
  readonly slow?: number
  /** How long a cross or a cloning takes. */
  readonly crossMs?: number
  /** Rate of an enclos at a time, in place of `slow`. */
  readonly rate?: (enclosId: number, t: number) => number
  readonly failures?: number
  /** Change the herd and the bars before the start. */
  readonly prepare?: (rides: Ride[], bars: Map<number, ReadonlyArray<FuelKey>>) => void
  /** Stop once this is true. */
  readonly until?: (g: { rides: ReadonlyArray<Ride>; now: number }) => boolean
  readonly onCommand?: (c: Command, rides: ReadonlyArray<Ride>, now: number) => void
}

export interface SimResult {
  readonly rides: ReadonlyArray<Ride>
  readonly endedAt: number
  /** When each mount became féconde, and in which enclos. */
  readonly raised: ReadonlyArray<{ id: number; at: number; enclosId: number }>
  readonly crosses: number
  readonly clonings: number
  readonly moves: ReadonlyArray<number>
  readonly fuel: ReadonlyArray<{ at: number; n: number }>
  /** Mount-ticks spent in an enclos, per tick time. */
  readonly inside: ReadonlyArray<{ at: number; n: number }>
  /** When an enclos went from empty of members to holding some. */
  readonly filled: ReadonlyArray<{ enclosId: number; at: number }>
}

const grows = (bar: FuelKey, v: number) =>
  bar === 'endurance'
    ? v <= -1
    : bar === 'maturite'
      ? v > -2000 && v < 2000
      : bar === 'amour'
        ? v > 0
        : true

/** A game under way: `step` plays the next read and what follows it, false once it is over. */
export interface Simulation {
  step(): boolean
  /** The game's clock. */
  now(): number
  result(): SimResult
}

export function simulate(engine: Engine, cfg: SimConfig): SimResult {
  const sim = simulation(engine, cfg)
  while (sim.step());
  return sim.result()
}

/** `simulate`, a step at a time: whole weeks of a large herd take minutes. */
export function simulation(engine: Engine, cfg: SimConfig): Simulation {
  // Independent streams: the same slow enclos and the same herd whatever the engine does.
  const herdR = rng(cfg.seed)
  const slowR = rng(cfg.seed ^ 0x51ed)
  const actR = rng(cfg.seed ^ 0xac71)
  const pens = cfg.penIds ? [...cfg.penIds] : Array.from({ length: cfg.pens ?? 5 }, (_, i) => i + 1)
  const serenity = cfg.serenity ?? herdSerenity
  let nextId = 1
  let now = 0
  let rides: Ride[] = []
  /** The sex the herd is short of: what an Animakina, or the choice of the pair to clone, aims at. */
  const scarce = (): Ride['sex'] => {
    const live = rides.filter((r) => r.state !== 'sterile')
    return live.filter((r) => r.sex === 'M').length * 2 < live.length ? 'M' : 'F'
  }
  const born = (): Ride => {
    const s = { endurance: 0, maturite: 0, amour: 0, serenity: serenity(herdR) }
    const id = nextId++
    return {
      id,
      sex: scarce(),
      state: 'fertile',
      at: null,
      s,
      seen: { stats: { ...s }, at: now },
      stored: null,
      since: now
    }
  }
  if (cfg.start) {
    rides = cfg.start.map((r) => ({
      ...r,
      s: { ...r.s },
      seen: { stats: { ...r.seen.stats }, at: r.seen.at }
    }))
    nextId = Math.max(0, ...rides.map((r) => r.id)) + 1
  } else while (rides.length < (cfg.herd ?? 94)) rides.push(born())
  const slowAt: Array<{ enclosId: number; from: number; to: number }> = []
  if (cfg.slow)
    for (let t = 0; t < cfg.ms; t += (110 * MIN) / cfg.slow) {
      const from = t + slowR() * 60 * MIN
      slowAt.push({
        enclosId: pens[Math.floor(slowR() * pens.length)]!,
        from,
        to: from + (30 + slowR() * 60) * MIN
      })
    }
  const rate =
    cfg.rate ??
    ((e: number, t: number) =>
      slowAt.some((x) => x.enclosId === e && t >= x.from && t < x.to) ? 20 : 30)
  const bars = new Map<number, ReadonlyArray<FuelKey>>(pens.map((p) => [p, []]))
  cfg.prepare?.(rides, bars)
  const storedBars = new Map(bars)
  const raised: Array<{ id: number; at: number; enclosId: number }> = []
  const moves: number[] = []
  const fuel: Array<{ at: number; n: number }> = []
  const inside: Array<{ at: number; n: number }> = []
  const filled: Array<{ enclosId: number; at: number }> = []
  const raisingIn = new Map(pens.map((p) => [p, false]))
  let crosses = 0
  let clonings = 0
  let ticked = 0

  const tick = (t: number) => {
    let burnt = 0
    for (const p of pens) {
      const here = rides.filter((r) => r.at === p)
      const was = raisingIn.get(p)!
      const is = here.some((r) => r.state === 'fertile' && engine.members().has(r.id))
      if (is && !was) filled.push({ enclosId: p, at: t })
      raisingIn.set(p, is)
      const by = rate(p, t)
      for (const bar of bars.get(p)!) {
        const stat = bar === 'endurance' || bar === 'maturite' || bar === 'amour' ? bar : null
        // As the game: a bar everybody in the enclos has filled no longer drains.
        if (!here.some((r) => !stat || r.s[stat] < MAX)) continue
        burnt += by
        for (const r of here) {
          if (bar === 'serenityMinus') r.s.serenity = Math.max(-5000, r.s.serenity - by)
          else if (bar === 'serenityPlus') r.s.serenity = Math.min(5000, r.s.serenity + by)
          else if (stat && grows(bar, r.s.serenity)) r.s[stat] = Math.min(MAX, r.s[stat] + by)
        }
      }
      for (const r of here)
        if (r.state === 'fertile' && r.s.endurance + r.s.maturite + r.s.amour === 3 * MAX) {
          r.state = 'feconde'
          raised.push({ id: r.id, at: t, enclosId: p })
        }
    }
    if (burnt) fuel.push({ at: t, n: burnt })
    inside.push({
      at: t,
      n: rides.filter((r) => r.at !== null && engine.members().has(r.id)).length
    })
  }
  const pass = (ms: number) => {
    now += ms
    while (ticked + TICK <= now) {
      ticked += TICK
      tick(ticked)
    }
  }

  const open: Command[] = []
  const queue = (c: Command) => {
    const same = JSON.stringify(c)
    if (open.some((x) => JSON.stringify(x) === same)) return
    open.push(c)
    if (c.kind === 'move') rides.find((r) => r.id === c.id)!.stored = c.to
    if (c.kind === 'focus') storedBars.set(c.enclosId, c.bars)
  }
  /** One command in the game; a failed one leaves everything as it was. */
  const run = (c: Command) => {
    const ride = (id: number) => rides.find((r) => r.id === id)
    pass(
      c.kind === 'move' ? 500 + actR() * 2500 : c.kind === 'focus' ? 1000 : (cfg.crossMs ?? 8000)
    )
    if (c.kind === 'move') moves.push(now)
    if (actR() < (cfg.failures ?? 0)) return
    cfg.onCommand?.(c, rides, now)
    if (c.kind === 'move') {
      const r = ride(c.id)
      if (r && (c.to === null || rides.filter((x) => x.at === c.to).length < 10)) r.at = c.to
    } else if (c.kind === 'focus') bars.set(c.enclosId, c.bars)
    else {
      const [a, b] = [ride(c.a)!, ride(c.b)!]
      if (a.at !== null || b.at !== null) return
      if (c.kind === 'breed') {
        if (a.state !== 'feconde' || b.state !== 'feconde' || a.sex === b.sex) return
        for (const r of [a, b]) r.state = 'sterile'
        rides.push({ ...born(), ...cfg.child?.(a, b, now) })
        crosses++
      } else {
        if (a.state !== 'sterile' || b.state !== 'sterile') return
        const [kept, gone] = cfg.cloneKeeps && herdR() < 0.5 ? [b, a] : [a, b]
        rides = rides.filter((r) => r !== gone)
        if (!cfg.cloneKeeps) kept.sex = scarce()
        kept.state = 'fertile'
        kept.s = {
          endurance: 0,
          maturite: 0,
          amour: 0,
          serenity: cfg.cloneKeeps ? kept.s.serenity : serenity(herdR)
        }
        kept.since = now
        clonings++
      }
    }
  }

  let lastSurvey = Number.NEGATIVE_INFINITY
  let acted = true
  const step = (): boolean => {
    if (now >= cfg.ms || cfg.until?.({ rides, now })) return false
    pass(300)
    if (now - lastSurvey >= 30_000) {
      pass(4000)
      lastSurvey = now
      for (const r of rides) r.seen = { stats: { ...r.s }, at: now }
    } else if (!acted) {
      pass(5000) // this read shows nothing the last one did not
      return true
    } else for (const r of rides) if (r.at === null) r.seen = { stats: { ...r.s }, at: now }
    // The store follows the game, but for what is still queued.
    const moving = new Set(open.flatMap((c) => (c.kind === 'move' ? [c.id] : [])))
    for (const r of rides) if (!moving.has(r.id)) r.stored = r.at
    const changing = new Set(open.flatMap((c) => (c.kind === 'focus' ? [c.enclosId] : [])))
    for (const p of pens) if (!changing.has(p)) storedBars.set(p, bars.get(p)!)
    engine.step({
      now,
      rides,
      mounts: rides.map((r) => ({
        id: r.id,
        name: `m${r.id}`,
        linked: true,
        enclosId: r.stored,
        stats: r.seen.stats,
        syncedAt: r.seen.at,
        ...(r.state === 'sterile' ? { sterile: true } : {})
      })),
      enclos: pens.map((id) => ({ id, bound: true, focus: storedBars.get(id)! })),
      open: [...open],
      queue
    })
    const until = now + 20_000
    let ran = false
    while (open.length && now < until) {
      // A cross or a cloning goes first, and the next one waits for the read that shows it.
      const i = Math.max(
        0,
        open.findIndex((c) => c.kind === 'breed' || c.kind === 'clone')
      )
      const [c] = open.splice(i, 1)
      run(c!)
      ran = true
      if (c!.kind === 'breed' || c!.kind === 'clone') break
    }
    acted = ran
    pass(ran ? 1000 : 5000)
    return true
  }
  return {
    step,
    now: () => now,
    result: () => ({ rides, endedAt: now, raised, crosses, clonings, moves, fuel, inside, filled })
  }
}
