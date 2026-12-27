import { PHASE_MS_AT_STEP_3, usualRoundMs } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { waveStatus } from '../src/Pipeline.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

const loveMinutes = (fuel: { amour: number; xp: number; endurance: number }) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const [pen] = yield* repo.all
    yield* repo.patchEnclos(pen.id, { fuel, focus: ['amour', 'xp'] })
    const at = Date.now()
    const group = { enclosId: pen.id, phase: 'love', phaseAt: at, mountIds: [1] } as const
    yield* repo.setWave('dragodinde', {
      phase: 'love',
      phaseAt: at,
      mountIds: [1],
      groups: [group],
      startedAt: at
    })
    return (yield* waveStatus('dragodinde')).enclos[0].eta!.phaseMs / 60_000
  }).pipe((self) => withUser('u-wave', self), Effect.provide(TestRepo))

it.effect('the time left follows the step the checked bar runs at', () =>
  Effect.gen(function* () {
    const other = { xp: 150_000, endurance: 150_000 }
    expect(yield* loveMinutes({ ...other, amour: 160_000 })).toBeCloseTo(113, 0)
    expect(yield* loveMinutes({ ...other, amour: 120_000 })).toBeCloseTo(169.5, 0)
    expect(yield* loveMinutes({ ...other, amour: 60_000 })).toBeCloseTo(339, 0)
    expect(yield* loveMinutes({ ...other, amour: 0 })).toBeCloseTo(113, 0)
  })
)

it.effect('a low bar no phase waits for does not count: the XP one, or an unchecked one', () =>
  Effect.gen(function* () {
    expect(yield* loveMinutes({ amour: 160_000, xp: 30_000, endurance: 30_000 })).toBeCloseTo(
      113,
      0
    )
  })
)

it('a whole round takes longer at a slower step', () => {
  expect(usualRoundMs(20) / 60_000).toBeCloseTo((2 * usualRoundMs(40)) / 60_000, 3)
  expect(usualRoundMs()).toBe(Object.values(PHASE_MS_AT_STEP_3).reduce((sum, ms) => sum + ms, 0))
})
