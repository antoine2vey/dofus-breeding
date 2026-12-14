// Bridge state → reconcile → store. The bridge reads the client's own objects (read-only); this
// pins the mapping and proves the enclos picture lands in the app through the normal reconcile path.
import {
  type BridgeRide,
  type BridgeState,
  BRIDGE_CALIBRATION,
  bridgeEvents,
  holdIntents,
  readIsComplete,
  type LiveEvent,
  reconcile
} from '@dd/core'
import { colourIdToName } from '@dd/protocol'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { describe } from 'vitest'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

const ride = (over: Partial<BridgeRide> = {}): BridgeRide => ({
  uuid: 'b8cce01f-4515-4681-8b0d-0f4f67ebd017',
  name: 'ei-f-e-i',
  family: 'Dragodinde Ébène et Indigo',
  sex: 'F',
  level: 75,
  xp: 90960,
  serenity: -8,
  colourId: 51,
  parentColourIds: [3, 17],
  gauges: [
    { kind: 2, value: 0 },
    { kind: 1, value: 0 },
    { kind: 0, value: 0 }
  ],
  fertile: true,
  location: { kind: 'stable' },
  ...over
})

const FULL = [
  { kind: 2, value: 20000 },
  { kind: 1, value: 20000 },
  { kind: 0, value: 20000 }
]

const state = (over: Partial<BridgeState> = {}): BridgeState => ({
  rides: [ride()],
  openPaddock: {
    index: 3,
    bars: [0, 1, 2, 3, 4, 5].map((kind) => ({ kind, value: 80000 + kind })),
    checked: [2, 1]
  },
  paddocks: [1, 2, 3, 4, 5, 6].map((index) => ({ index, enabled: index <= 4 })),
  readAt: 0,
  ...over
})

describe('bridgeEvents', () => {
  it('sends a partial snapshot: mounts in closed paddocks are invisible, never missing', () => {
    const snap = bridgeEvents(state(), 'Dragodinde').find((e) => e.kind === 'snapshot')
    expect(snap?.kind === 'snapshot' && snap.partial).toBe(true)
    const live = {
      mounts: [
        {
          id: 9,
          gameUuid: 'in-closed-pen',
          species: 'dragodinde' as const,
          name: 'x',
          colour: 'Amande',
          sex: 'F' as const,
          status: 'fertile' as const,
          stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 },
          keeper: false,
          enclosId: 4,
          grandparents: [],
          missed: 1,
          gone: false
        }
      ],
      enclos: [],
      achievements: [],
      expectedNames: {}
    }
    const res = reconcile(live, 'dragodinde', snap!, 1, (id) => colourIdToName('dragodinde', id))
    expect(res.patches.some((p) => p.kind === 'miss')).toBe(false)
  })

  it('is complete only when the client counts no mount outside what it listed', () => {
    const inOpen = ride({ uuid: 'o', location: { kind: 'paddock', index: 3 } })
    const counts = (c: Record<number, number>) =>
      [1, 2, 3, 4].map((index) => ({ index, count: c[index] ?? 0 }))
    expect(readIsComplete(state({ rides: [ride(), inOpen] }))).toBe(false) // no counts read
    expect(
      readIsComplete(state({ rides: [ride(), inOpen], paddockCounts: counts({ 3: 1 }) }))
    ).toBe(true)
    // A closed paddock holds a mount nobody listed.
    expect(
      readIsComplete(state({ rides: [ride(), inOpen], paddockCounts: counts({ 3: 1, 2: 1 }) }))
    ).toBe(false)
    // The open paddock's line is still loading.
    expect(readIsComplete(state({ rides: [ride()], paddockCounts: counts({ 3: 1 }) }))).toBe(false)
    const snap = bridgeEvents(
      state({ rides: [ride(), inOpen], paddockCounts: counts({ 3: 1 }) }),
      'Dragodinde'
    ).find((e) => e.kind === 'snapshot')
    expect(snap?.kind === 'snapshot' && snap.partial).toBe(false)
  })

  it('holds the location of a mount being moved and the bars of a paddock being changed', () => {
    const moving = ride({ uuid: 'mv', location: { kind: 'paddock', index: 3 } })
    const events = holdIntents(bridgeEvents(state({ rides: [ride(), moving] }), 'Dragodinde'), {
      moving: new Set(['mv']),
      barsOf: new Set([3]),
      renaming: new Map([['mv', 'asked-for']])
    })
    const snap = events.find((e) => e.kind === 'snapshot')
    const mounts = snap?.kind === 'snapshot' ? snap.mounts : []
    expect(mounts.find((m) => m.uuid === 'mv')).not.toHaveProperty('enclosIndex')
    expect(mounts.find((m) => m.uuid === 'mv')?.name).toBe('asked-for')
    expect(mounts.find((m) => m.uuid !== 'mv')?.enclosIndex).toBeNull() // others untouched
    expect(events.some((e) => e.kind === 'fuel')).toBe(false)
  })

  it('a survey sends the bars of every paddock and sees the whole herd across occupied paddocks', () => {
    const inOpen = ride({ uuid: 'o', location: { kind: 'paddock', index: 3 } })
    const inOne = ride({ uuid: 'p1', location: { kind: 'paddock', index: 1 } })
    const counts = [1, 2, 3, 4].map((index) => ({
      index,
      count: index === 1 || index === 3 ? 1 : 0
    }))
    const bars = (v: number) => [0, 1, 2, 3, 4, 5].map((kind) => ({ kind, value: v }))
    const surveyed = [1, 2, 4].map((index) => ({ index, bars: bars(1000 * index), checked: [] }))
    const s = state({ rides: [ride(), inOpen, inOne], paddockCounts: counts, surveyed })
    expect(readIsComplete(s)).toBe(true)
    // Without paddock 1 surveyed its mount is unseen: partial.
    expect(readIsComplete({ ...s, surveyed: surveyed.filter((p) => p.index !== 1) })).toBe(false)
    const fuels = bridgeEvents(s, 'Dragodinde').filter((e) => e.kind === 'fuel')
    expect(fuels.map((e) => (e.kind === 'fuel' ? e.enclosIndex : 0))).toEqual([1, 2, 4, 3])
  })

  it('orders enclos tabs, then the herd, then the open paddock — unlocked tabs only', () => {
    const events = bridgeEvents(state(), 'Dragodinde')
    expect(events.map((e) => e.kind)).toEqual(['enclos-set', 'snapshot', 'fuel'])
    const tabs = events[0] as Extract<LiveEvent, { kind: 'enclos-set' }>
    expect(tabs.enclos.map((e) => e.index)).toEqual([1, 2, 3, 4])
  })

  it('maps fertility to the stérile flag, captured parents to none, and locations', () => {
    const events = bridgeEvents(
      state({
        rides: [
          ride({ uuid: 'a', fertile: false, gauges: FULL }),
          ride({ uuid: 'b', parentColourIds: [], location: { kind: 'paddock', index: 3 } }),
          ride({ uuid: 'c', location: { kind: 'paddock' } })
        ]
      }),
      'Dragodinde'
    )
    const snap = events.find((e) => e.kind === 'snapshot') as Extract<
      LiveEvent,
      { kind: 'snapshot' }
    >
    const [a, b, c] = snap.mounts
    expect(a?.statusFlag).toBe(true)
    expect(a?.enclosIndex).toBeNull() // étable
    expect(b?.parentColourIds).toBeUndefined() // captured
    expect(b?.enclosIndex).toBe(3)
    expect(c && 'enclosIndex' in c).toBe(false) // a paddock we cannot name: no claim
    expect(snap.enclos).toEqual([{ index: 3, count: 1 }])
  })

  it('turns checked bar kinds into array positions on the fuel event', () => {
    const fuel = bridgeEvents(state(), 'Dragodinde').find((e) => e.kind === 'fuel') as Extract<
      LiveEvent,
      { kind: 'fuel' }
    >
    expect(fuel.enclosIndex).toBe(3)
    expect(fuel.checked.map((p) => fuel.bars[p]?.kind)).toEqual([1, 2])
  })

  it('keeps only the session species, and sends no snapshot when none was read', () => {
    const mixed = state({ rides: [ride({ family: 'Muldo Ébène' })] })
    expect(bridgeEvents(mixed, 'Dragodinde').some((e) => e.kind === 'snapshot')).toBe(false)
    expect(bridgeEvents(mixed, 'muldo').some((e) => e.kind === 'snapshot')).toBe(true)
  })
})

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))
const provide = <A, E>(self: Effect.Effect<A, E, Repo>) =>
  withUser('u-bridge', self).pipe(Effect.provide(TestRepo))

const CALIBRATION = BRIDGE_CALIBRATION

it.effect('bridge ingest: enclos tabs, herd, location, fuel and focus land in the app', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const ingest = (s: BridgeState) =>
        Effect.gen(function* () {
          for (const event of bridgeEvents(s, 'Dragodinde')) {
            const live = { ...(yield* repo.liveStateFor('dragodinde')), calibration: CALIBRATION }
            const res = reconcile(live, 'dragodinde', event, Date.now(), (id) =>
              colourIdToName('dragodinde', id)
            )
            yield* repo.applyLivePatches('dragodinde', res.patches)
          }
        })

      const inPen = ride({
        uuid: 'pen-uuid',
        name: 'ad-m-a-a',
        sex: 'M',
        colourId: 33,
        parentColourIds: [20, 20],
        location: { kind: 'paddock', index: 3 }
      })
      const sterile = ride({ uuid: 'ster-uuid', fertile: false, gauges: FULL })
      yield* ingest(state({ rides: [inPen, sterile] }))

      const live = yield* repo.liveStateFor('dragodinde')
      const pen3 = live.enclos.find((e) => e.gameId === '3')
      expect(
        live.enclos
          .filter((e) => e.gameId)
          .map((e) => e.gameId)
          .sort()
      ).toEqual(['1', '2', '3', '4'])
      expect(pen3?.focus).toEqual(['serenityPlus', 'endurance'])
      expect(pen3?.fuel.endurance).toBe(80002)

      const mounts = yield* repo.allMounts
      const a = mounts.find((m) => m.gameUuid === 'pen-uuid')
      const s = mounts.find((m) => m.gameUuid === 'ster-uuid')
      expect(a?.enclosId).toBe(pen3?.id)
      expect(a?.color).toBe('Amande et Dorée')
      expect(s?.status).toBe('sterile')
      expect(s?.enclosId).toBeNull()

      // The player takes it back out: the next read lists it in the stable.
      yield* ingest(state({ rides: [{ ...inPen, location: { kind: 'stable' } }, sterile] }))
      const back = (yield* repo.allMounts).find((m) => m.gameUuid === 'pen-uuid')
      expect(back?.enclosId).toBeNull()
      // No duplicate rows from a second read.
      expect((yield* repo.allMounts).filter((m) => m.gameUuid === 'pen-uuid')).toHaveLength(1)
    })
  )
)

it.effect(
  'bridge ingest: a mount gone from a whole-herd read is flagged, and revived if it returns',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        const ingest = (s: BridgeState) =>
          Effect.gen(function* () {
            for (const event of bridgeEvents(s, 'Dragodinde')) {
              const live = { ...(yield* repo.liveStateFor('dragodinde')), calibration: CALIBRATION }
              const res = reconcile(live, 'dragodinde', event, Date.now(), (id) =>
                colourIdToName('dragodinde', id)
              )
              yield* repo.applyLivePatches('dragodinde', res.patches)
            }
          })
        const empty = [1, 2, 3, 4].map((index) => ({ index, count: 0 }))
        const keep = ride({ uuid: 'keep-uuid' })
        const sold = ride({ uuid: 'sold-uuid', name: 'sold' })
        yield* ingest(state({ rides: [keep, sold], paddockCounts: empty }))

        const goneOf = Effect.map(
          repo.allMounts,
          (ms) => ms.find((m) => m.gameUuid === 'sold-uuid')?.gone
        )
        // A partial read (a closed paddock holds one) never counts it missing…
        const busy = empty.map((p) => (p.index === 2 ? { ...p, count: 1 } : p))
        for (let i = 0; i < 3; i++) yield* ingest(state({ rides: [keep], paddockCounts: busy }))
        expect(yield* goneOf).toBeFalsy()
        // …two whole-herd reads without it do.
        yield* ingest(state({ rides: [keep], paddockCounts: empty }))
        expect(yield* goneOf).toBeFalsy()
        yield* ingest(state({ rides: [keep], paddockCounts: empty }))
        expect(yield* goneOf).toBe(true)
        // Seen again (taken out of a certificate): alive.
        yield* ingest(state({ rides: [keep, sold], paddockCounts: empty }))
        expect(yield* goneOf).toBeFalsy()
      })
    )
)

it.effect('bridge ingest: a paddock ride re-issued under a new uuid is relinked, not duplicated', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const ingest = (s: BridgeState) =>
        Effect.gen(function* () {
          for (const event of bridgeEvents(s, 'Dragodinde')) {
            const live = { ...(yield* repo.liveStateFor('dragodinde')), calibration: CALIBRATION }
            const res = reconcile(live, 'dragodinde', event, Date.now(), (id) =>
              colourIdToName('dragodinde', id)
            )
            yield* repo.applyLivePatches('dragodinde', res.patches)
          }
        })
      const inPen = ride({ uuid: 'old-uuid', location: { kind: 'paddock', index: 3 } })
      yield* ingest(state({ rides: [inPen] }))
      const before = yield* repo.allMounts
      // The breeding window was reopened: same mount, new uuid.
      yield* ingest(state({ rides: [{ ...inPen, uuid: 'new-uuid' }] }))
      const after = yield* repo.allMounts
      expect(after).toHaveLength(before.length)
      expect(after.find((m) => m.gameUuid === 'new-uuid')?.id).toBe(
        before.find((m) => m.gameUuid === 'old-uuid')?.id
      )
      // A twin listed next to it (both uuids in one read) is a different mount: inserted.
      yield* ingest(state({ rides: [{ ...inPen, uuid: 'new-uuid' }, { ...inPen, uuid: 'twin' }] }))
      expect(yield* repo.allMounts).toHaveLength(before.length + 1)
    })
  )
)
