// Compares ways of running a real muldo herd to generation 10, on the fast model of model.ts.
//
//   npx tsx scripts/strategy-lab/run.ts --db <copy of live.db> [--seeds 24] [--from 1]
//     [--strategies app,market | "base=1.6,prize=2;base=2"] [--level 0]
//     [--optimakinas none|any|8:6,4:36] [--captures 0] [--capture-days 60] [--topup 4:2] [--days 60]
//     [--jobs 6] [--json <file>]
//
// Read-only on the database: give it a copy all the same. Every strategy gets the same seeds.

import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { arg, loadHerd } from './herd.js'
import { DAY, gen, play, type Result, type Setup } from './model.js'
import { entryOf, STRATEGIES } from './strategies.js'

const list = arg('strategies', Object.keys(STRATEGIES).join())
const names = list.includes('=') ? list.split(';') : list.split(',')

const optimakinas = (): Setup['optimakinas'] => {
  const t = arg('optimakinas', 'none')
  if (t === 'any') return 'any'
  if (t === 'none') return new Map()
  return new Map(t.split(',').map((x) => x.split(':').map(Number) as [number, number]))
}
const setup: Setup = {
  // The same gauges for every run, as the herd is really raised: all at x2, XP at x1.
  rate: 20,
  xpRate: 10,
  optimakinas: optimakinas(),
  horizonMs: Number(arg('days', '60')) * DAY,
  ...(Number(arg('level', '0')) ? { level: Number(arg('level', '0')) } : {}),
  ...(Number(arg('captures', '0'))
    ? {
        captures: { perDay: Number(arg('captures', '0')), days: Number(arg('capture-days', '60')) }
      }
    : {}),
  // --topup below:add
  ...(arg('topup', '')
    ? {
        topUp: {
          below: Number(arg('topup', '').split(':')[0]),
          add: Number(arg('topup', '').split(':')[1])
        }
      }
    : {})
}

type Done = { name: string; seed: number; ms: number; r: Result }
if (process.send) {
  const { start } = loadHerd(arg('db', ''))
  process.on('message', ({ name, seed }: { name: string; seed: number }) => {
    const t = Date.now()
    const r = play(start, setup, entryOf(name).make, seed)
    process.send!({ name, seed, ms: Date.now() - t, r } satisfies Done)
  })
  process.send('ready')
} else {
  const from = Number(arg('from', '1'))
  const seeds = Array.from({ length: Number(arg('seeds', '24')) }, (_, i) => from + i)
  const todo = seeds.flatMap((seed) => names.map((name) => ({ name, seed })))
  const done: Done[] = []
  await new Promise<void>((resolve, reject) => {
    let live = 0
    for (let i = 0; i < Math.min(Number(arg('jobs', '6')), todo.length); i++) {
      const w = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
        execArgv: process.execArgv
      })
      live++
      const next = () => {
        const job = todo.shift()
        if (job) w.send(job)
        else w.disconnect()
      }
      w.on('message', (x: 'ready' | Done) => {
        if (x !== 'ready') done.push(x)
        next()
      })
      w.on('exit', (code) =>
        code ? reject(new Error(`a worker failed (${code})`)) : --live || resolve()
      )
    }
  })
  report(done)
}

function report(done: ReadonlyArray<Done>) {
  const out = arg('json', '')
  if (out)
    for (const d of done)
      appendFileSync(out, `${JSON.stringify({ ...d, setup: process.argv.slice(2).join(' ') })}\n`)
  const mean = (xs: ReadonlyArray<number>) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
  const mid = (xs: ReadonlyArray<number>) =>
    [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
  const by = (r: Result, d: number, g = 0) =>
    r.got.filter((x) => x.day <= d && gen(x.color) >= g).length
  const cell = (x: string | number, n: number) => String(x).padStart(n)
  const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '-')
  const widest = Math.max(...names.map((n) => n.length))
  console.log(
    `${'strategy'.padEnd(widest)} |  all | days to all (half of ALL games, best-worst) | 1st g10 | new colours d5 d10 d20 end | g10 end | crosses clones fuelM opti caught | s`
  )
  for (const name of names) {
    const rs = done.filter((d) => d.name === name)
    const all = rs.filter((d) => d.r.end === 'all').map((d) => d.r.days)
    const half = mid(rs.map((d) => (d.r.end === 'all' ? d.r.days : Number.POSITIVE_INFINITY)))
    const first = rs.map(
      (d) => d.r.got.find((x) => gen(x.color) === 10)?.day ?? Number.POSITIVE_INFINITY
    )
    const m = (g: (r: Result) => number) => mean(rs.map((d) => g(d.r)))
    console.log(
      `${name.padEnd(widest)} | ${cell(`${all.length}/${rs.length}`, 5)}| ${cell(all.length ? `${f(half)} (${f(Math.min(...all))}-${f(Math.max(...all))})` : '-', 42)} | ${cell(f(mid(first)), 7)} | ${[5, 10, 20, 999].map((d) => cell(f(m((r) => by(r, d))), 6)).join('')} | ${cell(f(m((r) => by(r, 999, 10))), 7)} | ${cell(
        f(
          m((r) => r.crosses),
          0
        ),
        5
      )} ${cell(
        f(
          m((r) => r.clones),
          0
        ),
        5
      )} ${cell(f(m((r) => r.fuel)), 5)} ${cell(
        f(
          m((r) => r.optimakinas),
          0
        ),
        4
      )} ${cell(
        f(
          m((r) => r.captured),
          0
        ),
        6
      )} | ${f(mean(rs.map((d) => d.ms)) / 1000)}`
    )
  }
}
