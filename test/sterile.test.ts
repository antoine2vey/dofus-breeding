// Stérile is the game's record flag, end to end. A stérile mount holds its 20 000 gauges forever,
// so no gauge-derived path — the pure tick, the read-time projection, the persisted sweep, or a
// later live record without gauges — may promote it to féconde.
import { type LiveEvent, reconcile } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { describe } from 'vitest'
import {
  advanceEnclos,
  type Dragodinde,
  type Enclos,
  makeDragodinde,
  STAT_MAX,
  tickEnclos
} from '../src/domain.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

const FULL = { endurance: STAT_MAX, maturite: STAT_MAX, amour: STAT_MAX, serenity: 0 }
const TICK_MS = Number(process.env.TICK_MS) || 10000

const pen = (mounts: Dragodinde[]): Enclos => ({
  id: 1,
  name: 'Enclos 1',
  fuel: {
    serenityMinus: 0,
    serenityPlus: 0,
    endurance: 90000,
    maturite: 90000,
    amour: 90000,
    xp: 0
  },
  focus: ['endurance', 'maturite', 'amour'],
  mounts
})

describe('stérile — pure tick and projection', () => {
  // A fertile pen-mate with empty gauges keeps the bars draining, so the ticks really run.
  const sterile: Dragodinde = { ...makeDragodinde(1), status: 'sterile', stats: FULL }
  const halfSterile: Dragodinde = {
    ...makeDragodinde(2),
    status: 'sterile',
    // Only maturité short: at serenity 0 it is the one stat the game still raises.
    stats: { endurance: STAT_MAX, maturite: 19990, amour: STAT_MAX, serenity: 0 }
  }
  const mate: Dragodinde = { ...makeDragodinde(3), status: 'fertile' }

  it('a flagged mount with full gauges stays stérile through a tick', () => {
    const r = tickEnclos(pen([sterile, halfSterile, mate]))
    expect(r.enclos.mounts.map((m) => m.status)).toEqual(['sterile', 'sterile', 'fertile'])
    expect(r.becameFeconde).toEqual([])
  })

  it('stays stérile through a projection, even one that tops its gauges up to 20 000', () => {
    const r = advanceEnclos(pen([sterile, halfSterile, mate]), 50)
    expect(r.enclos.mounts[1]?.stats).toMatchObject({
      endurance: STAT_MAX,
      maturite: STAT_MAX,
      amour: STAT_MAX
    })
    expect(r.enclos.mounts.map((m) => m.status)).toEqual(['sterile', 'sterile', 'fertile'])
    expect(r.becameFeconde).toEqual([])
  })
})

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))
const provide = <A, E>(self: Effect.Effect<A, E, Repo>) =>
  withUser('u-sterile', self).pipe(Effect.provide(TestRepo))

const CALIBRATION = {
  bars: { 0: 'serenityMinus', 5: 'serenityPlus', 3: 'endurance' },
  gauges: { 2: 'endurance', 1: 'maturite', 0: 'amour' }
} as const
const record = (uuid: string, statusFlag: boolean, value: number) => ({
  uuid,
  name: uuid,
  sex: 'M' as const,
  colourId: 20,
  gauges: [
    { kind: 2, value },
    { kind: 1, value },
    { kind: 0, value }
  ],
  statusFlag
})
const idToName = (id: number) => (id === 20 ? 'Amande' : undefined)

it.effect('stérile — live flag → stored → projected → swept, never promoted', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const enclosId = (yield* repo.all)[0]!.id
      // The app believed both were fertile (e.g. imported by name).
      const s = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'M' }))
      const mate = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'F' }))
      yield* repo.linkMountUuid(s.id, 'uuid-sterile')
      yield* repo.linkMountUuid(mate.id, 'uuid-mate')
      yield* repo.moveDrago(s.id, enclosId)
      yield* repo.moveDrago(mate.id, enclosId)

      const ingest = (event: LiveEvent) =>
        Effect.gen(function* () {
          const state = { ...(yield* repo.liveStateFor('dragodinde')), calibration: CALIBRATION }
          const res = reconcile(state, 'dragodinde', event, Date.now(), idToName)
          yield* repo.applyLivePatches('dragodinde', res.patches)
        })

      // 1. Snapshot: the game flags it stérile with full gauges; the mate is empty and fertile.
      yield* ingest({
        kind: 'snapshot',
        mounts: [record('uuid-sterile', true, STAT_MAX), record('uuid-mate', false, 0)],
        enclos: []
      })
      // 2. A live record without gauges (partial) and without the flag must not undo it.
      yield* ingest({
        kind: 'snapshot',
        mounts: [
          { ...record('uuid-sterile', false, 0), gauges: [] },
          record('uuid-mate', false, 0)
        ],
        enclos: []
      })
      // 3. A move-only fact must leave the legacy column consistent too.
      yield* repo.applyLivePatches('dragodinde', [
        { kind: 'update-facts', id: s.id, fields: { enclosId } }
      ])

      // Fuel observed 100 ticks ago with all three bars checked: the read projects forward.
      yield* repo.applyLivePatches('dragodinde', [
        {
          kind: 'enclos-fuel',
          enclosId,
          fuel: {
            serenityMinus: 0,
            serenityPlus: 0,
            endurance: 90000,
            maturite: 90000,
            amour: 90000,
            xp: 0
          },
          focus: ['maturite', 'amour'], // at most two checked bars (MAX_FOCUS)
          observedAt: Date.now() - 100 * TICK_MS
        }
      ])
      const projected = (yield* repo.all).find((e) => e.id === enclosId)!
      const pm = projected.mounts.find((m) => m.id === s.id)!
      expect(pm.status).toBe('sterile')
      expect(pm.stats).toMatchObject(FULL)
      // At serenity 0 the game raises maturité (not amour, which needs serenity above 0).
      expect(projected.mounts.find((m) => m.id === mate.id)!.stats.maturite).toBeGreaterThan(0)

      // The persisted sweep: still stérile, and no "devenue féconde" ping for it.
      const groups = yield* repo.sweep(Date.now() + 5 * TICK_MS)
      const items = groups.flatMap((g) => g.items)
      expect(items.some((i) => i.kind === 'feconde' && i.mount.id === s.id)).toBe(false)
      const stored = (yield* repo.allMounts).find((m) => m.id === s.id)!
      expect(stored.status).toBe('sterile')
      const live = (yield* repo.liveStateFor('dragodinde')).mounts.find((m) => m.id === s.id)!
      expect(live.status).toBe('sterile')
    })
  )
)
