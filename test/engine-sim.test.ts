import {
  type BridgeRide,
  type BridgeState,
  type FuelKey,
  raisingIds,
  SPECIES,
  type Species
} from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, vi } from 'vitest'
import { colourIdToName, nameToColourId } from '../packages/protocol/src/colors.js'
import { problemsOf } from '../src/Alerts.js'
import { breedingStatus, startBreeding } from '../src/Breeding.js'
import { cycleStatus, holdCycle, startCycle, stopCycle } from '../src/Cycle.js'
import { ingest } from '../src/Engine.js'
import { reserveFor } from '../src/Pipeline.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

// The real engine and store against a small game: each turn the companion posts what the game shows,
// then runs up to four queued jobs, as packages/live does. Stats move fast (a phase takes a few
// turns; serenity by what 40 a tick does in a read), the rules are the game's (serenity windows, 10
// per enclos, a cross leaves both parents stérile, a cloning keeps one of two stériles and makes it
// fertile again).

const TURN = 30_000
const RATE = 4000
const KEYS: FuelKey[] = ['serenityMinus', 'serenityPlus', 'endurance', 'maturite', 'amour', 'xp']

interface Ride {
  uuid: string
  name: string
  sex: 'M' | 'F'
  species: Species
  colourId: number
  parents: number[]
  at: number // 0 = étable
  fertile: boolean
  s: { endurance: number; maturite: number; amour: number; serenity: number }
}

class Game {
  rides: Ride[] = []
  bars = new Map<number, FuelKey[]>()
  born: string[] = []
  log: string[] = []
  /** The crosses and clonings leased together, as their mounts' uuids. */
  sessions: string[][] = []
  /** The game takes no cloning of two colours. */
  refusesAcross = false
  /** Which row each mount had first, and the other way round. */
  rows = new Map<string, number>()
  owners = new Map<number, string>()
  n = 0
  constructor(
    readonly pens: number,
    readonly species: Species = 'muldo'
  ) {
    for (let i = 1; i <= pens; i++) this.bars.set(i, [])
  }
  add(over: Partial<Ride>): Ride {
    const n = ++this.n
    const r: Ride = {
      uuid: `ride-${n}`,
      name: '', // as the game names a newborn: only colour, sex and gauges tell them apart
      sex: 'F',
      species: this.species,
      colourId: 0,
      parents: [],
      at: 0,
      fertile: true,
      s: { endurance: 0, maturite: 0, amour: 0, serenity: n % 2 ? 300 : -700 },
      ...over
    }
    this.rides.push(r)
    return r
  }
  tick() {
    for (const r of this.rides) {
      const s = r.s
      for (const b of this.bars.get(r.at) ?? []) {
        if (b === 'serenityMinus') s.serenity = Math.max(-5000, s.serenity - 120)
        if (b === 'serenityPlus') s.serenity = Math.min(5000, s.serenity + 120)
        if (b === 'endurance' && s.serenity < 0) s.endurance = Math.min(20000, s.endurance + RATE)
        if (b === 'maturite' && Math.abs(s.serenity) < 2000)
          s.maturite = Math.min(20000, s.maturite + RATE)
        if (b === 'amour' && s.serenity > 0) s.amour = Math.min(20000, s.amour + RATE)
      }
    }
  }
  /** `whole` false: the quick read, which shows the étable and the open paddock only. */
  read(whole = true): BridgeState {
    const pens = [...this.bars.keys()]
    const pen = (index: number) => ({
      index,
      bars: KEYS.map((_, kind) => ({ kind, value: 180_000 })),
      checked: (this.bars.get(index) ?? []).map((b) => KEYS.indexOf(b))
    })
    return {
      rides: this.rides
        .filter((r) => whole || r.at <= 1)
        .map(
          (r): BridgeRide => ({
            uuid: r.uuid,
            name: r.name,
            family: `${SPECIES[r.species].label} ${colourIdToName(r.species, r.colourId)}`,
            sex: r.sex,
            level: 100,
            xp: 0,
            serenity: r.s.serenity,
            colourId: r.colourId,
            parentColourIds: r.parents,
            gauges: [
              { kind: 0, value: r.s.amour },
              { kind: 1, value: r.s.maturite },
              { kind: 2, value: r.s.endurance }
            ],
            fertile: r.fertile,
            location: r.at ? { kind: 'paddock', index: r.at } : { kind: 'stable' }
          })
        ),
      openPaddock: pen(1),
      surveyed: whole ? pens.slice(1).map(pen) : [],
      paddocks: pens.map((index) => ({ index, enabled: true })),
      paddockCounts: pens.map((index) => ({
        index,
        count: this.rides.filter((r) => r.at === index).length
      })),
      readAt: Date.now()
    } as BridgeState
  }
  /** Returns the ack: an error, or the report the companion sends. */
  run(kind: string, p: Record<string, unknown>): { error?: string; result?: unknown } {
    const at = (u: unknown) => this.rides.find((r) => r.uuid === u)
    if (kind === 'move') {
      const r = at(p.uuid)
      const to = Number(p.destination)
      if (!r) return { error: 'no such ride' }
      if (to && this.rides.filter((x) => x.at === to).length >= 10) return { error: 'enclos full' }
      r.at = to
      this.log.push(to ? 'in' : 'out')
      return {}
    }
    if (kind === 'focus') {
      this.bars.set(Number(p.paddock), p.bars as FuelKey[])
      return {}
    }
    if (kind === 'rename') {
      at(p.uuid)!.name = String(p.name)
      return {}
    }
    const a = at(p.a)
    const b = at(p.b)
    if (!a || !b || a.at || b.at) return { error: 'not in the étable' }
    if (kind === 'breed') {
      const ready = (r: Ride) =>
        r.fertile && r.s.endurance === 20000 && r.s.maturite === 20000 && r.s.amour === 20000
      if (!ready(a) || !ready(b) || a.sex === b.sex) return { error: 'cannot mate' }
      for (const r of [a, b])
        Object.assign(r, {
          fertile: false,
          s: { endurance: 0, maturite: 0, amour: 0, serenity: 0 }
        })
      const child = this.add({
        sex: this.n % 2 ? 'M' : 'F',
        colourId: a.colourId,
        parents: [a.colourId, b.colourId]
      })
      this.born.push(child.uuid)
      this.log.push('breed')
      return { result: { children: [child.uuid], sexes: [child.sex] } }
    }
    const across = a.colourId !== b.colourId
    if (a.fertile || b.fertile || (across && this.refusesAcross)) return { error: 'cannot clone' }
    // Of two colours, the second one is kept: the row has to follow it.
    const [kept, gone] = across ? [b, a] : [a, b]
    this.rides = this.rides.filter((r) => r !== gone)
    kept.fertile = true
    this.log.push(across ? 'clone across' : 'clone')
    return { result: { listed: [kept.uuid], kept: kept.uuid } }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T12:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

const full = { endurance: 20000, maturite: 20000, amour: 20000, serenity: 100 }
const [doree, indigo] = ['Doré', 'Indigo'].map((c) => nameToColourId('muldo', c)!)

/** One turn: the companion posts what the game shows, then runs up to four jobs. */
const play = (game: Game) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    game.tick()
    vi.setSystemTime(Date.now() + TURN)
    yield* ingest(game.species, game.read(), null)
    // The moves of one paddock and direction are queued together: it is opened once for them.
    const trips = (yield* repo.listCommands('pending'))
      .filter((c) => c.kind === 'move')
      .map((c) => JSON.parse(c.payload) as { destination: number; from: number })
      .map((m) => (m.destination ? `into ${m.destination}` : `out of ${m.from}`))
    expect(trips.filter((t, i) => t !== trips[i - 1])).toHaveLength(new Set(trips).size)
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 500)
      const job = yield* repo.leaseCommands(10)
      if (!job[0]) break
      const lab = job[0].kind === 'breed' || job[0].kind === 'clone'
      const pairs = lab ? job.flatMap((c) => [String(c.payload.a), String(c.payload.b)]) : []
      if (lab) {
        // Never a mount still being raised.
        const raising = raisingIds(yield* repo.getWave(game.species))
        const uuids = (yield* repo.herd).filter((m) => raising.has(m.id)).map((m) => m.gameUuid)
        expect(uuids.filter((u) => pairs.includes(u ?? ''))).toEqual([])
      }
      for (const cmd of job) {
        const out = game.run(cmd.kind, cmd.payload)
        yield* repo.ackCommand(cmd.id, out.error ? 'failed' : 'done', out.error, out.result)
      }
      // The next breedings or clonings wait for the read that shows these.
      if (lab) {
        game.sessions.push(pairs)
        break
      }
    }
    // The companion then posts a quick read. No mount ever loses its row to another one.
    yield* ingest(game.species, game.read(false), null)
    for (const m of (yield* repo.herd).filter((x) => x.gameUuid)) {
      const row = game.rows.get(m.gameUuid!) ?? m.id
      expect(`${m.gameUuid} on row ${m.id}`).toBe(`${m.gameUuid} on row ${row}`)
      game.rows.set(m.gameUuid!, row)
      const owner = game.owners.get(m.id) ?? m.gameUuid!
      expect(`row ${m.id} is ${m.gameUuid}`).toBe(`row ${m.id} is ${owner}`)
      game.owners.set(m.id, owner)
    }
    for (const pen of game.bars.keys())
      expect(game.rides.filter((r) => r.at === pen).length).toBeLessThanOrEqual(10)
    return yield* repo.getWave(game.species)
  })

const failed = Effect.gen(function* () {
  const repo = yield* Repo
  return (yield* repo.listCommands('failed')).map((c) => `${c.kind}: ${c.last_error}`)
})

const withStore = <A, E>(uid: string, test: Effect.Effect<A, E, Repo>) =>
  withUser(uid, test).pipe(
    Effect.provide(Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))
  )

it.effect(
  'autopilot: enclos fill and refill while the crosses and clonings go on',
  () =>
    withStore(
      'u-sim',
      Effect.gen(function* () {
        const game = new Game(3)
        for (let i = 0; i < 6; i++) {
          game.add({ sex: 'F', colourId: doree!, s: { ...full } })
          game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
        }
        for (let i = 0; i < 8; i++)
          game.add({ sex: i % 2 ? 'M' : 'F', colourId: i < 4 ? doree! : indigo! })

        yield* play(game) // the herd becomes known
        yield* startCycle('muldo')
        const filled = new Set<string>()
        const grown = new Set<string>()
        let apart = false
        for (let i = 0; i < 260; i++) {
          const wave = yield* play(game)
          for (const g of wave?.groups ?? []) filled.add(`${g.enclosId} ${g.mountIds.join()}`)
          for (const r of game.rides) if (r.s.amour === 20000) grown.add(r.uuid)
          apart ||= new Set((wave?.groups ?? []).map((g) => g.phase)).size > 1
        }
        // Crosses and clonings all went through, with no failed command…
        const firstCross = game.log.indexOf('breed')
        const lastRun = Math.max(game.log.lastIndexOf('breed'), game.log.lastIndexOf('clone'))
        expect(yield* failed).toEqual([])
        expect(game.log).toContain('clone')
        expect(game.log).toContain('clone across')
        // …several at once, no mount twice among those…
        expect(Math.max(...game.sessions.map((x) => x.length / 2))).toBeGreaterThan(1)
        for (const x of game.sessions) {
          expect(x.length / 2).toBeLessThanOrEqual(4)
          expect(new Set(x).size).toBe(x.length)
        }
        // …while mounts were going into the enclos, each enclos in its own phase.
        expect(game.log.slice(firstCross, lastRun)).toContain('in')
        expect(apart).toBe(true)
        expect(filled.size).toBeGreaterThan(3)
        // The newborns of the first six crosses were raised in their turn and crossed.
        expect(game.born.slice(0, 6).filter((u) => !grown.has(u))).toEqual([])
        expect(game.born.length).toBeGreaterThan(6)
        expect((yield* cycleStatus('muldo'))?.halted).toBeUndefined()
      })
    ),
  30_000 // 260 turns
)

it.effect(
  'clonings of two colours stop after two refusals, and the rest goes on',
  () =>
    withStore(
      'u-across',
      Effect.gen(function* () {
        const game = new Game(3)
        game.refusesAcross = true
        for (let i = 0; i < 6; i++) {
          game.add({ sex: 'F', colourId: doree!, s: { ...full } })
          game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
        }
        for (let i = 0; i < 8; i++)
          game.add({ sex: i % 2 ? 'M' : 'F', colourId: i < 4 ? doree! : indigo! })
        yield* play(game)
        yield* startCycle('muldo')
        for (let i = 0; i < 260; i++) yield* play(game)
        expect(yield* failed).toEqual(['clone: cannot clone', 'clone: cannot clone'])
        expect(game.log).toContain('clone')
        const { reserve } = yield* reserveFor('muldo')
        expect(reserve?.acrossColours).toBe(false)
        expect((yield* cycleStatus('muldo'))?.halted).toBeUndefined()
      })
    ),
  30_000
)

it.effect(
  'the character may leave only while every enclos is in a long phase with nothing to do',
  () =>
    withStore(
      'u-idle',
      Effect.gen(function* () {
        const repo = yield* Repo
        const game = new Game(3)
        for (let i = 0; i < 24; i++)
          game.add({ sex: i % 2 ? 'M' : 'F', colourId: i % 4 < 2 ? doree! : indigo! })
        yield* play(game)
        yield* startCycle('muldo')
        const phases = new Set<string>()
        let busy = 0
        for (let i = 0; i < 120; i++) {
          const wave = yield* play(game)
          const { idle } = yield* ingest('muldo', game.read(), null)
          const running = (wave?.groups ?? []).filter((g) => g.phase !== 'done')
          if (!idle) {
            busy++
            continue
          }
          expect(yield* repo.listCommands('pending')).toEqual([])
          expect((yield* breedingStatus('muldo'))?.on).not.toBe(true)
          expect(idle.enclos).toHaveLength(running.length)
          for (const { paddock, bars } of idle.enclos) {
            // The bars run there, and what each still has to give is what its last mount lacks.
            const inside = game.rides.filter((r) => r.at === paddock)
            for (const { kind, points } of bars) {
              const key = KEYS[kind] as 'endurance' | 'maturite' | 'amour'
              phases.add(key)
              expect(game.bars.get(paddock)).toContain(key)
              expect(points).toBe(20000 - Math.min(...inside.map((r) => r.s[key])))
            }
          }
        }
        expect([...phases].sort()).toEqual(['amour', 'endurance', 'maturite'])
        expect(busy).toBeGreaterThan(0)
      })
    ),
  30_000
)

it.effect('autopilot with a step held: the wave ends, nothing is refilled, the step waits', () =>
  withStore(
    'u-held',
    Effect.gen(function* () {
      const game = new Game(2)
      for (let i = 0; i < 30; i++)
        game.add({ sex: i % 2 ? 'M' : 'F', colourId: i % 4 < 2 ? doree! : indigo! })
      yield* play(game)
      yield* startCycle('muldo')
      let wave = yield* play(game)
      for (let i = 0; i < 10 && !wave; i++) wave = yield* play(game)
      yield* holdCycle('muldo', ['breed'])
      const members = [...wave!.mountIds].sort()
      expect(members.length).toBeGreaterThan(10)

      for (let i = 0; i < 200 && wave?.phase !== 'done'; i++) wave = yield* play(game)
      for (let i = 0; i < 20; i++) wave = yield* play(game)
      expect(wave?.phase).toBe('done')
      expect([...wave!.mountIds].sort()).toEqual(members)
      expect(game.rides.filter((r) => r.s.amour === 20000)).toHaveLength(members.length)
      expect(game.rides.filter((r) => r.at)).toEqual([])
      expect(game.born).toEqual([])
      expect((yield* cycleStatus('muldo'))?.message).toMatch(/^en pause avant les accouplements/)

      // Released: the crosses start and the enclos fill beside them.
      yield* holdCycle('muldo', [])
      const at = game.log.length
      for (let i = 0; i < 12; i++) yield* play(game)
      expect(game.log.slice(at)).toEqual(expect.arrayContaining(['breed', 'in']))
      expect(yield* failed).toEqual([])
    })
  )
)

it.effect('the mounts calm takes out go back into the enclos they came from', () =>
  withStore(
    'u-back',
    Effect.gen(function* () {
      const repo = yield* Repo
      const game = new Game(3)
      // Unnamed, and alike but for serenity: only the uuid tells them apart.
      for (let i = 0; i < 30; i++)
        game.add({
          sex: i % 2 ? 'M' : 'F',
          colourId: i % 4 < 2 ? doree! : indigo!,
          s: { endurance: 0, maturite: 0, amour: 0, serenity: ((i * 7) % 30) * 60 - 900 }
        })
      yield* play(game)
      yield* startCycle('muldo')
      const given = new Map<number, string[]>()
      const waited = new Set<string>()
      const complete = new Set<number>()
      for (let i = 0; i < 90 && complete.size < 3; i++) {
        const before = new Map(game.rides.map((r) => [r.uuid, r.at]))
        const wave = yield* play(game)
        const uuidOf = new Map((yield* repo.herd).map((m) => [m.id, m.gameUuid!]))
        const paddockOf = new Map((yield* repo.all).map((e) => [e.id, Number(e.gameId)]))
        for (const g of wave?.groups ?? []) {
          const pen = paddockOf.get(g.enclosId)!
          const uuids = g.mountIds.map((id) => uuidOf.get(id)!).sort()
          if (!given.has(pen)) given.set(pen, uuids)
          if (complete.has(pen)) continue
          expect(uuids).toEqual(given.get(pen))
          const inside = game.rides.filter((r) => r.at === pen).map((r) => r.uuid)
          expect(inside.filter((u) => !uuids.includes(u))).toEqual([])
          if (g.phase === 'calm')
            for (const u of uuids) if (before.get(u) === pen && !inside.includes(u)) waited.add(u)
          if (g.phase === 'warm' || g.phase === 'love') {
            expect(inside.sort()).toEqual(uuids)
            complete.add(pen)
          }
        }
      }
      expect(complete.size).toBe(3)
      expect(waited.size).toBeGreaterThan(10)
      expect(yield* failed).toEqual([])
    })
  )
)

it.effect('no mount goes into an enclos whose bars the game will not change', () =>
  withStore(
    'u-stuck',
    Effect.gen(function* () {
      const game = new Game(2)
      game.bars.set(1, ['serenityPlus', 'xp'])
      const run = game.run.bind(game)
      game.run = (kind, p) =>
        kind === 'focus' && p.paddock === 1 ? { error: 'no click' } : run(kind, p)
      for (let i = 0; i < 20; i++)
        game.add({
          sex: i % 2 ? 'M' : 'F',
          colourId: i % 4 < 2 ? doree! : indigo!,
          s: { endurance: 0, maturite: 0, amour: 0, serenity: -50 }
        })
      yield* play(game)
      yield* startCycle('muldo')
      for (let i = 0; i < 25; i++) {
        yield* play(game)
        expect(game.rides.filter((r) => r.at === 1)).toEqual([])
      }
      // The other enclos raises its ten to the end meanwhile.
      const wave = yield* (yield* Repo).getWave('muldo')
      expect(wave?.groups?.map((g) => [g.enclosId, g.phase])).toEqual([
        [1, 'build'],
        [2, 'done']
      ])
      expect(game.born.length).toBeGreaterThan(0)
    })
  )
)

it.effect('a mount féconde before the others of its enclos is not crossed until they all are', () =>
  withStore(
    'u-early',
    Effect.gen(function* () {
      const game = new Game(1)
      for (let i = 0; i < 10; i++)
        game.add({
          sex: i % 2 ? 'M' : 'F',
          colourId: i % 2 ? doree! : indigo!,
          s: { endurance: 20000, maturite: 20000, amour: i < 4 ? 12000 : 0, serenity: 200 }
        })
      yield* play(game)
      yield* startCycle('muldo')
      let early = 0
      for (let i = 0; i < 40 && !game.born.length; i++) {
        // Of the ten raised, not of a newborn.
        const full = game.rides.filter((r) => r.s.amour === 20000).length
        yield* play(game)
        if (full < 4 || full === 10) continue
        early++
        expect(game.born).toEqual([])
        expect(game.rides.every((r) => r.fertile)).toBe(true)
      }
      expect(early).toBeGreaterThan(0)
      expect(game.born.length).toBeGreaterThan(0)
    })
  )
)

it.effect('one wrong sex anywhere in a group of crosses stops the run before it queues more', () =>
  withUser(
    'u-sex',
    Effect.gen(function* () {
      const repo = yield* Repo
      const game = new Game(3)
      const full = { endurance: 20000, maturite: 20000, amour: 20000, serenity: 100 }
      const [doree, indigo] = ['Doré', 'Indigo'].map((c) => nameToColourId('muldo', c)!)
      for (let i = 0; i < 8; i++) {
        game.add({ sex: 'F', colourId: doree!, s: { ...full } })
        game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
      }
      const read = Effect.gen(function* () {
        vi.setSystemTime(Date.now() + 1000)
        yield* ingest(game.species, game.read(), null)
        for (;;) {
          const job = yield* repo.leaseCommands(10)
          if (!job[0] || job[0].kind === 'breed') return job
          for (const c of job) {
            game.run(c.kind, c.payload)
            yield* repo.ackCommand(c.id, 'done')
          }
        }
      })
      const nextGroup = Effect.gen(function* () {
        let job = yield* read
        for (let i = 0; i < 5 && !job.length; i++) job = yield* read
        return job
      })
      /** Do them all; the sexes come out as asked, but for the cross at `wrong`. */
      const cross = (job: Effect.Effect.Success<typeof read>, wrong = -1) =>
        Effect.gen(function* () {
          for (const [i, c] of job.entries()) {
            const { result } = game.run('breed', c.payload)
            const asked = c.payload.sex as 'M' | 'F'
            const got = i === wrong ? (asked === 'M' ? 'F' : 'M') : asked
            const report = { ...(result as object), asked, makina: { sex: asked }, sexes: [got] }
            vi.setSystemTime(Date.now() + 1000)
            yield* repo.ackCommand(c.id, 'done', undefined, report)
          }
        })
      yield* read // the names are put right first
      yield* startBreeding('muldo')
      const first = yield* nextGroup
      expect(first.length).toBeGreaterThan(1)
      // Children of the same colour: each is asked for with those before it counted.
      expect(new Set(first.map((c) => c.payload.intended)).size).toBe(1)
      expect(new Set(first.map((c) => c.payload.sex))).toEqual(new Set(['M', 'F']))
      yield* cross(first.slice(0, 1))
      expect(yield* read).toEqual([]) // the others are still to do
      yield* cross(first.slice(1))
      const second = yield* nextGroup
      expect(second.length).toBeGreaterThan(1)
      const mounts = [...first, ...second].flatMap((c) => [c.payload.a, c.payload.b])
      expect(new Set(mounts).size).toBe(mounts.length)
      yield* cross(second, 0)
      expect(yield* read).toEqual([])
      expect(yield* breedingStatus('muldo')).toMatchObject({ on: false })
      expect((yield* breedingStatus('muldo'))?.halted).toMatch(/animakina/)
      // Started by the player after a look: that halt is behind it.
      vi.setSystemTime(Date.now() + 1000)
      yield* startCycle('muldo')
      yield* read
      expect(yield* cycleStatus('muldo')).toMatchObject({ on: true })
    })
  ).pipe(
    Effect.provide(Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))
  )
)

it.effect('a herd received from another player: only a birth here obtains a colour', () =>
  withStore(
    'u-received',
    Effect.gen(function* () {
      const repo = yield* Repo
      const game = new Game(2, 'volkorne')
      // Muldos the player was raising before, still in an enclos.
      for (let i = 0; i < 6; i++)
        game.add({ species: 'muldo', sex: i % 2 ? 'M' : 'F', colourId: doree!, at: 1 })
      yield* ingest('muldo', game.read(), null)

      const id = (c: string) => nameToColourId('volkorne', c)!
      const top = 'Améthyste et Ivoire'
      for (let i = 0; i < 10; i++)
        game.add({
          sex: i % 2 ? 'M' : 'F',
          colourId: id(top),
          parents: [id('Améthyste'), id('Ivoire')]
        })
      yield* play(game)
      expect(yield* repo.getAchievements('volkorne')).toEqual([])
      expect((yield* repo.getSpeciesConfig).volkorne.enabled).toBe(true)

      yield* startCycle('volkorne')
      // The first withdrawals of the muldos are lost: they are asked again.
      const moves = Effect.map(repo.listCommands('pending'), (cs) =>
        cs.filter((c) => c.kind === 'move')
      )
      for (let i = 0; i < 10 && !(yield* moves).length; i++) {
        vi.setSystemTime(Date.now() + 5000)
        yield* ingest('volkorne', game.read(), null)
        for (const c of yield* repo.listCommands('pending'))
          if (c.kind === 'focus' || c.kind === 'rename') {
            game.run(c.kind, JSON.parse(c.payload))
            yield* repo.ackCommand(c.id, 'done')
          }
      }
      const out = (yield* moves).filter((c) => JSON.parse(c.payload).destination === 0)
      expect(out).toHaveLength(6)
      for (const c of yield* moves) yield* repo.ackCommand(c.id, 'failed', 'expired: bridge lost')
      for (let i = 0; i < 60 && !game.born.length; i++) yield* play(game)
      expect(game.born.length).toBeGreaterThan(0)
      yield* play(game)
      expect(yield* repo.getAchievements('volkorne')).toEqual([top])
      expect((yield* repo.colorsAnnounced(0, Date.now() + 1)).map((c) => c.color)).toEqual([top])
      const received = (yield* repo.herd).filter((m) => m.received).map((m) => m.gameUuid)
      expect(received.length).toBeGreaterThan(0)
      expect(received.filter((u) => game.born.includes(u!))).toEqual([])
      expect(game.rides.filter((r) => r.species === 'muldo' && r.at)).toEqual([])
      expect((yield* failed).filter((f) => !f.endsWith('expired: bridge lost'))).toEqual([])
    })
  )
)

it.effect('a birth whose cross was never confirmed still counts, a mount given then does not', () =>
  withStore(
    'u-lost',
    Effect.gen(function* () {
      const repo = yield* Repo
      const game = new Game(1)
      const a = game.add({ sex: 'F', colourId: doree!, s: { ...full } })
      const b = game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
      const config = yield* repo.getSpeciesConfig
      yield* repo.setSpeciesConfig({ ...config, muldo: { ...config.muldo, rename: false } })
      yield* ingest('muldo', game.read(), null)
      yield* startBreeding('muldo')
      yield* ingest('muldo', game.read(), null)
      const cross = (yield* repo.listCommands('pending')).find((c) => c.kind === 'breed')
      expect(cross).toBeDefined()
      // The game makes it, the companion never hears of it.
      const [both, other] = ['Doré et Indigo', 'Doré et Pourpre'].map(
        (c) => nameToColourId('muldo', c)!
      )
      a.fertile = false
      b.fertile = false
      const parents = [doree!, indigo!]
      game.add({ uuid: 'kid', colourId: both!, parents })
      game.add({
        uuid: 'given',
        colourId: other!,
        parents: [doree!, nameToColourId('muldo', 'Pourpre')!]
      })
      yield* repo.ackCommand(cross!.id, 'failed', 'expired: bridge lost')
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(Date.now() + 5000)
        yield* ingest('muldo', game.read(), null)
      }
      expect([...(yield* repo.getAchievements('muldo'))].sort()).toEqual(
        ['Doré', 'Doré et Indigo', 'Indigo'].sort()
      )
      expect((yield* repo.herd).filter((m) => m.received).map((m) => m.gameUuid)).toEqual(['given'])
    })
  )
)

/** A pair the game refuses to cross; `then` runs once the engine has given up on it. */
const refusedPair = (game: Game, then = () => {}) => {
  game.add({ sex: 'F', colourId: doree!, s: { ...full } })
  game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
  const run = game.run.bind(game)
  let refused = 0
  game.run = (kind, p) => {
    if (kind !== 'breed') return run(kind, p)
    if (++refused === 2) then()
    return { error: 'refused' }
  }
  return { refused: () => refused, accept: () => (game.run = run) }
}

it.effect('a dry herd starts again by itself with a capture, whatever the last step gave', () =>
  withStore(
    'u-dry',
    Effect.gen(function* () {
      const game = new Game(2)
      // The first cross gives nothing, and leaves nothing to cross.
      const pair = refusedPair(game, () => {
        game.rides[1]!.fertile = false
      })
      yield* play(game)
      yield* startCycle('muldo')
      for (let i = 0; i < 15; i++) yield* play(game)
      expect(pair.refused()).toBe(2)
      expect(yield* cycleStatus('muldo')).toMatchObject({ on: true, dry: true })
      const { pipeline, idle } = yield* ingest('muldo', game.read(), null)
      expect({ pipeline, idle }).toEqual({ pipeline: false, idle: null })

      // Held, the step the capture allows waits, and is not lost.
      pair.accept()
      yield* holdCycle('muldo', ['breed'])
      game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
      for (let i = 0; i < 3; i++) yield* play(game)
      expect(yield* cycleStatus('muldo')).toMatchObject({ on: true })
      expect((yield* cycleStatus('muldo'))?.dry).toBeUndefined()
      expect(game.born).toEqual([])
      yield* holdCycle('muldo', [])
      for (let i = 0; i < 4; i++) yield* play(game)
      expect(game.born).toHaveLength(1)
    })
  )
)

/** Crosses and clonings the game refuses, with something for each to do. */
const allRefused = () => {
  const game = new Game(2)
  const pair = refusedPair(game)
  const run = game.run.bind(game)
  let clonings = 0
  game.run = (kind, p) => {
    if (kind !== 'clone') return run(kind, p)
    clonings++
    return { error: 'refused' }
  }
  for (const sex of ['F', 'M'] as const)
    game.add({ sex, colourId: doree!, s: { ...full }, fertile: false })
  return { game, tried: () => ({ crosses: pair.refused(), clonings }) }
}

it.effect('crosses and clonings all refused stop the autopilot, it does not go round them', () =>
  withStore(
    'u-refused',
    Effect.gen(function* () {
      const { game, tried } = allRefused()
      yield* play(game)
      yield* startCycle('muldo')
      for (let i = 0; i < 40; i++) yield* play(game)
      expect(yield* cycleStatus('muldo')).toMatchObject({
        on: false,
        halted: true,
        rounds: 2,
        message: "arrêté : rien n'a abouti (les accouplements, les clonages)"
      })
      expect(tried()).toEqual({ crosses: 2, clonings: 1 })
    })
  )
)

it.effect('all refused while an enclos raises: said, and tried again only once it is done', () =>
  withStore(
    'u-refused-raising',
    Effect.gen(function* () {
      const { game, tried } = allRefused()
      for (let i = 0; i < 10; i++) game.add({ sex: i % 2 ? 'M' : 'F', colourId: indigo! })
      yield* play(game)
      yield* startCycle('muldo')
      const total = () => tried().crosses + tried().clonings
      const keys = Effect.map(problemsOf('muldo'), (ps) => ps.map((p) => p.key.split(':')[0]))
      let wave = yield* play(game)
      for (let i = 0; i < 20 && !(yield* cycleStatus('muldo'))?.blocked; i++)
        wave = yield* play(game)
      expect(wave?.phase).not.toBe('done')
      const before = total()
      expect(before).toBeGreaterThan(0)
      for (let i = 0; i < 60 && wave?.phase !== 'done'; i++) {
        expect(yield* keys).toEqual(['blocked'])
        expect(total()).toBe(before)
        wave = yield* play(game)
      }
      for (let i = 0; i < 6; i++) yield* play(game)
      expect(total()).toBeGreaterThan(before)
      expect(yield* keys).toEqual(['halted'])
    })
  )
)

it.effect('an autopilot whose last step gave nothing stops on a problem, once', () =>
  withStore(
    'u-nothing',
    Effect.gen(function* () {
      const game = new Game(2)
      const pair = refusedPair(game)
      yield* play(game)
      yield* startCycle('muldo')
      for (let i = 0; i < 20; i++) yield* play(game)
      expect(yield* cycleStatus('muldo')).toMatchObject({
        on: false,
        halted: true,
        rounds: 1,
        message: "arrêté : rien n'a abouti (les accouplements)"
      })
      expect(pair.refused()).toBe(2)
      yield* stopCycle('muldo')
      expect((yield* cycleStatus('muldo'))?.halted).toBeUndefined()

      // Started again by the player, it tries once more.
      pair.accept()
      yield* startCycle('muldo')
      for (let i = 0; i < 5; i++) yield* play(game)
      expect(game.born.length).toBeGreaterThan(0)
    })
  )
)
