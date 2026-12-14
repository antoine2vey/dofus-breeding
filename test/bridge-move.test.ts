// The companion's move: pure planning + read-back, and the backend turning app moves of linked
// mounts into queued game moves.
import type { BridgeState } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { describe } from 'vitest'
import { focusIsAt, planFocus, planMove, rideIsAt } from '../packages/live/src/bridge.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

describe('planMove', () => {
  const stable = { inStable: true, inOpenPaddock: false }
  it('moves a stable ride into the open paddock without selecting anything', () => {
    expect(planMove({ ...stable, openIndex: 1 }, 1)).toEqual({ kind: 'act', from: 'stable' })
  })
  it('selects the target paddock first when another one is open', () => {
    expect(planMove({ ...stable, openIndex: 3 }, 1)).toEqual({
      kind: 'act',
      select: 1,
      from: 'stable'
    })
  })
  it('sends a ride of the open paddock back to the stable', () => {
    expect(planMove({ inStable: false, inOpenPaddock: true, openIndex: 1 }, 0)).toEqual({
      kind: 'act',
      from: 'paddock'
    })
  })
  it('does nothing when the ride is already there', () => {
    expect(planMove(stable, 0)).toEqual({ kind: 'done' })
    expect(planMove({ inStable: false, inOpenPaddock: true, openIndex: 2 }, 2)).toEqual({
      kind: 'done'
    })
  })
  it('refuses what it cannot see or would need two hops for', () => {
    expect(planMove({ inStable: false, inOpenPaddock: false, openIndex: 1 }, 0).kind).toBe('refuse')
    expect(planMove({ inStable: false, inOpenPaddock: false, openIndex: 1 }, 2).kind).toBe('refuse')
    expect(planMove({ inStable: false, inOpenPaddock: true, openIndex: 1 }, 2).kind).toBe('refuse')
  })
})

describe('rideIsAt', () => {
  const state = (location: BridgeState['rides'][number]['location']): BridgeState => ({
    rides: [
      {
        uuid: 'u',
        name: 'x',
        family: 'Dragodinde',
        sex: 'F',
        level: 1,
        xp: 0,
        serenity: 0,
        colourId: 20,
        parentColourIds: [],
        gauges: [],
        fertile: true,
        location
      }
    ],
    openPaddock: null,
    paddocks: [],
    readAt: 0
  })
  it('confirms, denies, or cannot tell', () => {
    expect(rideIsAt(state({ kind: 'paddock', index: 1 }), 'u', 1)).toBe(true)
    expect(rideIsAt(state({ kind: 'stable' }), 'u', 1)).toBe(false)
    expect(rideIsAt(state({ kind: 'stable' }), 'u', 0)).toBe(true)
    expect(rideIsAt(state({ kind: 'paddock' }), 'u', 1)).toBeUndefined()
    expect(rideIsAt(state({ kind: 'stable' }), 'nope', 0)).toBeUndefined()
  })
})

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))
const provide = <A, E>(self: Effect.Effect<A, E, Repo>) =>
  withUser('u-move', self).pipe(Effect.provide(TestRepo))

it.effect(
  'an app move of a linked mount queues the game move; unlinked or unbound stay app-only',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        yield* repo.applyLivePatches('dragodinde', [
          { kind: 'enclos-seen', index: 1, enabled: true }
        ])
        const bound = (yield* repo.liveStateFor('dragodinde')).enclos.find((e) => e.gameId === '1')!
        const unbound = (yield* repo.all).find((e) => !e.gameId)
        const linked = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'F' }))
        const local = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'M' }))
        yield* repo.linkMountUuid(linked.id, 'game-uuid')

        yield* repo.moveDrago(linked.id, bound.id)
        yield* repo.moveDrago(local.id, bound.id)
        if (unbound) yield* repo.moveDrago(linked.id, unbound.id)
        yield* repo.moveMany([linked.id], null)

        const queued = (yield* repo.listCommands('pending')).map((c) => JSON.parse(c.payload))
        expect(queued).toContainEqual({ uuid: 'game-uuid', destination: 1 })
        expect(queued).toContainEqual({ uuid: 'game-uuid', destination: 0 })
        expect(queued.every((q) => q.uuid === 'game-uuid')).toBe(true) // the unlinked one queued nothing
        expect(queued).toHaveLength(2) // the unbound enclos queued nothing
      })
    )
)

describe('planFocus', () => {
  // Bridge kinds are gauge enum − 1: serenity− 0, serenity+ 1, endurance 2, maturité 3, amour 4.
  it('clicks only the bars that differ, never the feeder', () => {
    expect(planFocus([], ['amour', 'maturite'])).toEqual([4, 5])
    expect(planFocus([4, 3], ['amour', 'maturite'])).toEqual([])
    expect(planFocus([1, 5], ['endurance'])).toEqual([2, 3]) // serenity+ off, endurance on; feeder kept
    expect(planFocus([0], [])).toEqual([1])
  })
  it('reads whether a paddock shows exactly these bars', () => {
    const s = (index: number, checked: number[]) =>
      ({ rides: [], openPaddock: { index, bars: [], checked }, paddocks: [], readAt: 0 }) as const
    expect(focusIsAt(s(1, [2, 5]), 1, ['endurance'])).toBe(true)
    expect(focusIsAt(s(1, [2]), 1, ['endurance', 'amour'])).toBe(false)
    expect(focusIsAt(s(2, [2]), 1, ['endurance'])).toBeUndefined()
  })
})

it.effect('changing the bars of a bound enclos queues the game bars; unbound or unchanged queue nothing', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      yield* repo.applyLivePatches('dragodinde', [{ kind: 'enclos-seen', index: 2, enabled: true }])
      const all = yield* repo.all
      const bound = all.find((e) => e.gameId === '2')!
      const unbound = all.find((e) => !e.gameId)
      yield* repo.patchEnclos(bound.id, { focus: ['amour', 'maturite'] })
      yield* repo.patchEnclos(bound.id, { focus: ['maturite', 'amour'] }) // same set: nothing
      yield* repo.patchEnclos(bound.id, { name: 'renamed' }) // no focus in the edit: nothing
      if (unbound) yield* repo.patchEnclos(unbound.id, { focus: ['endurance'] })
      const queued = (yield* repo.listCommands('pending'))
        .filter((c) => c.kind === 'focus')
        .map((c) => JSON.parse(c.payload))
      expect(queued).toEqual([{ paddock: 2, bars: ['amour', 'maturite'] }])
    })
  )
)
