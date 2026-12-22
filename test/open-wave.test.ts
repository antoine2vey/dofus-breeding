import {
  type CycleInput,
  closeWave,
  cycleNext,
  PHASE_USUAL_MS,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  waveEta,
  waveFrom,
  waveJoin,
  waveReserve,
  waveStep
} from '@dd/core'
import { describe, expect, it } from 'vitest'

const NOW = 1_800_000_000_000
const mount = (id: number, over: Partial<WaveMount> = {}): WaveMount => ({
  id,
  name: `m${id}`,
  linked: true,
  enclosId: null,
  stats: { endurance: 0, maturite: 0, amour: 0, serenity: 500 },
  syncedAt: NOW,
  ...over
})
const pens = (n: number): WaveEnclos[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, bound: true, focus: [] }))
const many = (n: number, from = 1) => Array.from({ length: n }, (_, i) => mount(from + i))
const calm = { endurance: 0, maturite: 0, amour: 0, serenity: -200 }

describe('open wave', () => {
  it('keeps room for what the crosses and clonings left will bring', () => {
    expect(waveReserve(12, 12)).toBe(27)
    const w = waveFrom(many(50), pens(5), NOW, 27)
    expect(w.open).toBe(true)
    expect(w.mountIds).toHaveLength(23)
    // a wave started the usual way is never open
    expect(waveFrom(many(50), pens(5), NOW)).not.toHaveProperty('open')
  })

  it('takes the newcomers as the reserve shrinks, never one twice, never past the slots', () => {
    const w = waveFrom(many(5), pens(1), NOW, 5)
    const j = waveJoin(w, many(20), pens(1), 2)
    expect(j.mountIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(waveJoin(j, many(20), pens(1), 0).mountIds).toHaveLength(10)
    expect(waveJoin(j, many(20), pens(1), 6)).toBe(j) // no room: unchanged
  })

  it('takes nobody once closed or past calm', () => {
    const w = waveFrom(many(2), pens(1), NOW, 0)
    expect(waveJoin(closeWave(w), many(9), pens(1), 0).mountIds).toHaveLength(2)
    const past: Wave = { ...w, phase: 'build' }
    expect(waveJoin(past, many(9), pens(1), 0)).toBe(past)
  })

  it('stays in calm while open, and moves on in the step after it closes', () => {
    const done = [mount(1, { stats: calm }), mount(2, { stats: calm })]
    const w: Wave = { phase: 'calm', open: true, mountIds: [1, 2], startedAt: NOW, phaseAt: NOW }
    expect(waveStep(w, done, pens(1), NOW).wave.phase).toBe('calm')
    expect(waveStep(closeWave(w), done, pens(1), NOW).wave.phase).toBe('build')
  })
})

describe('waveEta', () => {
  it('measures the pace once there is enough of it, else says what is usual', () => {
    const min = 60_000
    const early = waveEta('love', NOW, [{ at: NOW, left: 20000 }], NOW + min)
    expect(early).toEqual({
      phaseMs: PHASE_USUAL_MS.love - min,
      waveMs: PHASE_USUAL_MS.love - min,
      measured: false
    })
    const samples = [
      { at: NOW, left: 20000 },
      { at: NOW + 10 * min, left: 15000 }
    ]
    const eta = waveEta('build', NOW, samples, NOW + 10 * min)
    expect(eta.phaseMs).toBe(30 * min)
    expect(eta.waveMs).toBe(30 * min + PHASE_USUAL_MS.warm + PHASE_USUAL_MS.love)
    expect(eta.measured).toBe(true)
  })
})

describe('cycleNext with overlap', () => {
  const base: CycleInput = {
    wave: null,
    waveMembersOut: true,
    breedingOn: false,
    cloningOn: false,
    openCommands: 0,
    canBreed: true,
    canClone: true,
    toRaise: 9,
    overlap: true
  }
  const open: Wave = { phase: 'calm', open: true, mountIds: [1], startedAt: 0, phaseAt: 0 }

  it('fills the enclos first, then breeds and clones beside them, then closes the wave', () => {
    expect(cycleNext(base)).toEqual({ kind: 'start', step: 'raise', open: true })
    const during = { ...base, wave: open, waveMembersOut: false, openCommands: 4 }
    expect(cycleNext(during)).toEqual({ kind: 'start', step: 'breed' })
    expect(cycleNext({ ...during, breedingOn: true }).kind).toBe('wait')
    expect(cycleNext({ ...during, canBreed: false })).toEqual({ kind: 'start', step: 'clone' })
    expect(cycleNext({ ...during, canBreed: false, canClone: false }).kind).toBe('close')
  })

  it('closes a wave left open too long, even with a run under way', () => {
    expect(cycleNext({ ...base, wave: open, breedingOn: true, openTooLong: true }).kind).toBe(
      'close'
    )
  })

  it('goes one step after the other without overlap, or with nothing ready to raise', () => {
    expect(cycleNext({ ...base, overlap: false })).toEqual({ kind: 'start', step: 'breed' })
    expect(cycleNext({ ...base, toRaise: 0 })).toEqual({ kind: 'start', step: 'breed' })
  })
})
