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
        { kind: 'unlock-achievement', species: 'dragodinde', colour: 'Ivoire', uuid: 'u-ivoire' },
        { kind: 'unlock-achievement', species: 'dragodinde', colour: 'Ivoire', uuid: 'u-ivoire' }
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

it.effect('commands: one lease is one job, in the order queued', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const move = (uuid: string, destination: number, from: number) => ({
        kind: 'move',
        payload: { uuid, destination, from }
      })
      yield* repo.enqueueCommands('dragodinde', [
        move('a', 0, 1),
        move('b', 0, 1),
        move('c', 0, 2),
        { kind: 'focus', payload: { paddock: 1, bars: [] } },
        move('d', 1, 0),
        move('e', 1, 0),
        move('f', 2, 0),
        move('g', 3, 2),
        move('h', 3, 2),
        { kind: 'breed', payload: { a: 'm', b: 'n' } },
        { kind: 'breed', payload: { a: 'o', b: 'p' } },
        { kind: 'clone', payload: { a: 'q', b: 'r' } }
      ])
      const jobs: string[] = []
      for (;;) {
        const job = yield* repo.leaseCommands(10)
        if (!job.length) break
        jobs.push(job.map((c) => c.payload.uuid ?? c.payload.a ?? c.kind).join(' '))
      }
      expect(jobs).toEqual(['m o', 'q', 'a b', 'c', 'focus', 'd e', 'f', 'g', 'h'])

      // With no withdrawal ahead of it, a bar change does not wait for the crosses.
      yield* repo.enqueueCommands('dragodinde', [
        { kind: 'breed', payload: { a: 'm', b: 'n' } },
        { kind: 'focus', payload: { paddock: 1, bars: [] } },
        move('d', 1, 0)
      ])
      expect((yield* repo.leaseCommands(10)).map((c) => c.kind)).toEqual(['focus'])
      expect((yield* repo.leaseCommands(10)).map((c) => c.kind)).toEqual(['breed'])
    })
  )
)

it.effect('commands: a move that is done puts its mount there, with no read showing it', () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const pen = Option.getOrThrow(yield* repo.createEnclosForGameId('2'))
      const { id } = Option.getOrThrow(yield* repo.addDrago({ color: 'Amande', sex: 'F' }))
      yield* repo.linkMountUuid(id, 'u-1')
      const where = Effect.map(repo.herd, (h) => h.find((m) => m.id === id)?.enclosId)
      const moved = (destination: number, state: 'done' | 'failed') =>
        Effect.gen(function* () {
          const [cmd] = yield* repo.enqueueCommands('dragodinde', [
            { kind: 'move', payload: { uuid: 'u-1', destination } }
          ])
          yield* repo.ackCommand(cmd!, state)
          return yield* where
        })
      expect(yield* moved(2, 'failed')).toBeNull()
      expect(yield* moved(2, 'done')).toBe(pen)
      expect(yield* moved(0, 'done')).toBeNull()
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
      yield* repo.applyLivePatches('dragodinde', [
        { kind: 'miss', id: m.id, missed: 2, gone: true }
      ])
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
      const dad = Option.getOrThrow(
        yield* repo.addDrago({ color: 'Pourpre', sex: 'M', status: 'feconde' })
      )
      const mum = Option.getOrThrow(
        yield* repo.addDrago({ color: 'Indigo', sex: 'F', status: 'feconde' })
      )
      const recorded = yield* repo.insertDrago({
        species: 'dragodinde',
        color: 'Indigo',
        sex: 'M',
        parentA: dad.id,
        parentB: mum.id,
        grandparents: ['Pourpre', 'Indigo']
      })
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

it.effect(
  'trackClones: the row the game kept takes the new uuid, the other retires and frees its uuid',
  () =>
    provide(
      Effect.gen(function* () {
        const repo = yield* Repo
        const add = (uuid: string, level: number, grandparents: [string, string]) =>
          Effect.gen(function* () {
            const m = Option.getOrThrow(
              yield* repo.addDrago({ color: 'Dorée', sex: 'M', status: 'sterile' })
            )
            yield* repo.linkMountUuid(m.id, uuid)
            yield* repo.applyLivePatches('dragodinde', [
              {
                kind: 'update-facts',
                id: m.id,
                fields: { name: 'd-m-d-r', level, xp: level * 1000, grandparents }
              }
            ])
            return m.id
          })
        const a = yield* add('ua', 40, ['Dorée', 'Amande'])
        const b = yield* add('ub', 83, ['Dorée', 'Rousse'])
        const [id] = yield* repo.enqueueCommands('dragodinde', [
          { kind: 'clone', payload: { a: 'ua', b: 'ub', aId: a, bId: b } }
        ])
        yield* repo.leaseCommands(1)
        // Both inputs left the lists; the window showed a new level-1 ride with ub's parent colours.
        yield* repo.ackCommand(id!, 'done', undefined, {
          listed: [],
          result: {
            uuid: 'unew',
            name: 'd-m-d-r',
            sex: 'M',
            level: 1,
            xp: 0,
            fertile: true,
            colourId: 18,
            parentColourIds: [18, 10]
          }
        })
        const out = yield* repo.trackClones(0)
        expect(out[0]?.outcome).toEqual({ survivorId: b, consumedId: a, uuid: 'unew', by: 'facts' })
        const all = yield* repo.allMounts
        const kept = all.find((m) => m.id === b)!
        const gone = all.find((m) => m.id === a)!
        expect(kept.gameUuid).toBe('unew')
        expect(kept.status).toBe('fertile')
        expect(kept.gone ?? false).toBe(false)
        expect(gone.gone).toBe(true)
        expect(gone.gameUuid ?? null).toBeNull()
        // applied once
        expect(yield* repo.trackClones(0)).toEqual([])
      })
    )
)

it.effect("purgeGone: deletes what a cloning consumed, keeps the children's grandparents", () =>
  provide(
    Effect.gen(function* () {
      const repo = yield* Repo
      const add = (uuid: string, grandparents: [string, string]) =>
        Effect.gen(function* () {
          const m = Option.getOrThrow(
            yield* repo.addDrago({ color: 'Dorée', sex: 'M', status: 'sterile' })
          )
          yield* repo.linkMountUuid(m.id, uuid)
          yield* repo.applyLivePatches('dragodinde', [
            {
              kind: 'update-facts',
              id: m.id,
              fields: { name: 'd-m-d-r', level: 10, xp: 1000, grandparents }
            }
          ])
          return m.id
        })
      const a = yield* add('ua', ['Dorée', 'Amande'])
      const b = yield* add('ub', ['Dorée', 'Rousse'])
      const keeper = Option.getOrThrow(
        yield* repo.addDrago({ color: 'Rousse', sex: 'F', status: 'sterile' })
      )
      yield* repo.patchDrago(keeper.id, { keeper: true })
      const child = Option.getOrThrow(yield* repo.addDrago({ color: 'Dorée et Rousse', sex: 'F' }))
      yield* repo.linkMountUuid(child.id, 'uchild')
      const [br] = yield* repo.enqueueCommands('dragodinde', [
        { kind: 'breed', payload: { a: 'ua', b: 'uk', aId: a, bId: keeper.id } }
      ])
      yield* repo.leaseCommands(1)
      yield* repo.ackCommand(br!, 'done', undefined, { children: ['uchild'] })
      yield* repo.linkBreedChildren(0)
      expect((yield* repo.allMounts).find((m) => m.id === child.id)?.parentA).toBe(a)
      const [id] = yield* repo.enqueueCommands('dragodinde', [
        { kind: 'clone', payload: { a: 'ua', b: 'ub', aId: a, bId: b } }
      ])
      yield* repo.leaseCommands(1)
      yield* repo.ackCommand(id!, 'done', undefined, { listed: ['ub'] })
      yield* repo.trackClones(0)

      const dry = yield* repo.purgeGone('dragodinde')
      expect(dry.deleted).toBe(0)
      expect(dry.purge.map((p) => p.id)).toEqual([a])
      expect((yield* repo.allMounts).some((m) => m.id === a)).toBe(true)

      const done = yield* repo.purgeGone('dragodinde', { dryRun: false })
      expect(done.deleted).toBe(1)
      const all = yield* repo.allMounts
      expect(all.some((m) => m.id === a)).toBe(false)
      expect(all.some((m) => m.id === b)).toBe(true)
      const kid = all.find((m) => m.id === child.id)!
      expect(kid.parentA).toBeNull()
      expect(kid.grandparents).toContain('Dorée') // the deleted parent's colour stays
    })
  )
)
