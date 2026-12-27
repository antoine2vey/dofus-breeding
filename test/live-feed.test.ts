// What the first screen is sent of what goes on, from the database.
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { liveFeed } from '../src/LiveFeed.js'
import { Repo } from '../src/Repo.js'
import { colorKey } from '../src/repo/outbox.js'
import { withUser } from '../src/tenant.js'

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

it.effect('a run counts its own species, a round starts, a colour is born', () =>
  Effect.gen(function* () {
    const repo = yield* Repo
    yield* repo.createEnclosForGameId('3')
    const pen = (yield* repo.all).find((e) => e.gameId === '3')!
    const at = Date.now()
    const group = { enclosId: pen.id, phase: 'calm', phaseAt: at, mountIds: [7] } as const
    yield* repo.setWave('muldo', {
      phase: 'calm',
      phaseAt: at,
      mountIds: [7],
      groups: [group],
      startedAt: at
    })
    yield* repo.enqueueCommands('muldo', [{ kind: 'move', payload: { destination: 3, from: 0 } }])
    yield* repo.queueMessage(colorKey('muldo', 'Doré et Ivoire'), 'x', at)
    yield* repo.queueMessage(colorKey('volkorne', 'Autre'), 'x', at)
    const before = yield* liveFeed('muldo')
    expect(before.doing).toEqual({ kind: 'fill', enclos: [3] })
    expect(before.born).toEqual({ color: 'Doré et Ivoire', at })
    expect(before.wave.enclos[0]).toMatchObject({ mountIds: [7], roundMs: expect.any(Number) })
    expect((yield* liveFeed('volkorne')).doing).toBeNull()

    const run = { on: true, startedAt: at, message: '', skip: [], total: 4 }
    yield* repo.setRun('muldo', 'breed', { ...run, bred: 0, clones: true })
    const [mine] = yield* repo.enqueueCommands('muldo', [{ kind: 'breed', payload: { aId: 1 } }])
    const [other] = yield* repo.enqueueCommands('volkorne', [
      { kind: 'breed', payload: { aId: 2 } }
    ])
    yield* repo.ackCommand(mine!, 'done')
    yield* repo.ackCommand(other!, 'done')
    expect((yield* liveFeed('muldo')).doing).toEqual({
      kind: 'breed',
      done: 1,
      total: 4,
      pair: null,
      clones: true
    })
  }).pipe((self) => withUser('u-feed', self), Effect.provide(TestRepo))
)
