// The companion's move: pure planning + read-back, and the backend turning app moves of linked
// mounts into queued game moves.
import type { BridgeState } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { describe } from 'vitest'
import {
  focusIsAt,
  LAYOUT,
  locate,
  planFocus,
  planMove,
  readBridgeState,
  rideIsAt
} from '../packages/live/src/bridge.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

describe('planMove', () => {
  const stable = { inStable: true, inOpenPaddock: false }
  const inPaddock = (openIndex: number) => ({ inStable: false, inOpenPaddock: true, openIndex })
  const hidden = (openIndex?: number) => ({
    inStable: false,
    inOpenPaddock: false,
    ...(openIndex ? { openIndex } : {})
  })
  it('puts a stable ride into the open paddock, or opens the destination first', () => {
    expect(planMove({ ...stable, openIndex: 1 }, 1)).toEqual({ kind: 'click', from: 'stable' })
    expect(planMove({ ...stable, openIndex: 3 }, 1)).toEqual({ kind: 'select', paddock: 1 })
  })
  it('takes a ride out of the open paddock when it must go anywhere else', () => {
    expect(planMove(inPaddock(1), 0)).toEqual({ kind: 'click', from: 'paddock' })
    expect(planMove(inPaddock(1), 2)).toEqual({ kind: 'click', from: 'paddock' })
  })
  it('opens the paddock the app says it is in when it cannot be seen', () => {
    expect(planMove(hidden(1), 0, 3)).toEqual({ kind: 'select', paddock: 3 })
    expect(planMove(hidden(1), 2, 3)).toEqual({ kind: 'select', paddock: 3 })
    expect(planMove(hidden(3), 0, 3).kind).toBe('refuse') // already open and still not there
    expect(planMove(hidden(1), 0).kind).toBe('refuse') // no idea where it is
  })
  it('does nothing when the ride is already there', () => {
    expect(planMove(stable, 0)).toEqual({ kind: 'done' })
    expect(planMove(inPaddock(2), 2)).toEqual({ kind: 'done' })
  })
  it('a paddock-to-paddock move walks select → out → select → in', () => {
    // Ride in closed paddock 3, paddock 1 open, going to 2.
    expect(planMove(hidden(1), 2, 3)).toEqual({ kind: 'select', paddock: 3 })
    expect(planMove(inPaddock(3), 2, 3)).toEqual({ kind: 'click', from: 'paddock' })
    expect(planMove({ ...stable, openIndex: 3 }, 2, 3)).toEqual({ kind: 'select', paddock: 2 })
    expect(planMove({ ...stable, openIndex: 2 }, 2, 3)).toEqual({ kind: 'click', from: 'stable' })
    expect(planMove(inPaddock(2), 2, 3)).toEqual({ kind: 'done' })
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
        expect(queued).toContainEqual({ uuid: 'game-uuid', destination: 1, from: 0 })
        expect(queued).toContainEqual({ uuid: 'game-uuid', destination: 0, from: 1 })
        expect(queued.every((q) => q.uuid === 'game-uuid')).toBe(true) // the unlinked one queued nothing
        expect(queued).toHaveLength(2) // the unbound enclos queued nothing
      })
    )
)

describe('planFocus', () => {
  // Bridge kinds are gauge enum − 1: serenity− 0, serenity+ 1, endurance 2, maturité 3, amour 4,
  // feeder (XP) 5.
  it('clicks only the bars that differ, the feeder included', () => {
    expect(planFocus([], ['amour', 'maturite'])).toEqual([4, 5])
    expect(planFocus([4, 3], ['amour', 'maturite'])).toEqual([])
    expect(planFocus([1, 5], ['endurance'])).toEqual([2, 3, 6]) // serenity+ off, endurance on, feeder off
    expect(planFocus([1, 5], ['endurance', 'xp'])).toEqual([2, 3]) // feeder kept on
    expect(planFocus([0], [])).toEqual([1])
  })
  it('reads whether a paddock shows exactly these bars', () => {
    const s = (index: number, checked: number[]) =>
      ({ rides: [], openPaddock: { index, bars: [], checked }, paddocks: [], readAt: 0 }) as const
    expect(focusIsAt(s(1, [2, 5]), 1, ['endurance', 'xp'])).toBe(true)
    expect(focusIsAt(s(1, [2, 5]), 1, ['endurance'])).toBe(false)
    expect(focusIsAt(s(1, [2]), 1, ['endurance', 'amour'])).toBe(false)
    expect(focusIsAt(s(2, [2]), 1, ['endurance'])).toBeUndefined()
  })
})

it.effect(
  'changing the bars of a bound enclos queues the game bars; unbound or unchanged queue nothing',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        yield* repo.applyLivePatches('dragodinde', [
          { kind: 'enclos-seen', index: 2, enabled: true }
        ])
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

it.effect(
  'renaming a linked mount in the app queues the game rename; unlinked or unchanged queue nothing',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        const linked = Option.getOrThrow(
          yield* repo.addDrago({ color: 'Amande', sex: 'F', name: 'old' })
        )
        const local = Option.getOrThrow(
          yield* repo.addDrago({ color: 'Amande', sex: 'M', name: 'x' })
        )
        yield* repo.linkMountUuid(linked.id, 'rename-uuid')
        yield* repo.patchDrago(linked.id, { name: 'new-name' })
        yield* repo.patchDrago(linked.id, { name: 'new-name' }) // unchanged: nothing
        yield* repo.patchDrago(local.id, { name: 'y' }) // not linked: nothing
        const queued = (yield* repo.listCommands('pending'))
          .filter((c) => c.kind === 'rename')
          .map((c) => JSON.parse(c.payload))
        expect(queued).toEqual([{ uuid: 'rename-uuid', name: 'new-name' }])
      })
    )
)

describe('locate', () => {
  // A fake client over a mutable address → object map: the paddock line lists ride objects.
  const fake = (objects: Record<string, Record<string, unknown>>) =>
    ({
      liveInstance: async () => '0xui',
      dump: async ({ addr }: { addr: string }) => objects[addr],
      dumpMany: async (addrs: string[]) => addrs.map((a) => objects[a]),
      rpc: async () => ({ ok: true })
    }) as unknown as Parameters<typeof locate>[0]
  const line = (addrs: string[]) => ({
    [LAYOUT.line.list]: { _size: addrs.length, _items: { items: addrs.map((a) => ({ $addr: a })) } }
  })
  const ui = {
    [LAYOUT.ui.stable]: { $addr: '0xstable' },
    [LAYOUT.ui.paddock]: { $addr: '0xpaddock' }
  }
  const ride = (uuid: string) => ({ [LAYOUT.ride.uuid]: uuid })

  it('finds a ride whose object took an address cached for another ride', async () => {
    const objects: Record<string, Record<string, unknown>> = {
      '0xui': ui,
      '0xstable': line([]),
      '0xpaddock': line(['0xa']),
      '0xa': ride('old-ride')
    }
    const client = fake(objects)
    expect((await locate(client, 'old-ride')).where.inOpenPaddock).toBe(true) // caches 0xa → old-ride
    objects['0xa'] = ride('new-ride') // the old ride left; the client reused its address
    const found = await locate(client, 'new-ride')
    expect(found.where.inOpenPaddock).toBe(true)
    expect(found.ride?.addr).toBe('0xa')
  })
})

describe('readBridgeState', () => {
  // The player switches paddock while the rides are read: the open index the read started with no
  // longer matches the end of the read.
  const U = '11111111-2222-3333-4444-555555555555'
  const S = '66666666-7777-8888-9999-000000000000'
  const line = (addrs: string[]) => ({
    [LAYOUT.line.list]: { _size: addrs.length, _items: { items: addrs.map((a) => ({ $addr: a })) } }
  })
  const ride = (uuid: string, flag: number) => ({
    [LAYOUT.ride.uuid]: uuid,
    [LAYOUT.ride.name]: 'x',
    [LAYOUT.ride.fertile]: true,
    [LAYOUT.ride.line]: flag
  })
  const fake = (openSeq: number[]) => {
    let n = 0
    const objects: Record<string, Record<string, unknown>> = {
      '0xui': {
        [LAYOUT.ui.stable]: { $addr: '0xstable' },
        [LAYOUT.ui.paddock]: { $addr: '0xpaddock' },
        [LAYOUT.ui.service]: { $addr: '0xsvc' }
      },
      '0xstable': line(['0xs']),
      '0xpaddock': line(['0xa']),
      '0xa': ride(U, 1),
      '0xs': ride(S, 0)
    }
    return {
      liveInstance: async () => '0xui',
      dump: async ({ addr }: { addr: string }) =>
        addr === '0xsvc'
          ? { [LAYOUT.service.openPaddock]: openSeq[Math.min(n++, openSeq.length - 1)] }
          : objects[addr],
      dumpMany: async (addrs: string[]) => addrs.map((a) => objects[a]),
      rpc: async () => ({ ok: true })
    } as unknown as Parameters<typeof readBridgeState>[0]
  }

  it('reads again when the open paddock changed during the read', async () => {
    const state = await readBridgeState(fake([2, 3, 3, 3]))
    expect(state.rides.find((r) => r.uuid === U)?.location).toEqual({ kind: 'paddock', index: 3 })
  })

  it('leaves the open paddock out rather than file its rides under the wrong enclos', async () => {
    const state = await readBridgeState(fake([2, 3, 2, 3]))
    expect(state.rides.map((r) => r.uuid)).toEqual([S])
    expect(state.openPaddock).toBeNull()
  })
})
