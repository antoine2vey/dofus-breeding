import { everyBarAt } from '@dd/core'
import { describe, expect, it } from 'vitest'
import type { FuelKey } from '../packages/core/src/live.js'
import {
  cycleShares,
  GROUP_WAIT_MS,
  PHASE_MS_AT_STEP_3,
  raisingIds,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  type WavePhase,
  waveEta,
  waveFill,
  waveFrom,
  waveStep
} from '../packages/core/src/pipeline.js'
import { WaveEngine } from '../packages/core/src/wave-engine.js'
import { DAY, type Ride, rng, simulate } from '../packages/core/src/wave-game.js'

const NOW = 1_800_000_000_000
const HOUR = 3600_000
const MAX = 20000
const mount = (id: number, serenity: number, over: Partial<WaveMount> = {}): WaveMount => ({
  id,
  name: `m${id}`,
  linked: true,
  enclosId: null,
  stats: { endurance: 0, maturite: 0, amour: 0, serenity },
  syncedAt: NOW,
  ...over
})
const pens = (n: number): WaveEnclos[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, bound: true, focus: [] }))
const upTo = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)
const groupsOf = (w: Wave) => (w.groups ?? []).map((g) => [...g.mountIds].sort((a, b) => a - b))

describe('which mounts share an enclos', () => {
  it('takes the first picks whatever their serenity, and puts alike ones together', () => {
    // Every other pick far above the band, the rest inside it; picks 21 and up have no slot.
    const picks = upTo(30).map((id) => mount(id, id % 2 ? 4000 : -300))
    const w = waveFrom(picks, pens(2), NOW)
    expect(groupsOf(w)).toEqual([
      upTo(20).filter((id) => id % 2),
      upTo(20).filter((id) => id % 2 === 0)
    ])
    // The enclos in the band builds at once, the other one calms.
    const r = waveStep(w, picks, pens(2), NOW)
    expect(r.wave.groups?.map((g) => g.phase)).toEqual(['calm', 'build'])
    expect(r.moves.filter((m) => m.to !== null)).toHaveLength(20)
  })

  it('mounts with only amour left are not held behind an endurance bar', () => {
    const picks = upTo(20).map((id) =>
      id % 2
        ? mount(id, 100, { stats: { endurance: MAX, maturite: MAX, amour: 0, serenity: 100 } })
        : mount(id, 100)
    )
    const r = waveStep(waveFrom(picks, pens(2), NOW), picks, pens(2), NOW)
    expect(r.wave.groups?.map((g) => g.phase).sort()).toEqual(['calm', 'love'])
  })

  it('without refill, all the picks go in, evenly over every free enclos', () => {
    const w = waveFrom(
      upTo(32).map((id) => mount(id, -300)),
      pens(5),
      NOW
    )
    expect(groupsOf(w).map((g) => g.length)).toEqual([7, 7, 6, 6, 6])
  })

  const running = (at = NOW): Wave => {
    const members = upTo(20).map((id) => mount(id, -300))
    const w = waveFrom(members, pens(2), at)
    return { ...w, groups: w.groups!.map((g, i) => ({ ...g, phase: i ? 'love' : 'done' })) }
  }

  it('an enclos that finishes takes the first ten picks, whatever their serenity', () => {
    const picks = upTo(20, 101).map((id) => mount(id, id % 2 ? -300 : 4500))
    const w = waveFill(running(), picks, pens(2), NOW, { more: true })
    expect(w.groups?.[0]).toMatchObject({ enclosId: 1, phase: 'calm' })
    expect(groupsOf(w)[0]).toEqual(upTo(10, 101))
    expect(raisingIds(w).has(1)).toBe(false)
  })

  it('an enclos short of mounts waits for more, then starts with eight, never with two', () => {
    const picks = (n: number) => upTo(n, 101).map((id) => mount(id, -300))
    const fill = (n: number, later: number) =>
      groupsOf(waveFill(running(), picks(n), pens(2), NOW + later, { more: true }))[0]!.length
    const before = 10 // the ten mounts that just came out of it
    expect(fill(10, 0)).toBe(10)
    expect(waveFill(running(), picks(9), pens(2), NOW, { more: true })).toEqual(running())
    expect(fill(9, GROUP_WAIT_MS)).toBe(9)
    expect(fill(2, 5 * GROUP_WAIT_MS)).toBe(before)
  })
})

describe('one enclos does not wait for the others', () => {
  const released = (rate: (enclosId: number, t: number) => number) => {
    const engine = new WaveEngine({ held: true })
    const r = simulate(engine, {
      seed: 3,
      ms: 12 * HOUR,
      herd: 50,
      rate,
      until: () => engine.wave?.phase === 'done'
    })
    return upTo(5).map((e) => r.raised.filter((x) => x.enclosId === e).at(-1)!.at)
  }

  it('an enclos at rate 20 delays only itself', () => {
    const normal = released(() => 30)
    const slowed = released((e) => (e === 3 ? 20 : 30))
    for (const i of [0, 1, 3, 4]) expect(slowed[i]! - normal[i]!).toBeLessThan(3 * 60_000)
    expect(slowed[2]! - normal[2]!).toBeGreaterThan(100 * 60_000)
  })

  it('gives its mounts back while the others go on', () => {
    const stats = { endurance: MAX, maturite: MAX, amour: MAX, serenity: 300 }
    const ms = [
      mount(1, 0, { stats, enclosId: 1 }),
      mount(2, 0, { stats: { ...stats, amour: 9000 }, enclosId: 2 })
    ]
    const enclos = pens(2).map((e) => ({ ...e, focus: ['amour', 'xp'] as FuelKey[] }))
    const w: Wave = { phase: 'love', phaseAt: 0, startedAt: 0, mountIds: [1, 2] }
    const r = waveStep(w, ms, enclos, NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'wave done' }])
    expect(r.focus).toEqual([{ enclosId: 1, bars: [] }])
    expect(r.wave).toMatchObject({ phase: 'love', releasedAt: NOW })
    expect([...raisingIds(r.wave)]).toEqual([2])
  })
})

describe('a wave stored with one phase for all its enclos', () => {
  // The herd as the engine of before 2026-12-22 left it in each phase, 24 mounts in 3 enclos.
  const at: Record<
    Exclude<WavePhase, 'done'>,
    { bars: FuelKey[]; ride: (i: number) => [number | null, Partial<Ride['s']>] }
  > = {
    // Some came out at −1 and wait in the étable, one enclos still brings its mounts down.
    calm: {
      bars: ['serenityMinus', 'xp'],
      ride: (i) => (i < 8 ? [1, { serenity: 500 + i * 100 }] : [null, { serenity: -40 * i }])
    },
    build: {
      bars: ['endurance', 'maturite'],
      ride: (i) => [
        (i % 3) + 1,
        { endurance: 9000 + (i % 3) * 2000, maturite: 9000, serenity: -50 * i - 1 }
      ]
    },
    warm: {
      bars: ['serenityPlus', 'xp'],
      ride: (i) => [(i % 3) + 1, { endurance: MAX, maturite: MAX, serenity: -30 * i }]
    },
    love: {
      bars: ['amour', 'xp'],
      ride: (i) => [
        (i % 3) + 1,
        { endurance: MAX, maturite: MAX, amour: 6000 * (i % 3), serenity: 100 + i }
      ]
    }
  }
  const stored = (phase: WavePhase, more = {}) =>
    ({
      phase,
      mountIds: upTo(24),
      startedAt: 0,
      phaseAt: 0,
      ...more
    }) as Wave

  for (const phase of ['calm', 'build', 'warm', 'love'] as const)
    it(`${phase}: goes on from there, and every mount ends féconde and out`, () => {
      const engine = new WaveEngine({ held: true })
      // `open` was a flag of the older format.
      engine.wave = stored(phase, phase === 'calm' ? { open: true } : {})
      const r = simulate(engine, {
        seed: 1,
        ms: 12 * HOUR,
        herd: 30,
        pens: 3,
        until: ({ rides }) => engine.wave?.phase === 'done' && rides.every((x) => x.at === null),
        prepare: (rides, bars) => {
          rides.slice(0, 24).forEach((ride, i) => {
            const [enclosId, s] = at[phase].ride(i)
            ride.at = ride.stored = enclosId
            Object.assign(ride.s, s)
            ride.seen = { stats: { ...ride.s }, at: 0 }
          })
          for (const p of bars.keys())
            if (rides.some((x) => x.at === p)) bars.set(p, at[phase].bars)
        }
      })
      expect(r.raised.map((x) => x.id).sort((a, b) => a - b)).toEqual(upTo(24))
      expect(r.rides.filter((x) => x.at !== null)).toEqual([])
      // Nothing it had gained was raised again: it ends sooner than from the start.
      const hours = { calm: 4.8, build: 3.7, warm: 2.3, love: 2.1 }[phase]
      expect(r.endedAt / HOUR).toBeLessThan(hours)
    })

  it('done: takes out what is left inside, and raises nothing again', () => {
    const full = { endurance: MAX, maturite: MAX, amour: MAX, serenity: 300 }
    const ms = [
      mount(1, 0, { stats: full, enclosId: 2 }),
      mount(2, 0, { sterile: true }), // crossed since
      mount(3, 0) // a clone of a member: fertile again
    ]
    const w: Wave = { phase: 'done', mountIds: [1, 2, 3], startedAt: 0, phaseAt: 0 }
    const r = waveStep(w, ms, pens(3), NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'wave done' }])
    expect(r.wave.phase).toBe('done')
  })

  it('no enclos is refilled before its first step', () => {
    const w = stored('build')
    expect(waveFill(w, [mount(90, -300)], pens(3), NOW)).toBe(w)
    expect(raisingIds(w).size).toBe(24)
  })
})

describe('refill and holds over a day', () => {
  it('held: no enclos takes new mounts, and no cross before the last one is done', () => {
    const engine = new WaveEngine({ held: true })
    let first: ReadonlySet<number> | undefined
    const crossed: string[] = []
    const entered = new Set<number>()
    const r = simulate(engine, {
      seed: 5,
      ms: DAY,
      slow: 1,
      failures: 0.02,
      until: () => !!first && engine.wave?.phase === 'done',
      onCommand: (c) => {
        first ??= new Set(engine.wave!.mountIds)
        if (c.kind === 'breed' || c.kind === 'clone') crossed.push(c.kind)
        if (c.kind === 'move' && c.to !== null) entered.add(c.id)
      }
    })
    expect(engine.wave?.phase).toBe('done')
    expect(crossed).toEqual([])
    expect(entered).toEqual(first)
    expect(new Set(r.raised.map((x) => x.id))).toEqual(first)
    // The enclos did not finish together.
    const ends = upTo(5).map((e) => r.raised.filter((x) => x.enclosId === e).at(-1)!.at)
    expect(Math.max(...ends) - Math.min(...ends)).toBeGreaterThan(10 * 60_000)
  })

  it('not held: enclos start while crosses go on, and no parent is a mount being raised', () => {
    const engine = new WaveEngine()
    const log: string[] = []
    simulate(engine, {
      seed: 5,
      ms: DAY,
      slow: 1,
      onCommand: (c) => {
        if (c.kind === 'breed' || c.kind === 'clone') {
          expect(engine.members().has(c.a) || engine.members().has(c.b)).toBe(false)
          log.push(c.kind)
        } else if (c.kind === 'move' && c.to !== null) log.push('in')
      }
    })
    const first = log.indexOf('breed')
    const last = Math.max(log.lastIndexOf('breed'), log.lastIndexOf('clone'))
    expect(log.slice(first, last).filter((x) => x === 'in').length).toBeGreaterThan(50)
    expect(log.filter((x) => x === 'breed').length).toBeGreaterThan(50)
    expect(log).toContain('clone')
  })
})

describe('the mounts calm takes out', () => {
  it.each(upTo(6))('seed %i: go back into their own enclos, all of them and no other', (seed) => {
    const engine = new WaveEngine()
    const own = new Map<number, ReadonlyArray<number>>() // enclos → the mounts it was given
    const takenOut = new Map<number, number>() // mount → the enclos calm took it out of
    let back = 0
    let checked = 0
    simulate(engine, {
      seed,
      pens: 4,
      herd: 60,
      ms: DAY / 2,
      failures: 0.05,
      onCommand: (c) => {
        if (c.kind !== 'move') return
        const g = engine.wave?.groups?.find((x) => x.phase !== 'done' && x.mountIds.includes(c.id))
        if (c.to === null) {
          if (g?.phase === 'calm') takenOut.set(c.id, c.from!)
          return
        }
        expect(g?.enclosId).toBe(c.to)
        if (!takenOut.has(c.id)) return
        expect(c.to).toBe(takenOut.get(c.id))
        takenOut.delete(c.id)
        back++
      },
      until: ({ rides }) => {
        for (const g of engine.wave?.groups ?? []) {
          if (g.phase === 'done') {
            own.delete(g.enclosId)
            continue
          }
          const ids = own.get(g.enclosId) ?? g.mountIds
          own.set(g.enclosId, ids)
          expect(g.mountIds).toEqual(ids)
          if (g.phase !== 'warm' && g.phase !== 'love') continue
          const inside = rides.filter((r) => r.at === g.enclosId).map((r) => r.id)
          expect(inside.sort((x, y) => x - y)).toEqual([...ids].sort((x, y) => x - y))
          checked++
        }
        return false
      }
    })
    expect(back).toBeGreaterThan(20)
    expect(checked).toBeGreaterThan(20)
  }, 20_000)
})

describe('no deadlock', () => {
  // Any herd, any number of enclos, commands that fail, enclos at rate 20, held or not.
  const cases = upTo(24).map((seed) => {
    const r = rng(seed * 7919)
    return {
      seed,
      held: seed % 2 === 0,
      pens: 1 + Math.floor(r() * 5),
      herd: 12 + Math.floor(r() * 90)
    }
  })
  it.each(cases)('seed $seed: $herd mounts, $pens enclos, held $held', (c) => {
    const engine = new WaveEngine({ held: c.held })
    const since = new Map<number, number>()
    let longest = 0
    const r = simulate(engine, {
      ...c,
      ms: 1.5 * DAY,
      slow: 1,
      failures: 0.05,
      until: ({ now }) => {
        const members = engine.members()
        for (const id of since.keys()) if (!members.has(id)) since.delete(id)
        for (const id of members) {
          if (!since.has(id)) since.set(id, now)
          longest = Math.max(longest, now - since.get(id)!)
        }
        return engine.complete
      }
    })
    expect(engine.complete).toBe(false)
    // 111 + 111 min at the least; every mount taken in ends féconde well within 8 h.
    expect(longest).toBeLessThan(8 * HOUR)
    expect(r.raised.length).toBeGreaterThan(Math.min(c.herd, c.pens * 10) * 2)
  })
})

describe('cycleShares', () => {
  it('is the same whatever the step when every bar has it', () => {
    const { endurance, amour, xp } = cycleShares(everyBarAt(3))
    expect([endurance, amour, xp].map((n) => Math.round(n * 249))).toEqual([113, 113, 136])
    expect(cycleShares(everyBarAt(2)).xp).toBeCloseTo(xp)
  })

  it('waits for the slower bar of a phase, and never for XP', () => {
    const shares = cycleShares([2, 2, 2, 3, 2, 2])
    expect(shares).toEqual(cycleShares(everyBarAt(2)))
    expect(cycleShares([2, 2, 2, 2, 2, 4])).toEqual(shares)
    expect(cycleShares([2, 2, 2, 2, 4, 2]).amour).toBeLessThan(shares.amour)
  })
})

describe('waveEta', () => {
  it('measures the pace once there is enough of it, else says what is usual', () => {
    const min = 60_000
    const early = waveEta('love', NOW, [{ at: NOW, left: 20000 }], NOW + min)
    expect(early).toEqual({
      phaseMs: PHASE_MS_AT_STEP_3.love - min,
      waveMs: PHASE_MS_AT_STEP_3.love - min,
      measured: false
    })
    const samples = [
      { at: NOW, left: 20000 },
      { at: NOW + 10 * min, left: 15000 }
    ]
    const eta = waveEta('build', NOW, samples, NOW + 10 * min)
    expect(eta.phaseMs).toBe(30 * min)
    expect(eta.waveMs).toBe(30 * min + PHASE_MS_AT_STEP_3.warm + PHASE_MS_AT_STEP_3.love)
    expect(eta.measured).toBe(true)
  })

  it('takes the usual lengths half as long again when the bars drain 20 per tick, not 30', () => {
    const min = 60_000
    expect(waveEta('build', NOW, [], NOW + 10 * min).phaseMs).toBe(103 * min)
    expect(waveEta('build', NOW, [], NOW + 10 * min, 20)).toEqual({
      phaseMs: 159.5 * min,
      waveMs: (159.5 + 12 + 169.5) * min,
      measured: false
    })
    const samples = [
      { at: NOW, left: 20000 },
      { at: NOW + 10 * min, left: 15000 }
    ]
    expect(waveEta('build', NOW, samples, NOW + 10 * min, 20)).toEqual({
      phaseMs: 30 * min,
      waveMs: (30 + 12 + 169.5) * min,
      measured: true
    })
  })
})
