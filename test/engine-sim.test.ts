import { type BridgeRide, type BridgeState, type FuelKey, raisingIds } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, vi } from 'vitest'
import { MULDO_COLOUR_IDS, nameToColourId } from '../packages/protocol/src/colors.js'
import { cycleStatus, holdCycle, startCycle } from '../src/Cycle.js'
import { ingest } from '../src/Engine.js'
import { Repo } from '../src/Repo.js'
import { withUser } from '../src/tenant.js'

// The real engine and store against a small game: each turn the companion posts what the game shows,
// then runs up to four queued commands, as packages/live does. Stats move fast (a phase takes a few
// turns), the rules are the game's (serenity windows, 10 per enclos, a cross leaves both parents
// stérile, a cloning keeps one of two stériles and makes it fertile again).

const TURN = 30_000
const RATE = 4000
const KEYS: FuelKey[] = ['serenityMinus', 'serenityPlus', 'endurance', 'maturite', 'amour', 'xp']

interface Ride {
  uuid: string
  name: string
  sex: 'M' | 'F'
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
  n = 0
  constructor(readonly pens: number) {
    for (let i = 1; i <= pens; i++) this.bars.set(i, [])
  }
  add(over: Partial<Ride>): Ride {
    const n = ++this.n
    const r: Ride = {
      uuid: `ride-${n}`,
      name: `m${n}`,
      sex: 'F',
      colourId: 0,
      parents: [],
      at: 0,
      fertile: true,
      s: { endurance: 0, maturite: 0, amour: 0, serenity: n % 2 ? 300 : -2300 },
      ...over
    }
    this.rides.push(r)
    return r
  }
  tick() {
    for (const r of this.rides) {
      const s = r.s
      for (const b of this.bars.get(r.at) ?? []) {
        if (b === 'serenityMinus') s.serenity = Math.max(-5000, s.serenity - 400)
        if (b === 'serenityPlus') s.serenity = Math.min(5000, s.serenity + 400)
        if (b === 'endurance' && s.serenity < 0) s.endurance = Math.min(20000, s.endurance + RATE)
        if (b === 'maturite' && Math.abs(s.serenity) < 2000)
          s.maturite = Math.min(20000, s.maturite + RATE)
        if (b === 'amour' && s.serenity > 0) s.amour = Math.min(20000, s.amour + RATE)
      }
    }
  }
  read(): BridgeState {
    const pens = [...this.bars.keys()]
    const pen = (index: number) => ({
      index,
      bars: KEYS.map((_, kind) => ({ kind, value: 180_000 })),
      checked: (this.bars.get(index) ?? []).map((b) => KEYS.indexOf(b))
    })
    return {
      rides: this.rides.map(
        (r): BridgeRide => ({
          uuid: r.uuid,
          name: r.name,
          family: `Muldo ${MULDO_COLOUR_IDS[r.colourId]}`,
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
      surveyed: pens.slice(1).map(pen),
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
    if (a.fertile || b.fertile || a.colourId !== b.colourId) return { error: 'cannot clone' }
    this.rides = this.rides.filter((r) => r !== b)
    a.fertile = true
    this.log.push('clone')
    return { result: { listed: [a.uuid], kept: a.uuid } }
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

/** One turn: the companion posts what the game shows, then runs up to four commands. */
const play = (game: Game) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    game.tick()
    vi.setSystemTime(Date.now() + TURN)
    yield* ingest('muldo', game.read(), null)
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 500)
      const [cmd] = yield* repo.leaseCommands(1)
      if (!cmd) break
      const payload = cmd.payload as Record<string, unknown>
      if (cmd.kind === 'breed' || cmd.kind === 'clone') {
        // Never a mount still being raised.
        const raising = raisingIds(yield* repo.getWave('muldo'))
        const uuids = (yield* repo.herd).filter((m) => raising.has(m.id)).map((m) => m.gameUuid)
        expect(uuids).not.toContain(payload.a)
        expect(uuids).not.toContain(payload.b)
      }
      const out = game.run(cmd.kind, payload)
      yield* repo.ackCommand(cmd.id, out.error ? 'failed' : 'done', out.error, out.result)
      // A breeding or a cloning waits for the read that shows it.
      if (cmd.kind === 'breed' || cmd.kind === 'clone') break
    }
    for (const pen of game.bars.keys())
      expect(game.rides.filter((r) => r.at === pen).length).toBeLessThanOrEqual(10)
    return yield* repo.getWave('muldo')
  })

const failed = Effect.gen(function* () {
  const repo = yield* Repo
  return (yield* repo.listCommands('failed')).map((c) => `${c.kind}: ${c.last_error}`)
})

const withStore = <A, E>(uid: string, test: Effect.Effect<A, E, Repo>) =>
  withUser(uid, test).pipe(
    Effect.provide(Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))
  )

it.effect('autopilot: enclos fill and refill while the crosses and clonings go on', () =>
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
      // …while mounts were going into the enclos, each enclos in its own phase.
      expect(game.log.slice(firstCross, lastRun)).toContain('in')
      expect(apart).toBe(true)
      expect(filled.size).toBeGreaterThan(3)
      // The newborns of the first six crosses were raised in their turn and crossed.
      expect(game.born.slice(0, 6).filter((u) => !grown.has(u))).toEqual([])
      expect(game.born.length).toBeGreaterThan(6)
      expect((yield* cycleStatus('muldo'))?.halted).toBeUndefined()
    })
  )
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
          s: { endurance: 0, maturite: 0, amour: 0, serenity: -300 }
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
