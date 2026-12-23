// What the whole planner says of a real herd, as one JSON file, to compare two versions of the code:
// the same herd must give the same file, byte for byte.
//
//   npx tsx scripts/golden-herd.ts --db <copy of live.db> --out <file> [--part plan|game] [--seed 1]
//
// `plan`: every pure planner and every store-side step that asks one, on the herd as it is and after
// each of 40 crosses played on it. `game`: one whole forecast game, to its end. Works on a copy of
// the file given, so it can be run again on the same one.

import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assistantPlan,
  crossOdds,
  forecastGame,
  type Mount as OddsMount,
  purchasePlan,
  recommend,
  type Species,
  type Wave
} from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Effect, Layer } from 'effect'
import { planCrosses, planNow } from '../src/Breeding.js'
import { type Mount, PARENT_LEVEL } from '../src/domain.js'
import { forecastHerd } from '../src/Forecast.js'
import { observeRides, riderCandidates, wavePlan } from '../src/Pipeline.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

const arg = (name: string, or: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? or : process.argv[i + 1]!
}
const NOW = 1_800_000_000_000
Date.now = () => NOW
const SPECIES: Species[] = ['dragodinde', 'muldo']
const db = join(mkdtempSync(join(tmpdir(), 'golden-')), 'herd.db')
copyFileSync(arg('db', ''), db)

/** The mounts after the planner's best cross, its likeliest child added: 40 herds to come. */
const crossOnce = (
  species: Species,
  mounts: ReadonlyArray<Mount>,
  born: ReadonlyArray<string>,
  n: number
): Mount[] | null => {
  const plan = pureplan(species, mounts, born)
  const pick = plan.nextStep.breed[0]
  if (!pick) return null
  const of = (id: number) => mounts.find((m) => m.id === id)!
  const odds = (m: Mount): OddsMount => ({ race: m.color, grandparents: m.grandparents })
  const child = crossOdds(species, odds(of(pick.aId)), odds(of(pick.bId)), 2 * PARENT_LEVEL, false)
    .outcomes[n % 2]!
  return [
    ...mounts.map((m) =>
      m.id === pick.aId || m.id === pick.bId ? { ...m, status: 'sterile' as const } : m
    ),
    {
      ...of(pick.aId),
      id: 100_000 + n,
      color: child.race,
      sex: pick.sex ?? 'F',
      status: n % 3 ? ('fertile' as const) : ('feconde' as const),
      enclosId: null,
      grandparents: [of(pick.aId).color, of(pick.bId).color]
    }
  ]
}
let unlocked: Record<string, ReadonlyArray<string>> = {}
const pureplan = (
  species: Species,
  mounts: ReadonlyArray<Mount>,
  more: ReadonlyArray<string>,
  slots = 0
) =>
  assistantPlan(species, {
    mounts,
    enclos: [1, 2, 3, 4, 5].map((id) => ({ id, name: `e${id}`, focus: [], count: slots })),
    targetGen: 10,
    level: PARENT_LEVEL,
    optimakina: false,
    animakina: true,
    achievements: [...unlocked[species]!, ...more]
  })

const played = (species: Species, start: ReadonlyArray<Mount>): unknown[] => {
  let mounts = start
  const born: string[] = []
  const steps: unknown[] = []
  for (let n = 0; n <= 40; n++) {
    const achievements = [...unlocked[species]!, ...born]
    steps.push({
      plan: pureplan(species, mounts, born),
      full: pureplan(species, mounts, born, 10).nextStep,
      recommend: recommend(species, {
        mounts,
        targetGen: 10,
        freeSlots: 40,
        level: PARENT_LEVEL,
        optimakina: true,
        achievements
      }),
      purchase: purchasePlan(species, {
        mounts,
        achievements,
        level: PARENT_LEVEL,
        optimakina: false
      })
    })
    const next = crossOnce(species, mounts, born, n)
    if (!next) break
    mounts = next
    born.push(next.at(-1)!.color)
  }
  return steps
}

const program = Effect.gen(function* () {
  const repo = yield* Repo
  const herd = (yield* repo.herd).slice().sort((a, b) => a.id - b.id)
  for (const s of SPECIES) unlocked = { ...unlocked, [s]: yield* repo.getAchievements(s) }
  if (arg('part', 'plan') === 'game') {
    const species: Species = 'muldo'
    const start = forecastHerd(species, NOW, {
      mounts: herd,
      enclos: yield* repo.all,
      wave: (yield* repo.getWave(species)) as Wave | null,
      achievements: unlocked[species]!
    })
    const game = forecastGame(start, Number(arg('seed', '1')), 60 * 24 * 3600_000)
    while (game.step());
    return game.result()
  }
  yield* observeRides(
    herd.map((m) => ({
      uuid: m.gameUuid,
      serenity: m.stats.serenity,
      gauges: []
    })) as unknown as Parameters<typeof observeRides>[0],
    NOW
  )
  const out: Record<string, unknown> = {}
  for (const species of SPECIES) {
    const mounts = herd.filter((m) => m.species === species)
    const wave = yield* repo.getWave(species)
    const achievements = unlocked[species]!
    out[`${species} store`] = {
      now: yield* planNow(species),
      crosses: yield* planCrosses(species, mounts, NOW, new Set()),
      wave: yield* wavePlan(species),
      refill: wave ? yield* wavePlan(species, { wave }) : null,
      riders: wave ? riderCandidates(species, mounts, wave, achievements) : null
    }
    // As it is, then once all it raises has come out ready.
    const ripe = mounts.map((m) =>
      m.status === 'fertile' ? { ...m, status: 'feconde' as const, enclosId: null } : m
    )
    out[`${species} pure`] = played(species, mounts)
    out[`${species} ripe`] = played(species, ripe)
  }
  return out
})

const layer = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: db })))
const uid = arg('user', '')
Effect.runPromise(
  Effect.gen(function* () {
    const repo = yield* Repo
    const user = uid || (yield* repo.liveUsers)[0]!
    return yield* withUser(user, program)
  }).pipe(Effect.provide(layer))
).then((result) => {
  const text = `${JSON.stringify(result, (_k, v) => (v instanceof Set ? [...v] : v), 1)}\n`
  writeFileSync(arg('out', 'golden.json'), text)
  console.log(`${arg('out', 'golden.json')}: ${text.length} characters`)
})
