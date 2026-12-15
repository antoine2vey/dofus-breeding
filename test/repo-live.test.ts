import { buildName } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

const TestRepo = Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))
const provide = <A, E>(self: Effect.Effect<A, E, Repo>) =>
  withUser('u-live', self).pipe(Effect.provide(TestRepo))

const stats = { endurance: 20000, maturite: 20000, amour: 20000, serenity: 0 }

it.effect('link + facts: the game overwrites facts but keeps keeper and lineage', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const m = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'F' }))
      yield* repo.patchDrago(m.id, { keeper: true })
      yield* repo.linkMountUuid(m.id, 'uuid-1')
      const state = yield* repo.liveStateFor('dragodinde')
      const linked = state.mounts.find((x) => x.id === m.id)!
      expect(linked.gameUuid).toBe('uuid-1')
      expect(state.expectedNames['uuid-1']).toBe(
        buildName('dragodinde', { color: 'Amande', sex: 'F', keeper: true })
      )
    })
  )
)

it.effect('applyLivePatches: facts land, app intent survives, misses flag without deleting', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const m = Option.getOrThrow(
        yield* repo.addDrago({ color: 'Amande', sex: 'F', status: 'fertile' })
      )
      yield* repo.patchDrago(m.id, { keeper: true })
      yield* repo.linkMountUuid(m.id, 'uuid-1')

      const res = yield* repo.applyLivePatches('dragodinde', [
        {
          kind: 'update-facts',
          id: m.id,
          fields: { name: 'a-K-f', sex: 'F', colour: 'Dorée', stats, status: 'feconde' }
        }
      ])
      expect(res.applied).toBe(1)
      const after = (yield* repo.allMounts).find((x) => x.id === m.id)!
      expect(after.name).toBe('a-K-f')
      expect(after.color).toBe('Dorée')
      expect(after.status).toBe('feconde')
      expect(after.stats.amour).toBe(20000)
      expect(after.keeper).toBe(true) // app intent untouched

      yield* repo.applyLivePatches('dragodinde', [
        { kind: 'miss', id: m.id, missed: 2, gone: true }
      ])
      expect((yield* repo.allMounts).find((x) => x.id === m.id)?.id).toBe(m.id) // still there
      yield* repo.applyLivePatches('dragodinde', [{ kind: 'mark-alive', id: m.id }])
      const back = yield* repo.liveStateFor('dragodinde')
      expect(back.mounts.find((x) => x.id === m.id)).toMatchObject({ missed: 0, gone: false })
    })
  )
)

it.effect(
  'applyLivePatches: a birth infers the féconde pair, sterilises it and is idempotent',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        const enclosId = (yield* repo.all)[0].id
        const dad = Option.getOrThrow(
          yield* repo.addDrago({ color: 'Amande', sex: 'M', status: 'feconde' })
        )
        const mum = Option.getOrThrow(
          yield* repo.addDrago({ color: 'Amande', sex: 'F', status: 'feconde' })
        )
        yield* repo.moveDrago(dad.id, enclosId)
        yield* repo.moveDrago(mum.id, enclosId)

        const res = yield* repo.applyLivePatches('dragodinde', [
          {
            kind: 'insert',
            uuid: 'baby-uuid',
            species: 'dragodinde',
            name: 'ad-f-a-a',
            sex: 'F',
            colour: 'Amande et Dorée',
            status: 'fertile',
            stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 },
            grandparents: ['Amande', 'Amande'],
            enclosId
          }
        ])
        expect(res.created).toHaveLength(1)
        expect(res.sterilised).toBe(2)

        const all = yield* repo.allMounts
        const baby = all.find((x) => x.id === res.created[0]!.id)!
        expect(baby.parentA).toBe(dad.id)
        expect(baby.parentB).toBe(mum.id)
        expect(all.find((x) => x.id === dad.id)?.status).toBe('sterile')
        expect(all.find((x) => x.id === dad.id)?.enclosId).toBeNull()
        // Succès of the newborn colour was unlocked by the insert path.
        expect(yield* repo.getAchievements('dragodinde')).toContain('Amande et Dorée')
      })
    )
)

it.effect('applyLivePatches: fuel re-anchors the enclos and succès unlock once', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const enclosId = (yield* repo.all)[0].id
      yield* repo.applyLivePatches('dragodinde', [
        {
          kind: 'enclos-fuel',
          enclosId,
          fuel: { serenityMinus: 1, serenityPlus: 2, endurance: 3, maturite: 4, amour: 5, xp: 0 },
          focus: ['amour'],
          observedAt: 1234
        },
        { kind: 'unlock-achievement', species: 'dragodinde', colour: 'Ivoire' },
        { kind: 'unlock-achievement', species: 'dragodinde', colour: 'Ivoire' }
      ])
      const enclos = (yield* repo.all).find((e) => e.id === enclosId)!
      expect(enclos.fuel.amour).toBe(5)
      expect(enclos.focus).toEqual(['amour'])
      expect(yield* repo.getAchievements('dragodinde')).toEqual(['Ivoire'])
    })
  )
)

it.effect('commands: enqueue dedupes, lease marks sent, ack closes', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const ids = yield* repo.enqueueCommands('dragodinde', [
        { kind: 'rename', payload: { uuid: 'u1', name: 'a-f' } },
        { kind: 'rename', payload: { uuid: 'u1', name: 'a-f' } }
      ])
      expect(new Set(ids).size).toBe(1)
      const leased = yield* repo.leaseCommands(5)
      expect(leased).toHaveLength(1)
      expect(leased[0]?.kind).toBe('rename')
      expect(yield* repo.leaseCommands(5)).toHaveLength(0) // no double lease
      yield* repo.ackCommand(leased[0]!.id, 'done')
      expect(yield* repo.listCommands('done')).toHaveLength(1)
    })
  )
)

it.effect('tokens: create, resolve, revoke', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const token = yield* repo.liveTokenCreate('build-hash')
      expect(yield* repo.liveTokenResolve(token)).toBe('u-live')
      expect(yield* repo.liveTokenResolve('nope')).toBeNull()
      yield* repo.liveTokenRevoke()
      expect(yield* repo.liveTokenResolve(token)).toBeNull()
    })
  )
)

it.effect('enclos-seen links the game index once and does not duplicate', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      yield* repo.applyLivePatches('dragodinde', [{ kind: 'enclos-seen', index: 3, enabled: true }])
      const first = yield* repo.liveStateFor('dragodinde')
      expect(first.enclos.some((e) => e.gameId === '3')).toBe(true)
      yield* repo.applyLivePatches('dragodinde', [{ kind: 'enclos-seen', index: 3, enabled: true }])
      expect(
        (yield* repo.liveStateFor('dragodinde')).enclos.filter((e) => e.gameId === '3')
      ).toHaveLength(1)
    })
  )
)

it.effect('a mount gone from the game leaves its enclos and every planner input', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const enclosId = (yield* repo.all)[0].id
      const m = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'F' }))
      yield* repo.moveDrago(m.id, enclosId)
      yield* repo.linkMountUuid(m.id, 'uuid-gone')
      yield* repo.applyLivePatches('dragodinde', [{ kind: 'miss', id: m.id, missed: 2, gone: true }])
      const row = (yield* repo.allMounts).find((x) => x.id === m.id)!
      expect(row.gone).toBe(true) // kept, never deleted
      expect(row.enclosId).toBeNull()
      expect((yield* repo.herd).some((x) => x.id === m.id)).toBe(false)
      expect((yield* repo.all).flatMap((e) => e.mounts).some((x) => x.id === m.id)).toBe(false)
    })
  )
)

it.effect('a newborn the game reports adopts the birth recorded in the app, lineage kept', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const dad = Option.getOrThrow(yield* repo.addDrago({ color: 'Pourpre', sex: 'M', status: 'feconde' }))
      const mum = Option.getOrThrow(yield* repo.addDrago({ color: 'Indigo', sex: 'F', status: 'feconde' }))
      const recorded = Option.getOrThrow(
        yield* repo.recordCross({ parentAId: dad.id, parentBId: mum.id, color: 'Indigo', sex: 'M' })
      )
      const before = (yield* repo.allMounts).length
      const res = yield* repo.applyLivePatches('dragodinde', [
        {
          kind: 'insert',
          uuid: 'newborn',
          species: 'dragodinde',
          name: 'i-m-p-i', // named off the convention in the game: still the same birth
          sex: 'M',
          colour: 'Indigo',
          status: 'fertile',
          stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 },
          grandparents: ['Pourpre', 'Indigo'],
          level: 1,
          enclosId: null
        }
      ])
      expect(res.created).toHaveLength(0)
      const all = yield* repo.allMounts
      expect(all).toHaveLength(before)
      const row = all.find((x) => x.id === recorded.id)!
      expect(row.gameUuid).toBe('newborn')
      expect(row.name).toBe('i-m-p-i')
      expect([row.parentA, row.parentB]).toEqual([dad.id, mum.id])
    })
  )
)
