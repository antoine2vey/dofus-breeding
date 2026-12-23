// Plays the coming days of a real herd: its colours, the real planner, the real cross odds, and the
// raising of the working tree over the game of packages/core/src/wave-game.ts. Compares the rules that choose
// which of the planner's mounts go into an enclos that has just finished.
//
//   npx tsx scripts/herd-sim.ts --db <copy of live.db> [--days 14] [--seeds 8] [--from 1]
//     [--rules now,rare] [--rate 20] [--slow 0] [--makina]
//
// One line of JSON per run. Read-only on the database: give it a copy all the same.
//
// Newborns get a serenity anywhere in [-5000, 5000] and a clone keeps the one it had, as seen on
// 2026-12-22. An Animakina goes on every cross. Left out: twins, riders in love, refuelling,
// Optimakinas (--makina: one on every cross), parents of another level than the planner's, and
// anything done by hand.

import { createRequire } from 'node:module'
import { drawChild, HerdPlanner, type HerdPlannerOpts } from '../packages/core/src/forecast.js'
import {
  CALM_HIGH,
  CALM_LOW,
  MATURITE_HIGH,
  phaseLeft,
  raisingIds,
  WARM_AT,
  WAVE_STAT_MAX,
  type Wave,
  type WaveMount,
  type WavePhase,
  type WaveStats
} from '../packages/core/src/pipeline.js'
import { genOf, type Species } from '../packages/core/src/species.js'
import { WaveEngine } from '../packages/core/src/wave-engine.js'
import { DAY, type Ride, rng, simulate, type View } from '../packages/core/src/wave-game.js'

const SPECIES: Species = 'muldo'
const LEVEL = 39

const arg = (name: string, or: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? or : process.argv[i + 1]!
}
const days = Number(arg('days', '14'))
const from = Number(arg('from', '1'))
const seeds = Number(arg('seeds', '8'))
const rate = Number(arg('rate', '20'))
const slow = Number(arg('slow', '0'))
const makina = process.argv.includes('--makina')

interface Row {
  id: number
  color: string
  sex: 'M' | 'F'
  status: Ride['state']
  enclos_id: number | null
  stat_endurance: number
  stat_maturite: number
  stat_amour: number
  stat_serenity: number
  grand_a: string | null
  grand_b: string | null
}
const load = () => {
  const Sqlite = createRequire(import.meta.url)('better-sqlite3')
  const db = new Sqlite(arg('db', ''), { readonly: true, fileMustExist: true })
  const wave: Wave = JSON.parse(
    db.prepare('SELECT wave FROM pipeline_wave WHERE species = ?').get(SPECIES).wave
  )
  const rows: Row[] = db
    .prepare('SELECT * FROM mount WHERE species = ? AND gone = 0 AND keeper = 0')
    .all(SPECIES)
  const done: string[] = db
    .prepare('SELECT color FROM achievement WHERE species = ?')
    .all(SPECIES)
    .map((a: { color: string }) => a.color)
  const bars: Array<{ id: number; focus: string }> = db
    .prepare('SELECT id, focus FROM enclos')
    .all()
  db.close()
  return { wave, rows, done, bars }
}
const { wave: startWave, rows, done, bars: startBars } = load()

const startedAt = Math.max(startWave.phaseAt, ...(startWave.groups ?? []).map((g) => g.phaseAt))
/** The stored times, on the simulation's clock. */
const waveAtZero: Wave = {
  ...startWave,
  startedAt: 0,
  phaseAt: 0,
  groups: (startWave.groups ?? []).map((g) => ({ ...g, phaseAt: g.phaseAt - startedAt }))
}
const raisedAtStart = raisingIds(waveAtZero)
const startRides: Ride[] = rows.map((m) => {
  const s = {
    endurance: m.stat_endurance,
    maturite: m.stat_maturite,
    amour: m.stat_amour,
    serenity: m.stat_serenity
  }
  const at = raisedAtStart.has(m.id) ? m.enclos_id : null
  return {
    id: m.id,
    sex: m.sex,
    state: m.status,
    at,
    s,
    seen: { stats: { ...s }, at: 0 },
    stored: at,
    since: 0,
    color: m.color,
    parents: [m.grand_a, m.grand_b].filter((c): c is string => !!c)
  }
})

const genOfRide = (r: Ride) => genOf(SPECIES, r.color!)

/** How an enclos that has just finished is filled. */
type Rule = Pick<HerdPlannerOpts, 'ahead' | 'together' | 'choose'>

const needsBuild = (s: WaveStats) => s.endurance < WAVE_STAT_MAX || s.maturite < WAVE_STAT_MAX
const needsLove = (s: WaveStats) => s.amour < WAVE_STAT_MAX
/** The serenity a mount can gain what it lacks of endurance and maturité in. */
const buildWindow = (s: WaveStats) => ({
  lo: s.maturite < WAVE_STAT_MAX ? CALM_LOW : -5000,
  hi: s.endurance < WAVE_STAT_MAX ? CALM_HIGH : MATURITE_HIGH
})

/** What raising these mounts together takes, in stat points: each phase lasts as long as its
 *  furthest mount, and both serenity bars run when some are above the band and some below. */
const groupWork = (ms: ReadonlyArray<WaveMount>): number => {
  const most = (f: (m: WaveMount) => number) => Math.max(0, ...ms.map(f))
  const build = ms.filter((m) => needsBuild(m.stats))
  const down = Math.max(0, ...build.map((m) => m.stats.serenity - buildWindow(m.stats).hi))
  const up = Math.max(0, ...build.map((m) => buildWindow(m.stats).lo - m.stats.serenity))
  const warm = most((m) => (needsLove(m.stats) ? WARM_AT - m.stats.serenity : 0) + down)
  return (
    down +
    up +
    Math.min(warm, WARM_AT - CALM_LOW) +
    most((m) => (needsBuild(m.stats) ? phaseLeft('build', m.stats) : 0)) +
    most((m) => phaseLeft('love', m.stats))
  )
}

/** `first` go in, in that order; the free places take those that add the least time to the group. */
const fillAround = (first: WaveMount[], rest: WaveMount[], room: number): WaveMount[] => {
  const group = first.slice(0, room)
  const pool = [...rest]
  while (group.length < room && pool.length) {
    const work = pool.map((m) => groupWork([...group, m]))
    group.push(...pool.splice(work.indexOf(Math.min(...work)), 1))
  }
  return group
}
const split = (ms: ReadonlyArray<WaveMount>, first: (m: WaveMount) => boolean) =>
  [ms.filter(first), ms.filter((m) => !first(m))] as const

const RULES: Readonly<Record<string, Rule>> = {
  /** What the app does. */
  now: { ahead: 1 },
  /** The planner's order as it is: serenity counts for nothing. */
  order: { ahead: 0 },
  /** The planner's order again, for the five enclos at once. */
  together: { ahead: 0, together: true },
  /** Generation 2 and up of the usual shortlist first, generation 1 of a like serenity around them. */
  rare: {
    ahead: 1,
    choose: ({ room, wanted, gen }) => fillAround(...split(wanted, (m) => gen(m.id) >= 2), room)
  },
  /** The same, from everything the planner would raise in five more enclos. */
  rareWide: {
    ahead: 5,
    choose: ({ room, wanted, gen }) => fillAround(...split(wanted, (m) => gen(m.id) >= 2), room)
  },
  /** Generation 3 and up first. */
  rare3: {
    ahead: 1,
    choose: ({ room, wanted, gen }) => fillAround(...split(wanted, (m) => gen(m.id) >= 3), room)
  },
  /** As now, but nobody is passed over twice. */
  once: {
    ahead: 1,
    choose: ({ room, wanted, passed }) =>
      fillAround(...split(wanted, (m) => m === wanted[0] || passed.has(m.id)), room)
  }
}

class HerdEngine extends WaveEngine {
  readonly waited: Array<{ gen: number; ms: number }> = []
  /** How long each enclos spent in each phase, group after group. */
  readonly spent: Array<{ phase: WavePhase; ms: number }> = []
  constructor(readonly herd: HerdPlanner) {
    super({ planner: herd, wave: structuredClone(waveAtZero) })
  }
  override step(v: View) {
    const before = this.members()
    const groups = this.wave?.groups ?? []
    super.step(v)
    if (!this.wave) return
    for (const g of this.wave.groups ?? []) {
      const was = groups.find((x) => x.enclosId === g.enclosId)
      if (was && was.phase !== 'done' && was.phase !== g.phase && was.phaseAt > 0)
        this.spent.push({ phase: was.phase, ms: g.phaseAt - was.phaseAt })
    }
    this.herd.filled(v, before, this.wave)
    const now = this.members()
    for (const r of v.rides)
      if (now.has(r.id) && !before.has(r.id))
        this.waited.push({ gen: genOfRide(r), ms: v.now - r.since })
  }
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

const run = (name: string, seed: number) => {
  const planner = new HerdPlanner({
    species: SPECIES,
    targetGen: 10,
    level: LEVEL,
    optimakina: makina,
    achievements: done,
    ...RULES[name]!
  })
  const engine = new HerdEngine(planner)
  const oddsR = rng(seed ^ 0x0dd5)
  const unlockedAt: Array<{ at: number; gen: number }> = []
  const bornByGen: Record<number, number> = {}
  const own = (color: string, at: number) => {
    if (planner.unlocked.has(color)) return
    planner.unlocked.add(color)
    unlockedAt.push({ at, gen: genOf(SPECIES, color) })
  }
  for (const r of startRides) own(r.color!, 0)
  const result = simulate(engine, {
    seed,
    ms: days * DAY,
    start: startRides,
    prepare: (_rides, bars) => {
      for (const b of startBars) bars.set(b.id, JSON.parse(b.focus))
    },
    cloneKeeps: true,
    serenity: (r) => Math.round(r() * 10_000) - 5000,
    ...(slow ? { slow } : { rate: () => rate }),
    crossMs: 4000,
    failures: 0.02,
    child: (a, b, now) => {
      const color = drawChild(SPECIES, LEVEL, makina, a, b, oddsR)
      bornByGen[genOf(SPECIES, color)] = (bornByGen[genOf(SPECIES, color)] ?? 0) + 1
      own(color, now)
      const sex = planner.intended.get(`${a.id}-${b.id}`)
      return { color, parents: [a.color!, b.color!], ...(sex ? { sex } : {}) }
    }
  })
  const at = (d: number) => done.length + unlockedAt.filter((u) => u.at <= d * DAY).length
  const firstOf = (gen: number) => {
    const u = unlockedAt.find((x) => x.gen >= gen)
    return u ? +(u.at / DAY).toFixed(2) : null
  }
  const marks = [1, 2, 3, 5, 7, 10, 14, 21, 28].filter((d) => d <= days)
  const waits = (test: (g: number) => boolean) =>
    +(mean(engine.waited.filter((w) => test(w.gen)).map((w) => w.ms)) / 3_600_000).toFixed(2)
  const minutes = (p: WavePhase) =>
    +(mean(engine.spent.filter((x) => x.phase === p).map((x) => x.ms)) / 60_000).toFixed(1)
  return {
    rule: name,
    seed,
    minutes: { calm: minutes('calm'), build: minutes('build'), warm: minutes('warm') },
    movesPerMount: +(result.moves.length / result.raised.length).toFixed(2),
    raisedFirst3Days: result.raised.filter((x) => x.at <= 3 * DAY).length,
    colours: Object.fromEntries(marks.map((d) => [d, at(d)])),
    first: Object.fromEntries([3, 4, 5, 6, 7, 8, 9, 10].map((g) => [g, firstOf(g)])),
    raisedPerDay: +(result.raised.length / days).toFixed(1),
    crosses: result.crosses,
    clonings: result.clonings,
    fuelPerMount: Math.round(result.fuel.reduce((n, f) => n + f.n, 0) / result.raised.length),
    waitGen1: waits((g) => g === 1),
    waitGen2up: waits((g) => g >= 2),
    bornByGen
  }
}

for (const name of arg('rules', Object.keys(RULES).join()).split(','))
  for (let seed = from; seed < from + seeds; seed++) {
    const t0 = Date.now()
    const r = run(name, seed)
    console.log(JSON.stringify({ ...r, ms: Date.now() - t0 }))
  }
