import { describe, expect, it } from 'vitest'
import {
  barsFor,
  needsPhase,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  waveFrom,
  waveStep
} from '../packages/core/src/pipeline.js'

const NOW = 1_000_000_000
const M = 20000
const mount = (id: number, stats: Partial<WaveMount['stats']>, enclosId: number | null = null, over: Partial<WaveMount> = {}): WaveMount => ({
  id,
  name: `m${id}`,
  linked: true,
  enclosId,
  stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0, ...stats },
  syncedAt: NOW,
  ...over
})
const pens = (n = 4, focus: WaveEnclos['focus'] = []): WaveEnclos[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, bound: true, focus }))
const wave = (phase: Wave['phase'], ids: number[]): Wave => ({ phase, mountIds: ids, startedAt: 0, phaseAt: 0 })

describe('pipeline — what each phase needs', () => {
  it('calm brings serenity into [−1500, −100] only for mounts still needing endurance or maturité', () => {
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: 0 })).toBe(true)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -100 })).toBe(false)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -1400 })).toBe(false)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -2000 })).toBe(true) // maturité's edge
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -4277 })).toBe(true)
    expect(needsPhase('calm', { endurance: M, maturite: M, amour: 0, serenity: 500 })).toBe(false)
  })
  it('warm wants serenity at +100 or more, and only while amour is short', () => {
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: -300 })).toBe(true)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: 100 })).toBe(false)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: M, serenity: -300 })).toBe(false)
  })
})

describe('pipeline — a wave', () => {
  it('takes linked picks that still need something, one per slot', () => {
    const picks = [mount(1, {}), mount(2, { endurance: M, maturite: M, amour: M }), mount(3, {}, null, { linked: false }), mount(4, {})]
    expect(waveFrom(picks, pens(1), NOW).mountIds).toEqual([1, 4])
  })

  it('calm: down-movers go to a Slapper enclos, too-low ones to a Patter enclos', () => {
    const ms = [mount(1, { serenity: 300 }), mount(2, { serenity: -4277 }), mount(3, { serenity: 50 })]
    const r = waveStep(wave('calm', [1, 2, 3]), ms, pens(), NOW)
    const to = Object.fromEntries(r.moves.map((m) => [m.id, m.to]))
    expect(to[1]).toBe(to[3])
    expect(to[2]).not.toBe(to[1])
    const barsOf = Object.fromEntries(r.focus.map((f) => [f.enclosId, f.bars]))
    expect(barsOf[to[1] as number]).toEqual(['serenityMinus', 'xp'])
    expect(barsOf[to[2] as number]).toEqual(['serenityPlus', 'xp'])
  })

  it('withdraws a mount once it reached the phase, and waits for the others', () => {
    const ms = [mount(1, { serenity: -150 }, 1), mount(2, { serenity: 40 }, 1)]
    const r = waveStep(wave('calm', [1, 2]), ms, pens(4, ['serenityMinus', 'xp']), NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'calm reached' }])
    expect(r.wave.phase).toBe('calm')
    expect(r.waiting).toMatch(/1 mount/)
  })

  it('never withdraws on a stale read', () => {
    const ms = [mount(1, { serenity: -150 }, 1, { syncedAt: NOW - 10 * 60_000 })]
    const r = waveStep(wave('calm', [1]), ms, pens(4, ['serenityMinus', 'xp']), NOW)
    expect(r.moves).toEqual([])
    expect(r.wave.phase).toBe('calm')
  })

  it('moves to build once everyone is calm and in the étable, with endurance + maturité', () => {
    const ms = [mount(1, { serenity: -150 }), mount(2, { serenity: -400 })]
    const r = waveStep(wave('calm', [1, 2]), ms, pens(), NOW)
    expect(r.wave.phase).toBe('build')
    expect(r.moves.map((m) => m.to)).toEqual([1, 1])
    expect(r.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['endurance', 'maturite'])
  })

  it('skips phases nobody needs: maxed endurance and maturité go straight to warm', () => {
    const ms = [mount(1, { endurance: M, maturite: M, serenity: -500 })]
    const r = waveStep(wave('calm', [1]), ms, pens(), NOW)
    expect(r.wave.phase).toBe('warm')
    expect(r.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['serenityPlus', 'xp'])
  })

  it('love: amour + XP; a full mount waits in place, and everyone comes out when the wave is done', () => {
    const inLove = waveStep(wave('love', [1]), [mount(1, { endurance: M, maturite: M, serenity: 300 })], pens(), NOW)
    expect(inLove.moves).toEqual([{ id: 1, to: 1, why: 'love' }])
    expect(inLove.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['amour', 'xp'])

    const full = mount(1, { endurance: M, maturite: M, amour: M, serenity: 300 }, 1)
    const half = mount(2, { endurance: M, maturite: M, amour: 9000, serenity: 300 }, 1)
    const waiting = waveStep(wave('love', [1, 2]), [full, half], pens(4, ['amour', 'xp']), NOW)
    expect(waiting.moves).toEqual([])
    expect(waiting.wave.phase).toBe('love')

    const done = waveStep(wave('love', [1, 2]), [full, { ...half, stats: full.stats }], pens(4, ['amour', 'xp']), NOW)
    expect(done.wave.phase).toBe('done')
    expect(done.moves).toEqual([
      { id: 1, to: null, why: 'wave done' },
      { id: 2, to: null, why: 'wave done' }
    ])
    expect(done.focus.every((f) => f.bars.length === 0)).toBe(true)
  })

  it('build → warm → love in place: no withdrawal, only the bars change', () => {
    const maxed = (id: number, serenity: number, amour = 0) => mount(id, { endurance: M, maturite: M, amour, serenity }, 1)
    const half = mount(2, { endurance: 9000, maturite: M, serenity: -400 }, 1)
    // One maxed, one not: both stay, the enclos keeps endurance + maturité.
    const b = waveStep(wave('build', [1, 2]), [maxed(1, -400), half], pens(1, ['endurance', 'maturite']), NOW)
    expect(b.moves).toEqual([])
    expect(b.focus).toEqual([])
    // Both maxed: warm starts where they stand, with serenity+.
    const w = waveStep(wave('build', [1, 2]), [maxed(1, -400), maxed(2, -400)], pens(1, ['endurance', 'maturite']), NOW)
    expect(w.wave.phase).toBe('warm')
    expect(w.moves).toEqual([])
    expect(w.focus).toEqual([{ enclosId: 1, bars: ['serenityPlus', 'xp'] }])
    // Both warm: love, same enclos, amour + XP.
    const l = waveStep(w.wave, [maxed(1, 300), maxed(2, 150)], pens(1, ['serenityPlus', 'xp']), NOW)
    expect(l.wave.phase).toBe('love')
    expect(l.moves).toEqual([])
    expect(l.focus).toEqual([{ enclosId: 1, bars: ['amour', 'xp'] }])
  })

  it('a running wave owns the bound enclos: other mounts are withdrawn', () => {
    const ms = [mount(1, { serenity: 300 }), mount(9, {}, 2)]
    const r = waveStep(wave('calm', [1]), ms, pens(), NOW)
    expect(r.moves).toContainEqual({ id: 9, to: null, why: 'not in the wave' })
  })

  it('fills at most 10 per enclos and keeps the rest waiting in the étable', () => {
    const ms = Array.from({ length: 45 }, (_, i) => mount(i + 1, { serenity: 300 }))
    const r = waveStep(wave('calm', ms.map((m) => m.id)), ms, pens(), NOW)
    expect(r.moves).toHaveLength(40)
    for (const id of [1, 2, 3, 4]) expect(r.moves.filter((m) => m.to === id)).toHaveLength(10)
  })

  it('build: a mount whose serenity sits outside its window gets the bar that brings it back', () => {
    expect(barsFor('build', { endurance: 140, maturite: 60, amour: 0, serenity: -2000 })).toEqual(['serenityPlus', 'xp'])
    expect(barsFor('build', { endurance: 500, maturite: 500, amour: 0, serenity: 40 })).toEqual(['serenityMinus', 'xp'])
    expect(barsFor('build', { endurance: 20000, maturite: 500, amour: 0, serenity: 40 })).toEqual(['endurance', 'maturite'])
    expect(barsFor('love', { endurance: 20000, maturite: 20000, amour: 0, serenity: -5 })).toEqual(['serenityPlus', 'xp'])

    // In an enclos of build mounts it comes out, then takes a free enclos with the Patter.
    const stuck = mount(1, { endurance: 140, maturite: 60, serenity: -2000 }, 1)
    const others = [2, 3].map((id) => mount(id, { serenity: -500 }, 1))
    const r = waveStep(wave('build', [1, 2, 3]), [stuck, ...others], pens(2, ['endurance', 'maturite']), NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'wrong bars for it' }])
    const next = waveStep(wave('build', [1, 2, 3]), [{ ...stuck, enclosId: null }, ...others], pens(2, ['endurance', 'maturite']), NOW)
    expect(next.moves).toEqual([{ id: 1, to: 2, why: 'build' }])
    expect(next.focus).toContainEqual({ enclosId: 2, bars: ['serenityPlus', 'xp'] })
  })
})
