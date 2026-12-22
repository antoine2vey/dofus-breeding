import type { BridgeRide, BridgeState, FuelKey } from '@dd/core'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, vi } from 'vitest'
import { MULDO_COLOUR_IDS, nameToColourId } from '../packages/protocol/src/colors.js'
import { cycleStatus, startCycle } from '../src/Cycle.js'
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

it.effect('autopilot: the next wave fills the enclos while the crosses and clonings go on', () =>
  withUser(
    'u-sim',
    Effect.gen(function* () {
      const repo = yield* Repo
      const game = new Game(3)
      const full = { endurance: 20000, maturite: 20000, amour: 20000, serenity: 100 }
      const [doree, indigo] = ['Doré', 'Indigo'].map((c) => nameToColourId('muldo', c)!)
      for (let i = 0; i < 6; i++) {
        game.add({ sex: 'F', colourId: doree!, s: { ...full } })
        game.add({ sex: 'M', colourId: indigo!, s: { ...full } })
      }
      for (let i = 0; i < 8; i++)
        game.add({ sex: i % 2 ? 'M' : 'F', colourId: i < 4 ? doree! : indigo! })

      const turn = Effect.gen(function* () {
        game.tick()
        vi.setSystemTime(Date.now() + TURN)
        yield* ingest('muldo', game.read(), null)
        for (let i = 0; i < 4; i++) {
          vi.setSystemTime(Date.now() + 500)
          const [cmd] = yield* repo.leaseCommands(1)
          if (!cmd) break
          const out = game.run(cmd.kind, cmd.payload as Record<string, unknown>)
          yield* repo.ackCommand(cmd.id, out.error ? 'failed' : 'done', out.error, out.result)
          // A breeding or a cloning waits for the read that shows it.
          if (cmd.kind === 'breed' || cmd.kind === 'clone') break
        }
        for (const pen of game.bars.keys())
          expect(game.rides.filter((r) => r.at === pen).length).toBeLessThanOrEqual(10)
        return yield* repo.getWave('muldo')
      })

      yield* turn // the herd becomes known
      yield* startCycle('muldo')
      let wave = yield* turn
      for (let i = 0; i < 10 && !wave; i++) wave = yield* turn // the names are put right first
      expect(wave?.open).toBe(true)
      const phases = new Set<string>()
      for (let i = 0; i < 200 && wave?.phase !== 'done'; i++) {
        wave = yield* turn
        if (wave) phases.add(wave.phase)
        // Never on to the next phase while it can still take members.
        if (wave && wave.phase !== 'calm') expect(wave.open).toBeUndefined()
      }
      expect([...phases]).toEqual(['calm', 'build', 'warm', 'love', 'done'])

      // Crosses and clonings all went through, with no failed command…
      const firstCross = game.log.indexOf('breed')
      const lastRun = Math.max(game.log.lastIndexOf('breed'), game.log.lastIndexOf('clone'))
      expect(game.log.filter((l) => l === 'breed').length).toBeGreaterThanOrEqual(4)
      expect(game.log).toContain('clone')
      expect((yield* repo.listCommands('failed')).map((c) => `${c.kind}: ${c.last_error}`)).toEqual(
        []
      )
      // …while mounts were already going into the enclos, and newborns joined that same wave.
      expect(game.log.slice(firstCross, lastRun)).toContain('in')
      const herd = yield* repo.herd
      const newborns = herd.filter((m) => game.born.includes(m.gameUuid ?? ''))
      const members = new Set(wave!.mountIds)
      expect(newborns.filter((m) => members.has(m.id)).length).toBeGreaterThan(0)
      expect((yield* cycleStatus('muldo'))?.halted).toBeUndefined()

      // Then the cycle goes on to the next crosses by itself.
      const bred = game.born.length
      for (let i = 0; i < 40 && game.born.length === bred; i++) yield* turn
      expect(game.born.length).toBeGreaterThan(bred)
    })
  ).pipe(
    Effect.provide(Repo.Default.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))
  )
)
