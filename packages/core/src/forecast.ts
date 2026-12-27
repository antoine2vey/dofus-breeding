// What the herd as it stands will give, and when: its coming weeks played with the real planner, the
// real cross odds and the raising of pipeline.ts, over the game of wave-game.ts. Each game has its
// own luck; several of them give a date and a range.
//
// Nothing comes into the herd: no capture, no purchase. A game ends when every colour is owned, or
// when the planner has nothing left to raise, cross or clone, which is where the autopilot stops
// too; what it asks to be captured then is part of the answer.
//
// As seen in the game on 2026-12-22: a newborn's serenity is anywhere in [-5000, 5000], a clone
// keeps the one it had. An Animakina goes on every cross, and 2 % of the commands fail. Left out:
// twins, riders in love, Optimakinas, a bar that runs dry, parents of another level than the
// planner's, and anything done by hand.

import { assistantPlan, type CaptureNeed, type ReserveChoice } from './assistant.js'
import { obtainedColours } from './cheptel.js'
import type { FuelKey } from './live.js'
import { crossOdds } from './odds.js'
import { ENCLOS_SLOTS, raisingIds, type Wave, type WaveMount, type WaveStats } from './pipeline.js'
import { colorsOf, genOf, type Species } from './species.js'
import { type Planner, WaveEngine } from './wave-engine.js'
import { type Ride, type Rng, rng, simulation, type View } from './wave-game.js'

/** What the rule that fills an enclos sees when `room` places are free. `wanted`: the planner's
 *  mounts, in its order. */
export interface FillChoice {
  readonly room: number
  readonly wanted: ReadonlyArray<WaveMount>
  readonly gen: (id: number) => number
  readonly passed: ReadonlySet<number>
}

export interface HerdPlannerOpts {
  readonly species: Species
  readonly targetGen: number
  /** The level the planner takes the parents to be at. */
  readonly level: number
  /** One on every cross. */
  readonly optimakina?: boolean
  readonly achievements: ReadonlyArray<string>
  readonly reserve?: ReserveChoice
  /** Enclos more than are free, to have the planner fill on paper. The app: 1. */
  readonly ahead: number
  /** No enclos is filled before all of them have finished, as until 2026-12-22. */
  readonly together?: boolean
  /** The mounts that go in; undefined: waveFill's own choice among all of `wanted`, as the app. */
  readonly choose?: (c: FillChoice) => WaveMount[]
}

/** The real planner over a simulated herd: which mounts to raise, and which pair to cross or clone. */
export class HerdPlanner implements Planner {
  readonly unlocked: Set<string>
  readonly passed = new Set<number>()
  /** The sex the planner asked of each cross, by "a-b". */
  readonly intended = new Map<string, 'M' | 'F'>()
  private readonly cache = new Map<
    string,
    { sig: string; plan: ReturnType<typeof assistantPlan> }
  >()
  private raised = new Map<number, number>()
  constructor(readonly opts: HerdPlannerOpts) {
    this.unlocked = new Set(opts.achievements)
  }

  private plan(
    v: Pick<View, 'rides' | 'enclos'>,
    key: string,
    raisedIn: ReadonlyMap<number, number>,
    ahead: number
  ) {
    const sig =
      `${ahead};${this.unlocked.size};` +
      v.rides.map((r) => `${r.id}${r.state[2]}${raisedIn.get(r.id) ?? ''}`).join()
    const known = this.cache.get(key)
    if (known?.sig === sig) return known.plan
    const busy = new Set(raisedIn.values())
    const plan = assistantPlan(this.opts.species, {
      mounts: v.rides.map((r) => ({
        id: r.id,
        name: '',
        color: r.color!,
        sex: r.sex,
        // A mount still raised is no parent yet, even with full gauges (besideWave).
        status: raisedIn.has(r.id) ? 'fertile' : r.state,
        keeper: false,
        enclosId: raisedIn.get(r.id) ?? null,
        grandparents: r.parents ?? [],
        ...(r.received ? { received: true } : {})
      })),
      enclos: [
        ...v.enclos.map((e) => ({
          id: e.id,
          name: '',
          focus: [],
          count: busy.has(e.id) ? ENCLOS_SLOTS : 0
        })),
        ...Array.from({ length: ahead }, (_, i) => ({ id: -1 - i, name: '', focus: [], count: 0 }))
      ],
      targetGen: this.opts.targetGen,
      level: this.opts.level,
      optimakina: this.opts.optimakina ?? false,
      animakina: true,
      achievements: [...this.unlocked],
      ...(this.opts.reserve ? { reserve: this.opts.reserve } : {})
    })
    this.cache.set(key, { sig, plan })
    return plan
  }

  picks(v: View, wave: Wave | null): WaveMount[] {
    const raising = (wave?.groups ?? []).filter((g) => g.phase !== 'done')
    this.raised = new Map(raising.flatMap((g) => g.mountIds.map((id) => [id, g.enclosId] as const)))
    const free = v.enclos.length - raising.length
    if (!free || (this.opts.together && raising.length)) return []
    const plan = this.plan(v, 'raise', this.raised, this.opts.ahead)
    const byId = new Map(v.mounts.map((m) => [m.id, m]))
    const rides = new Map(v.rides.map((r) => [r.id, r]))
    const wanted = plan.nextStep.raise.flatMap((r) => r.mountIds.map((id) => byId.get(id)!))
    const room = Math.min(free, Math.floor(wanted.length / ENCLOS_SLOTS)) * ENCLOS_SLOTS
    if (!this.opts.choose || wanted.length <= room || !room) return wanted
    return this.opts.choose({
      room,
      wanted,
      gen: (id) => genOf(this.opts.species, rides.get(id)!.color!),
      passed: this.passed
    })
  }

  /** What the last filling left aside. `before`: the wave's members before the step. */
  filled(v: View, before: ReadonlySet<number>, wave: Wave) {
    const now = raisingIds(wave)
    if (![...now].some((id) => !before.has(id))) return
    for (const id of now) this.passed.delete(id)
    const plan = this.cache.get('raise')?.plan
    for (const id of plan?.nextStep.raise.flatMap((r) => r.mountIds) ?? [])
      if (!now.has(id) && v.rides.some((r) => r.id === id)) this.passed.add(id)
  }

  /** What the planner asks to be captured, everything being back in the étable. */
  toCapture(v: Pick<View, 'rides' | 'enclos'>): ReadonlyArray<CaptureNeed> {
    return this.plan(v, 'capture', new Map(), 0).nextStep.capture
  }

  pair(v: View, kind: 'breed' | 'clone'): [Ride, Ride] | null {
    const plan = this.plan(v, 'lab', this.raised, 0)
    const pick = plan.nextStep[kind][0]
    if (!pick) return null
    if ('sex' in pick && pick.sex) this.intended.set(`${pick.aId}-${pick.bId}`, pick.sex)
    const byId = new Map(v.rides.map((r) => [r.id, r]))
    return [byId.get(pick.aId)!, byId.get(pick.bId)!]
  }
}

/** The colour of the child of these two, drawn from the real odds. */
export const drawChild = (
  species: Species,
  level: number,
  optimakina: boolean,
  a: Ride,
  b: Ride,
  r: Rng
): string => {
  const { outcomes } = crossOdds(
    species,
    { race: a.color!, grandparents: a.parents ?? [] },
    { race: b.color!, grandparents: b.parents ?? [] },
    2 * level,
    optimakina
  )
  let x = r()
  const hit = outcomes.find((o) => {
    x -= o.prob
    return x <= 0
  })
  return (hit ?? outcomes.at(-1)!).race
}

export interface ForecastMount {
  readonly id: number
  readonly color: string
  readonly sex: 'M' | 'F'
  readonly status: Ride['state']
  readonly enclosId: number | null
  readonly stats: WaveStats
  /** The colours of its parents; none for a captured mount. */
  readonly grandparents: ReadonlyArray<string>
  /** Came from another player: its colour still has to be born. */
  readonly received?: boolean
}

export interface ForecastEnclos {
  readonly id: number
  /** The bars on. */
  readonly focus: ReadonlyArray<FuelKey>
  /** Points a tick: the step its bars are kept at. */
  readonly rate: number
}

/** The herd a forecast starts from. */
export interface ForecastHerd {
  readonly species: Species
  readonly targetGen: number
  readonly level: number
  /** Every mount the planner may use: still in the game, and no keeper. */
  readonly mounts: ReadonlyArray<ForecastMount>
  readonly achievements: ReadonlyArray<string>
  readonly reserve?: ReserveChoice
  readonly wave: Wave | null
  /** The enclos the wave may use. */
  readonly enclos: ReadonlyArray<ForecastEnclos>
  /** When all this was read. */
  readonly at: number
}

/** The colours to own, and how many of them the herd or the succès already have. */
export const forecastGoal = (
  herd: Pick<ForecastHerd, 'species' | 'targetGen' | 'mounts' | 'achievements'>
) => {
  const goal = colorsOf(herd.species)
    .filter((c) => c.gen <= herd.targetGen)
    .map((c) => c.name)
  const owned = obtainedColours(herd.mounts, herd.achievements)
  return { goal, missing: goal.filter((c) => !owned.has(c)) }
}

/** The wave's times, counted from `zero`. */
export const waveOnClock = (wave: Wave, zero: number): Wave => ({
  ...wave,
  startedAt: wave.startedAt - zero,
  phaseAt: wave.phaseAt - zero,
  ...(wave.groups ? { groups: wave.groups.map((g) => ({ ...g, phaseAt: g.phaseAt - zero })) } : {}),
  ...(wave.releasedAt !== undefined ? { releasedAt: wave.releasedAt - zero } : {})
})

/** The cycle with nothing to start for this long has nothing left: nothing changes any more without
 *  new mounts. For one read it can say so wrongly, when a wave that ends hands its mounts over. */
const DRY_AFTER_MS = 10 * 60_000

/** One game played from the herd. Times are counted from the herd's `at`. */
export interface ForecastGame {
  readonly seed: number
  /** How it ended: every colour owned, nothing left to raise, cross or clone, or still going at the
   *  horizon. */
  readonly end: 'all' | 'dry' | 'horizon'
  readonly endMs: number
  /** The colours that were missing and came, in the order they did. */
  readonly unlocked: ReadonlyArray<{ readonly color: string; readonly ms: number }>
  /** What the planner asks to be captured once the herd is dry. */
  readonly captures: ReadonlyArray<{ readonly color: string; readonly count: number }>
}

/**
 * A game to play step by step (a step is one read of the game and what follows: well under a
 * second, but weeks of a large herd add up to minutes). `step` is false once the game has ended.
 */
export const forecastGame = (
  herd: ForecastHerd,
  seed: number,
  horizonMs: number
): { step(): boolean; result(): ForecastGame } => {
  const { species, level } = herd
  const planner = new HerdPlanner({
    species,
    targetGen: herd.targetGen,
    level,
    achievements: herd.achievements,
    ...(herd.reserve ? { reserve: herd.reserve } : {}),
    ahead: 1
  })
  const missing = new Set(forecastGoal(herd).missing)
  const unlocked: Array<{ color: string; ms: number }> = []
  for (const c of obtainedColours(herd.mounts, [])) planner.unlocked.add(c)
  const own = (color: string, ms: number) => {
    planner.unlocked.add(color)
    if (missing.delete(color)) unlocked.push({ color, ms })
  }

  const pens = new Set(herd.enclos.map((e) => e.id))
  const wave = herd.wave ? waveOnClock(herd.wave, herd.at) : null
  const raised = raisingIds(wave)
  const start: Ride[] = herd.mounts.map((m) => {
    // In an enclos without being raised there (a rider, say): the wave takes it from the étable.
    const at = m.enclosId !== null && raised.has(m.id) && pens.has(m.enclosId) ? m.enclosId : null
    return {
      id: m.id,
      sex: m.sex,
      state: m.status,
      at,
      s: { ...m.stats },
      seen: { stats: { ...m.stats }, at: 0 },
      stored: at,
      since: 0,
      color: m.color,
      parents: m.grandparents,
      ...(m.received ? { received: true } : {})
    }
  })
  const rateOf = new Map(herd.enclos.map((e) => [e.id, e.rate]))
  const oddsR = rng(seed ^ 0x0dd5)
  const engine = new WaveEngine({ planner, ...(wave ? { wave } : {}) })
  const sim = simulation(engine, {
    seed,
    ms: horizonMs,
    start,
    penIds: herd.enclos.map((e) => e.id),
    prepare: (_rides, bars) => {
      for (const e of herd.enclos) bars.set(e.id, e.focus)
    },
    cloneKeeps: true,
    serenity: (r) => Math.round(r() * 10_000) - 5000,
    rate: (enclosId) => rateOf.get(enclosId)!,
    crossMs: 4000,
    failures: 0.02,
    until: () => missing.size === 0,
    child: (a, b, now) => {
      const color = drawChild(species, level, false, a, b, oddsR)
      own(color, now)
      const sex = planner.intended.get(`${a.id}-${b.id}`)
      return { color, parents: [a.color!, b.color!], ...(sex ? { sex } : {}) }
    }
  })
  let idleSince: number | null = null
  let dry = false
  const result = (): ForecastGame => {
    const all = missing.size === 0
    return {
      seed,
      end: all ? 'all' : dry ? 'dry' : 'horizon',
      endMs: all ? (unlocked.at(-1)?.ms ?? 0) : dry ? idleSince! : sim.now(),
      unlocked,
      captures: dry
        ? planner
            .toCapture({
              rides: sim.result().rides,
              enclos: herd.enclos.map((e) => ({ id: e.id, bound: true, focus: e.focus }))
            })
            .map(({ color, count }) => ({ color, count }))
        : []
    }
  }
  return {
    step: () => {
      if (dry || !sim.step()) return false
      if (!engine.complete || missing.size === 0) idleSince = null
      else {
        idleSince ??= sim.now()
        dry = sim.now() - idleSince >= DRY_AFTER_MS
      }
      return !dry
    },
    result
  }
}

/** The earliest, the middle and the latest of the games. */
export interface Spread {
  readonly low: number
  readonly mid: number
  readonly high: number
}

/** What the games say, for the page. Times are counted from `at`. */
export interface Forecast {
  /** When the herd the games started from was read. */
  readonly at: number
  readonly games: number
  readonly horizonMs: number
  /** Colours to own, and how many were still missing at `at`. */
  readonly total: number
  readonly missing: number
  /** Games that got every colour. */
  readonly all: number
  /** Games still going at the horizon. */
  readonly unfinished: number
  /** When the games ended: with every colour when `all` is `games`, else mostly with a herd that had
   *  nothing left to cross. */
  readonly endMs: Spread
  /** Colours gained by then. */
  readonly gained: Spread
  /** What a dry herd asks to be captured, most first: the middle game for each colour. */
  readonly captures: ReadonlyArray<{ readonly color: string; readonly count: number }>
  /** The missing colours that come first, at the time of the middle game for each; several, for one
   *  may be born before the next games. */
  readonly first: ReadonlyArray<{ readonly color: string; readonly ms: number }>
  /** When every game gets every colour: the ones that come last, latest first, at the time of the
   *  middle game for each. */
  readonly last: ReadonlyArray<{ readonly color: string; readonly ms: number }>
}

/** The middle of the values, the later one of two; null stands for "later than any of them". */
const middle = (xs: ReadonlyArray<number | null>): number | null => {
  const reached = xs.filter((x): x is number => x !== null).sort((a, b) => a - b)
  return reached[Math.floor(xs.length / 2)] ?? null
}
const spread = (xs: ReadonlyArray<number>): Spread => ({
  low: Math.round(Math.min(...xs)),
  mid: Math.round(middle(xs)!),
  high: Math.round(Math.max(...xs))
})

const FIRST_COLOURS = 8
const LAST_COLOURS = 5

/** `games`: one at least. */
export const summariseForecast = (
  herd: Pick<ForecastHerd, 'species' | 'targetGen' | 'mounts' | 'achievements' | 'at'>,
  games: ReadonlyArray<ForecastGame>,
  horizonMs: number
): Forecast => {
  const { goal, missing } = forecastGoal(herd)
  const all = games.filter((g) => g.end === 'all')
  const times = missing.flatMap((color) => {
    const ms = middle(games.map((g) => g.unlocked.find((u) => u.color === color)?.ms ?? null))
    return ms === null ? [] : [{ color, ms: Math.round(ms) }]
  })
  const first = [...times]
    .sort((a, b) => a.ms - b.ms || a.color.localeCompare(b.color))
    .slice(0, FIRST_COLOURS)
  const last =
    all.length < games.length
      ? []
      : [...times]
          .sort(
            (a, b) =>
              b.ms - a.ms ||
              genOf(herd.species, b.color) - genOf(herd.species, a.color) ||
              a.color.localeCompare(b.color)
          )
          .slice(0, LAST_COLOURS)
  const dry = games.filter((g) => g.end === 'dry')
  const captures = [...new Set(dry.flatMap((g) => g.captures.map((c) => c.color)))]
    .map((color) => ({
      color,
      count: middle(dry.map((g) => g.captures.find((c) => c.color === color)?.count ?? 0))!
    }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color))
  return {
    at: herd.at,
    games: games.length,
    horizonMs,
    total: goal.length,
    missing: missing.length,
    all: all.length,
    unfinished: games.filter((g) => g.end === 'horizon').length,
    endMs: spread(games.map((g) => g.endMs)),
    gained: spread(games.map((g) => g.unlocked.length)),
    captures,
    first,
    last
  }
}
