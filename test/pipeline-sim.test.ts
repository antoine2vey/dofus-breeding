import { describe, expect, it } from 'vitest'
import type { FuelKey } from '../packages/core/src/live.js'
import {
  type Wave,
  type WaveEnclos,
  type WaveMount,
  type WavePhase,
  waveFrom,
  waveStep
} from '../packages/core/src/pipeline.js'

// A small game: 10 s ticks, every checked bar moves its stat 30 a tick inside the client's serenity
// windows (endurance −5000..−1, maturité strictly inside −2000..+2000, as seen live at −2000;
// amour above 0), serenity clamped to ±5000, stats to 20000. The engine only sees a mount through
// a read, which comes once a minute (every 6 ticks), like the companion's survey during a wave.
const TICK = 10_000
const RATE = 30
const MAX = 20000

interface Ride {
  id: number
  enclosId: number | null
  s: { endurance: number; maturite: number; amour: number; serenity: number }
  seen: { stats: WaveMount['stats']; at: number }
}

function tickGame(rides: Ride[], focus: Map<number, ReadonlyArray<FuelKey>>) {
  for (const r of rides) {
    if (r.enclosId === null) continue
    const s = r.s
    for (const bar of focus.get(r.enclosId) ?? []) {
      if (bar === 'serenityMinus') s.serenity = Math.max(-5000, s.serenity - RATE)
      if (bar === 'serenityPlus') s.serenity = Math.min(5000, s.serenity + RATE)
      if (bar === 'endurance' && s.serenity >= -5000 && s.serenity <= -1)
        s.endurance = Math.min(MAX, s.endurance + RATE)
      if (bar === 'maturite' && s.serenity > -2000 && s.serenity < 2000)
        s.maturite = Math.min(MAX, s.maturite + RATE)
      if (bar === 'amour' && s.serenity > 0) s.amour = Math.min(MAX, s.amour + RATE)
    }
  }
}

function run(start: Array<Ride['s']>, pens = 4) {
  let now = 1_000_000
  const rides: Ride[] = start.map((s, i) => ({
    id: i + 1,
    enclosId: null,
    s: { ...s },
    seen: { stats: { ...s }, at: now }
  }))
  const enclos = new Map<number, ReadonlyArray<FuelKey>>(
    Array.from({ length: pens }, (_, i) => [i + 1, []])
  )
  const view = (): WaveMount[] =>
    rides.map((r) => ({
      id: r.id,
      name: `m${r.id}`,
      linked: true,
      enclosId: r.enclosId,
      stats: r.seen.stats,
      syncedAt: r.seen.at
    }))
  const pensView = (): WaveEnclos[] =>
    [...enclos].map(([id, focus]) => ({ id, bound: true, focus }))

  let wave: Wave = waveFrom(view(), pensView(), now)
  const phases: WavePhase[] = [wave.phase]
  let moves = 0
  for (let t = 0; t < 20_000 && wave.phase !== 'done'; t++) {
    tickGame(rides, enclos)
    now += TICK
    if (t % 6 === 0) for (const r of rides) r.seen = { stats: { ...r.s }, at: now }
    const step = waveStep(wave, view(), pensView(), now)
    for (const m of step.moves) rides.find((r) => r.id === m.id)!.enclosId = m.to
    moves += step.moves.length
    for (const f of step.focus) enclos.set(f.enclosId, f.bars)
    if (step.wave.phase !== wave.phase) phases.push(step.wave.phase)
    wave = step.wave
  }
  // The final step's withdrawals.
  const last = waveStep(wave, view(), pensView(), now)
  for (const m of last.moves) rides.find((r) => r.id === m.id)!.enclosId = m.to
  for (const f of last.focus) enclos.set(f.enclosId, f.bars)
  moves += last.moves.length
  return { wave, rides, enclos, phases, moves, hours: (now - 1_000_000) / 3_600_000 }
}

describe('pipeline — a whole wave against a simulated game', () => {
  it('takes mixed mounts through calm → build → warm → love to féconde, and lets go of the enclos', () => {
    const z = { endurance: 0, maturite: 0, amour: 0 }
    const start = [
      ...Array.from({ length: 30 }, (_, i) => ({ ...z, serenity: -90 + i * 4 })), // near 0, like the live wave
      { ...z, serenity: -4910 }, // ad-m-a-a
      { ...z, serenity: -4217 },
      { ...z, serenity: -2000 }, // right on maturité's edge
      { ...z, serenity: 3000 },
      { endurance: MAX, maturite: MAX, amour: 0, serenity: -800 }, // only amour left
      { endurance: MAX, maturite: 12000, amour: 0, serenity: 1800 }, // maturité only, high serenity
      { endurance: 500, maturite: MAX, amour: 0, serenity: -4999 }, // endurance only
      { ...z, serenity: 0 },
      { ...z, serenity: -100 },
      { ...z, serenity: 100 }
    ]
    const r = run(start)

    expect(r.wave.phase).toBe('done')
    expect(r.phases).toEqual(['calm', 'build', 'warm', 'love', 'done'])
    for (const ride of r.rides) {
      expect(ride.s.endurance).toBe(MAX)
      expect(ride.s.maturite).toBe(MAX)
      expect(ride.s.amour).toBe(MAX)
      expect(ride.s.serenity).toBeGreaterThan(0)
      expect(ride.enclosId).toBeNull() // withdrawn when the wave is done
    }
    expect([...r.enclos.values()].every((bars) => bars.length === 0)).toBe(true)
    // After calm nobody moves until the end: 2 moves a mount (in for build, out at done), plus the
    // calm round (in, out) and serenity corrections.
    expect(r.moves).toBeLessThanOrEqual(start.length * 4 + 10)
    expect(r.hours).toBeLessThan(12)
  })

  it('more mounts than slots: the phase fills freed slots and still finishes for everyone', () => {
    const start = Array.from({ length: 40 }, (_, i) => ({
      endurance: 0,
      maturite: 0,
      amour: 0,
      serenity: 300 - i * 150
    }))
    const r = run(start, 2) // 20 slots for 40 mounts
    expect(r.wave.phase).toBe('done')
    expect(r.wave.mountIds).toHaveLength(20) // a wave takes one mount per slot
    for (const ride of r.rides.filter((x) => r.wave.mountIds.includes(x.id)))
      expect(ride.s.amour).toBe(MAX)
  })
})
