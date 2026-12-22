// Compares the raising pipeline of the working tree with the one of an older commit, on the same
// herds, the same slow enclos and the same game (test/wave-game.ts).
//
//   npx tsx scripts/wave-sim.ts [--seeds 8] [--from 1] [--days 4] [--herd 94] [--only <text>]
//     [--slow 1]   times every 110 min an enclos falls to rate 20, for 30 to 90 min
//     [--cross 8]  seconds a cross or a cloning takes
//     [--rows]     one line of JSON per seed instead of the means
//
// What it leaves out: the real planner (any two féconde are a cross, any two stérile a cloning, every
// fertile mount is wanted), Optimakinas and Animakinas, refuelling and its 20 step around it, a game
// or companion that restarts, and people playing. Newborns and clones get their serenity from the
// herd's spread, which is a guess.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Runs, WaveEngine } from '../test/wave-engine.js'
import { DAY, type Engine, type SimResult, simulate, type View } from '../test/wave-game.js'

const OLD = 'e5452b5'
const arg = (name: string, or: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? or : process.argv[i + 1]!
}
const seeds = Number(arg('seeds', '8'))
const from = Number(arg('from', '1'))
const days = Number(arg('days', '4'))
const herd = Number(arg('herd', '94'))
const only = arg('only', '')
const slow = Number(arg('slow', '1'))
const crossMs = Number(arg('cross', '8')) * 1000

// biome-ignore lint: the older commit's modules have no types here
type Any = any
const oldCore = async (): Promise<Any> => {
  const root = join(import.meta.dirname, '..')
  const dir = mkdtempSync(join(root, 'node_modules', '.wave-sim-'))
  try {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
    for (const f of ['pipeline', 'cycle', 'live'])
      writeFileSync(
        join(dir, 'src', `${f}.ts`),
        f === 'live'
          ? 'export {}'
          : execFileSync('git', ['show', `${OLD}:packages/core/src/${f}.ts`], { cwd: root })
      )
    const load = (f: string) => import(pathToFileURL(join(dir, 'src', f)).href)
    return { ...(await load('pipeline.ts')), ...(await load('cycle.ts')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The older engine: src/Engine.ts, src/Pipeline.ts and src/Cycle.ts of that commit, in short. */
class OldEngine implements Engine {
  wave: Any = null
  readonly runs = new Runs(() => true)
  constructor(
    readonly core: Any,
    readonly held: boolean
  ) {}
  phase() {
    return this.wave?.phase ?? null
  }
  members() {
    return new Set<number>(this.wave && this.wave.phase !== 'done' ? this.wave.mountIds : [])
  }
  private picks(v: View) {
    const byId = new Map(v.mounts.map((m) => [m.id, m]))
    return v.rides
      .filter((r) => r.state === 'fertile')
      .sort((a, b) => a.since - b.since || a.id - b.id)
      .map((r) => byId.get(r.id)!)
  }
  private reserve(v: View) {
    const n = (state: string) => v.rides.filter((r) => r.state === state).length
    return this.core.waveReserve(Math.floor(n('feconde') / 2), Math.floor(n('sterile') / 2))
  }
  step(v: View) {
    const { core } = this
    const isOpen = () => !!this.wave?.open && this.wave.phase === 'calm'
    if (isOpen()) this.wave = core.waveJoin(this.wave, this.picks(v), v.enclos, this.reserve(v))
    const steps = v.open.filter((c) => c.kind === 'move' || c.kind === 'focus')
    if (this.wave && !steps.length) {
      const r = core.waveStep(this.wave, v.mounts, v.enclos, v.now)
      this.wave = r.wave
      const stored = new Map(v.rides.map((x) => [x.id, x.stored]))
      const move = (m: Any) =>
        v.queue({ kind: 'move', id: m.id, to: m.to, from: stored.get(m.id) ?? null })
      for (const m of r.moves) if (m.to === null) move(m)
      for (const f of r.focus) v.queue({ kind: 'focus', enclosId: f.enclosId, bars: f.bars })
      for (const m of r.moves) if (m.to !== null) move(m)
    }
    const open = isOpen()
    const running = !!this.wave && this.wave.phase !== 'done' && !open
    const members = new Set<number>(this.wave?.mountIds ?? [])
    const blocking = open
      ? v.open.filter((c) => !(c.kind === 'focus' || (c.kind === 'move' && members.has(c.id))))
      : v.open
    this.runs.step(v, running || blocking.length > 0)
    const last = this.runs.last
    const where = new Map(v.rides.map((r) => [r.id, r.stored]))
    const d = core.cycleNext({
      wave: this.wave,
      waveMembersOut:
        !this.wave || this.wave.mountIds.every((id: number) => (where.get(id) ?? null) === null),
      breedingOn: this.runs.on === 'breed',
      cloningOn: this.runs.on === 'clone',
      openCommands: v.open.length,
      canBreed: !!this.runs.pair(v, 'breed'),
      canClone: !!this.runs.pair(v, 'clone'),
      toRaise: this.picks(v).filter((m) => m.enclosId === null).length,
      overlap: !this.held,
      openTooLong: !!this.wave && v.now - this.wave.startedAt > core.WAVE_OPEN_MAX_MS,
      ...(last?.productive !== undefined
        ? { last: { step: last.step, productive: last.productive } }
        : {})
    })
    if (d.kind === 'close') {
      this.wave = this.wave.mountIds.length ? core.closeWave(this.wave) : null
      this.runs.last = { step: 'raise', at: v.now, productive: !!this.wave }
    }
    if (d.kind !== 'start') return
    if (d.step !== 'raise') return this.runs.start(d.step, v.now)
    this.wave = core.waveFrom(
      this.picks(v),
      v.enclos,
      v.now,
      d.open ? this.reserve(v) : undefined
    )
    this.runs.last = { step: 'raise', at: v.now, productive: true }
  }
}

const stats = (xs: number[]) => {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length
  return { mean, lo: Math.min(...xs), hi: Math.max(...xs) }
}

/** What a run gave after its first day, so the empty start does not count. */
const measure = (r: SimResult, engine: Engine) => {
  const since = DAY
  const span = (r.endedAt - since) / DAY
  const after = <T extends { at: number }>(xs: ReadonlyArray<T>) => xs.filter((x) => x.at > since)
  const raised = after(r.raised).length
  const byEnclos = new Map<number, number[]>()
  for (const f of r.filled)
    byEnclos.set(f.enclosId, [...(byEnclos.get(f.enclosId) ?? []), f.at])
  // Fillings a few minutes apart are one cycle: calm takes mounts out and back in.
  const gaps = [...byEnclos.values()].flatMap((ts) => {
    const starts = ts.filter((t, i) => i === 0 || t - ts[i - 1]! > 100 * 60_000)
    return starts.slice(1).map((t, i) => (t - starts[i]!) / 60_000)
  })
  const inside = after(r.inside)
  return {
    'raised/day': raised / span,
    'cycle min': gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0,
    'occupancy %': (inside.reduce((n, x) => n + x.n, 0) / inside.length / 50) * 100,
    'moves/mount': r.moves.filter((t) => t > since).length / raised,
    'fuel/mount': after(r.fuel).reduce((n, x) => n + x.n, 0) / raised
  }
}

const main = async () => {
  const core = await oldCore()
  const variants: Array<[string, () => Engine]> = [
    ['old held', () => new OldEngine(core, true)],
    ['new held', () => new WaveEngine({ held: true })],
    ['old overlap', () => new OldEngine(core, false)],
    ['new rolling', () => new WaveEngine()]
  ]
  for (const [name, make] of variants.filter(([n]) => n.includes(only))) {
    const rows: Array<Record<string, number>> = []
    const t0 = Date.now()
    for (let seed = from; seed < from + seeds; seed++) {
      const engine = make()
      const r = simulate(engine, { seed, ms: days * DAY, herd, slow, crossMs, failures: 0.02 })
      rows.push(measure(r, engine))
      if (process.argv.includes('--rows')) console.log(JSON.stringify({ name, seed, ...rows.at(-1) }))
    }
    if (process.argv.includes('--rows')) continue
    const line = Object.keys(rows[0]!).map((k) => {
      const s = stats(rows.map((r) => r[k]!))
      const f = (n: number) => n.toFixed(n < 100 && k !== 'raised/day' ? 1 : 0)
      return `${k} ${f(s.mean)} [${f(s.lo)}..${f(s.hi)}]`
    })
    console.log(`${name.padEnd(24)} ${line.join('  ')}  (${seeds} seeds, ${Date.now() - t0} ms)`)
  }
}
await main()
