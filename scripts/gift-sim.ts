// Plays a herd received from another player with the real planner: only births count.
//
//   npx tsx scripts/gift-sim.ts --each 2 [--random 0] [--gens 7,8,9,10] [--g1 0] [--state fertile]
//     [--species volkorne] [--seed 1] [--days 60] [--budget 50]
//
// `each`: mounts of every colour of `gens`, as many ♂ as ♀; `random`: so many drawn among them;
// `g1`: captured mounts of generation 1. Stops after `budget` seconds of work.

import { colorsOf, type ForecastMount, forecastGame, genOf, type Species } from '@dd/core'
import { rng } from '../packages/core/src/wave-game.js'

const arg = (name: string, or: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? or : process.argv[i + 1]!
}
const DAY = 24 * 3600_000
const species = arg('species', 'volkorne') as Species
const seed = Number(arg('seed', '1'))
const gens = arg('gens', '7,8,9,10').split(',').map(Number)
const r = rng(seed ^ 0x61f7)
const pool = colorsOf(species).filter((c) => gens.includes(c.gen))
const bases = colorsOf(species).filter((c) => c.gen === 1)
const colours = [
  ...pool.flatMap((c) => Array.from({ length: Number(arg('each', '0')) }, () => c)),
  ...Array.from({ length: Number(arg('random', '0')) }, () => pool[Math.floor(r() * pool.length)]!),
  ...Array.from({ length: Number(arg('g1', '0')) }, (_, i) => bases[i % bases.length]!)
]
const mounts = colours.map(
  (c, i): ForecastMount => ({
    id: i + 1,
    color: c.name,
    sex: i % 2 ? 'M' : 'F',
    status: arg('state', 'fertile') as ForecastMount['status'],
    enclosId: null,
    stats: { endurance: 0, maturite: 0, amour: 0, serenity: Math.round(r() * 10_000) - 5000 },
    grandparents: c.parents ? [...c.parents] : [],
    ...(c.gen > 1 ? { received: true } : {})
  })
)
const game = forecastGame(
  {
    species,
    targetGen: 10,
    level: 39,
    mounts,
    achievements: [],
    wave: null,
    enclos: [1, 2, 3, 4, 5].map((id) => ({ id, focus: [], rate: 20 })),
    at: 0
  },
  seed,
  Number(arg('days', '60')) * DAY
)
const until = Date.now() + Number(arg('budget', '50')) * 1000
let over = false
while (!over && Date.now() < until) over = !game.step()
const g = game.result()
const byGen: Record<number, number> = {}
for (const u of g.unlocked) {
  const n = genOf(species, u.color)
  byGen[n] = (byGen[n] ?? 0) + 1
}
const from2 = g.unlocked.filter((u) => genOf(species, u.color) > 1).length
console.log(
  `${process.argv.slice(2).join(' ')} | ${mounts.length} mounts: ${over ? g.end : 'budget'} at ${(g.endMs / DAY).toFixed(1)} d, ${from2}/${colorsOf(species).length - bases.length} births ${JSON.stringify(byGen)}, captures asked ${g.captures.map((c) => `${c.count} ${c.color}`).join(', ') || 'none'}`
)
