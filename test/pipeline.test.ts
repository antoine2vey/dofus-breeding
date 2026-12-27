import { describe, expect, it } from 'vitest'
import {
  needsPhase,
  type Wave,
  type WaveEnclos,
  type WaveMount,
  waveFrom,
  waveStep
} from '../packages/core/src/pipeline.js'

const NOW = 1_000_000_000
const M = 20000
const mount = (
  id: number,
  stats: Partial<WaveMount['stats']>,
  enclosId: number | null = null,
  over: Partial<WaveMount> = {}
): WaveMount => ({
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
const wave = (phase: Wave['phase'], ids: number[]): Wave => ({
  phase,
  mountIds: ids,
  startedAt: 0,
  phaseAt: 0
})

describe('pipeline — what each phase needs', () => {
  it('calm brings serenity into [−100, −1] only for mounts still needing endurance or maturité', () => {
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: 0 })).toBe(true)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -1 })).toBe(false)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -100 })).toBe(false)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -300 })).toBe(false) // an overshoot
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -1400 })).toBe(true)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -2000 })).toBe(true)
    expect(needsPhase('calm', { endurance: 0, maturite: 0, amour: 0, serenity: -4277 })).toBe(true)
    expect(needsPhase('calm', { endurance: M, maturite: M, amour: 0, serenity: 500 })).toBe(false)
  })
  it('warm wants serenity at +1 or more, and only while amour is short', () => {
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: -300 })).toBe(true)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: 0 })).toBe(true)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: 1 })).toBe(false)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: 0, serenity: 100 })).toBe(false)
    expect(needsPhase('warm', { endurance: M, maturite: M, amour: M, serenity: -300 })).toBe(false)
  })
})

describe('pipeline — a wave', () => {
  it('takes linked picks that still need something, one per slot', () => {
    const picks = [
      mount(1, {}),
      mount(2, { endurance: M, maturite: M, amour: M }),
      mount(3, {}, null, { linked: false }),
      mount(4, {})
    ]
    expect(waveFrom(picks, pens(1), NOW).mountIds).toEqual([1, 4])
  })

  it('calm: down-movers go to a Slapper enclos, too-low ones to a Patter enclos', () => {
    const ms = [
      mount(1, { serenity: 300 }),
      mount(2, { serenity: -4277 }),
      mount(3, { serenity: 50 })
    ]
    const r = waveStep(wave('calm', [1, 2, 3]), ms, pens(), NOW)
    const to = Object.fromEntries(r.moves.map((m) => [m.id, m.to]))
    expect(new Set([to[1], to[2], to[3]]).size).toBe(3) // spread over the enclos
    const barsOf = Object.fromEntries(r.focus.map((f) => [f.enclosId, f.bars]))
    expect(barsOf[to[1] as number]).toEqual(['serenityMinus', 'xp'])
    expect(barsOf[to[3] as number]).toEqual(['serenityMinus', 'xp'])
    expect(barsOf[to[2] as number]).toEqual(['serenityPlus', 'xp'])
  })

  it('withdraws a mount the bar would push out of the band, and waits for the others', () => {
    const ms = [mount(1, { serenity: -150 }, 1), mount(2, { serenity: 1400 }, 1)]
    const r = waveStep(wave('calm', [1, 2]), ms, pens(4, ['serenityMinus', 'xp']), NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'calm reached' }])
    expect(r.wave.phase).toBe('calm')
    expect(r.waits).toEqual([{ enclosId: 1, why: '1 monture(s) encore en calme' }])
  })

  it('takes each mount out as it reaches the band, and all go back in together for build', () => {
    const step = (ms: WaveMount[], bars: WaveEnclos['focus']) =>
      waveStep(
        wave(
          'calm',
          ms.map((m) => m.id)
        ),
        ms,
        pens(1, bars),
        NOW
      )
    const DOWN = ['serenityMinus', 'xp'] as const
    const UP = ['serenityPlus', 'xp'] as const
    const out = { id: 1, to: null, why: 'calm reached' }
    // However little is left for the last one.
    const last = mount(9, { serenity: 40 }, 1)
    expect(step([mount(1, { serenity: -30 }, 1), last], DOWN).moves).toEqual([out])
    expect(step([mount(1, { serenity: -30 }), last], DOWN).moves).toEqual([])
    // Coming up the same: out from −100 on, not before.
    const low = mount(9, { serenity: -900 }, 1)
    expect(step([mount(1, { serenity: -100 }, 1), low], UP).moves).toEqual([out])
    expect(step([mount(1, { serenity: -101 }, 1), low], UP).moves).toEqual([])
    const r = step([mount(1, { serenity: -30 }), mount(9, { serenity: -20 }, 1)], DOWN)
    expect(r.wave.phase).toBe('build')
    expect(r.moves).toEqual([{ id: 1, to: 1, why: 'build' }])
  })

  it('down first, then up: the low ones wait in the étable while the bar goes down', () => {
    const high = mount(1, { serenity: 500 })
    const low = mount(2, { serenity: -1400 })
    const first = waveStep(wave('calm', [1, 2]), [high, low], pens(1), NOW)
    expect(first.moves).toEqual([{ id: 1, to: 1, why: 'calm' }])
    expect(first.focus).toEqual([{ enclosId: 1, bars: ['serenityMinus', 'xp'] }])
    const calm = mount(1, { serenity: -40 }, 1)
    const then = waveStep(first.wave, [calm, low], pens(1, ['serenityMinus', 'xp']), NOW)
    expect(then.moves).toEqual([
      { id: 1, to: null, why: 'calm reached' },
      { id: 2, to: 1, why: 'calm' }
    ])
    expect(then.focus).toEqual([{ enclosId: 1, bars: ['serenityPlus', 'xp'] }])
  })

  it('an overshoot of a read or two under the band does not start the bar up', () => {
    const at = (serenity: number) =>
      waveStep(wave('calm', [1]), [mount(1, { serenity }, 1)], pens(1), NOW).wave.phase
    expect(at(-300)).toBe('build')
    expect(at(-301)).toBe('calm')
  })

  it('a group already in build stays there, however far from 0 in the window', () => {
    const ms = [mount(1, { serenity: -1400 }, 1), mount(2, { serenity: -20 }, 1)]
    const r = waveStep(wave('build', [1, 2]), ms, pens(1, ['endurance', 'maturite']), NOW)
    expect(r.wave.phase).toBe('build')
    expect([r.moves, r.focus]).toEqual([[], []])
  })

  it('never withdraws on a stale read', () => {
    const ms = [mount(1, { serenity: -150 }, 1, { syncedAt: NOW - 10 * 60_000 })]
    const r = waveStep(wave('calm', [1]), ms, pens(4, ['serenityMinus', 'xp']), NOW)
    expect(r.moves).toEqual([])
    expect(r.wave.phase).toBe('calm')
  })

  it('moves to build once everyone is calm and in the étable, with endurance + maturité', () => {
    const ms = [mount(1, { serenity: -150 }), mount(2, { serenity: -40 })]
    const r = waveStep(wave('calm', [1, 2]), ms, pens(), NOW)
    expect(r.wave.phase).toBe('build')
    expect(r.moves.map((m) => m.to)).toEqual([1, 2])
    expect(r.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['endurance', 'maturite'])
    expect(r.focus.find((f) => f.enclosId === 2)?.bars).toEqual(['endurance', 'maturite'])
  })

  it('skips phases nobody needs: maxed endurance and maturité go straight to warm', () => {
    const ms = [mount(1, { endurance: M, maturite: M, serenity: -500 })]
    const r = waveStep(wave('calm', [1]), ms, pens(), NOW)
    expect(r.wave.phase).toBe('warm')
    expect(r.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['serenityPlus', 'xp'])
  })

  it('love: amour + XP; a full mount waits in place, and everyone comes out when the wave is done', () => {
    const inLove = waveStep(
      wave('love', [1]),
      [mount(1, { endurance: M, maturite: M, serenity: 300 })],
      pens(),
      NOW
    )
    expect(inLove.moves).toEqual([{ id: 1, to: 1, why: 'love' }])
    expect(inLove.focus.find((f) => f.enclosId === 1)?.bars).toEqual(['amour', 'xp'])

    const full = mount(1, { endurance: M, maturite: M, amour: M, serenity: 300 }, 1)
    const half = mount(2, { endurance: M, maturite: M, amour: 9000, serenity: 300 }, 1)
    const waiting = waveStep(wave('love', [1, 2]), [full, half], pens(4, ['amour', 'xp']), NOW)
    expect(waiting.moves).toEqual([])
    expect(waiting.wave.phase).toBe('love')

    const done = waveStep(
      wave('love', [1, 2]),
      [full, { ...half, stats: full.stats }],
      pens(4, ['amour', 'xp']),
      NOW
    )
    expect(done.wave.phase).toBe('done')
    expect(done.moves).toEqual([
      { id: 1, to: null, why: 'wave done' },
      { id: 2, to: null, why: 'wave done' }
    ])
    expect(done.focus.every((f) => f.bars.length === 0)).toBe(true)
  })

  it('build → warm → love in place: no withdrawal, only the bars change', () => {
    const maxed = (id: number, serenity: number, amour = 0) =>
      mount(id, { endurance: M, maturite: M, amour, serenity }, 1)
    const half = mount(2, { endurance: 9000, maturite: M, serenity: -400 }, 1)
    // One maxed, one not: both stay, the enclos keeps endurance + maturité.
    const b = waveStep(
      wave('build', [1, 2]),
      [maxed(1, -400), half],
      pens(1, ['endurance', 'maturite']),
      NOW
    )
    expect(b.moves).toEqual([])
    expect(b.focus).toEqual([])
    // Both maxed: warm starts where they stand, with serenity+.
    const w = waveStep(
      wave('build', [1, 2]),
      [maxed(1, -400), maxed(2, -400)],
      pens(1, ['endurance', 'maturite']),
      NOW
    )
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
    const r = waveStep(
      wave(
        'calm',
        ms.map((m) => m.id)
      ),
      ms,
      pens(),
      NOW
    )
    expect(r.moves).toHaveLength(40)
    for (const id of [1, 2, 3, 4]) expect(r.moves.filter((m) => m.to === id)).toHaveLength(10)
  })

  it('build: a mount whose serenity sits outside its window gets the bar that brings it back', () => {
    const barsOf = (phase: Wave['phase'], stats: Partial<WaveMount['stats']>) =>
      waveStep(wave(phase, [1]), [mount(1, stats, 1)], pens(1), NOW).focus[0]?.bars
    expect(barsOf('build', { endurance: 140, maturite: 60, serenity: -2000 })).toEqual([
      'serenityPlus',
      'xp'
    ])
    expect(barsOf('build', { endurance: 500, maturite: 500, serenity: 40 })).toEqual([
      'serenityMinus',
      'xp'
    ])
    expect(barsOf('build', { endurance: M, maturite: 500, serenity: 40 })).toEqual([
      'endurance',
      'maturite'
    ])
    expect(barsOf('love', { endurance: M, maturite: M, serenity: -5 })).toEqual([
      'serenityPlus',
      'xp'
    ])
  })
})

describe('pipeline — riders in love', () => {
  const lover = (id: number, enclosId: number | null, amour = 15000) =>
    mount(id, { endurance: M, maturite: M, amour, serenity: 500 }, enclosId)
  const feconde = (id: number) => mount(id, { endurance: M, maturite: M, amour: M, serenity: 500 })
  const LOVE = ['amour', 'xp'] as const

  it('free slots in love take riders, best first, without changing the bars', () => {
    const ms = [lover(1, 1), lover(2, 1), feconde(10), feconde(11)]
    const r = waveStep(wave('love', [1, 2]), ms, pens(1, [...LOVE]), NOW, { riders: [11, 10] })
    expect(r.moves).toEqual([
      { id: 11, to: 1, why: 'rider: XP during love' },
      { id: 10, to: 1, why: 'rider: XP during love' }
    ])
    expect(r.wave.riders).toEqual([11, 10])
    expect(r.focus).toEqual([])
  })

  it('only as many riders as there are free slots', () => {
    const members = Array.from({ length: 9 }, (_, i) => lover(i + 1, 1))
    const r = waveStep(
      wave(
        'love',
        members.map((m) => m.id)
      ),
      [...members, feconde(10), feconde(11)],
      pens(1, [...LOVE]),
      NOW,
      { riders: [10, 11] }
    )
    expect(r.moves.map((m) => m.id)).toEqual([10])
  })

  it("before love, no rider beside the members (their bars aren't for it), nor while a member waits", () => {
    const warm = waveStep(
      wave('warm', [1]),
      [mount(1, { endurance: M, maturite: M, serenity: -50 }, 1), feconde(10)],
      pens(1),
      NOW,
      { riders: [10] }
    )
    expect(warm.moves.some((m) => m.id === 10)).toBe(false)
    const members = Array.from({ length: 10 }, (_, i) => lover(i + 1, i < 9 ? 1 : null))
    const full = waveStep(
      wave(
        'love',
        members.map((m) => m.id)
      ),
      [...members, feconde(10 + 1)],
      pens(1, [...LOVE]),
      NOW,
      { riders: [11] }
    )
    expect(full.moves.some((m) => m.id === 11)).toBe(false)
  })

  it("riders go on into an empty enclos once the members' enclos are full, with XP alone", () => {
    const members = Array.from({ length: 10 }, (_, i) => lover(i + 1, 1))
    const r = waveStep(
      wave(
        'love',
        members.map((m) => m.id)
      ),
      [...members, feconde(11), feconde(12)],
      [...pens(1, [...LOVE]), { id: 2, bound: true, focus: [] }],
      NOW,
      { riders: [11, 12] }
    )
    expect(r.moves).toEqual([
      { id: 11, to: 2, why: 'rider: XP during love' },
      { id: 12, to: 2, why: 'rider: XP during love' }
    ])
    expect(r.focus).toEqual([{ enclosId: 2, bars: ['xp'] }])
  })

  it('before love there are no riders: one in an enclos comes out, none goes in', () => {
    // 2026-12-21: every enclos is the wave's and runs in step with the others (Enclos 5 too).
    const w: Wave = { ...wave('build', [1]), riders: [10] }
    const r = waveStep(
      w,
      [mount(1, { serenity: -500 }, 1), mount(10, { serenity: 0 }, 2), mount(11, { serenity: 0 })],
      [
        { id: 1, bound: true, focus: ['endurance', 'maturite'] },
        { id: 2, bound: true, focus: ['xp'] }
      ],
      NOW,
      { riders: [10, 11] }
    )
    expect(r.moves).toEqual([{ id: 10, to: null, why: 'rider: only during love' }])
    expect(r.focus).toEqual([{ enclosId: 2, bars: [] }])
  })

  it('members spread over every enclos running their bars, least filled first', () => {
    const ms = [
      ...Array.from({ length: 3 }, (_, i) => mount(i + 1, { serenity: -500 }, 1)),
      ...Array.from({ length: 4 }, (_, i) => mount(i + 4, { serenity: -500 }))
    ]
    const r = waveStep(
      wave(
        'build',
        ms.map((m) => m.id)
      ),
      ms,
      pens(3, ['endurance', 'maturite']),
      NOW
    )
    expect(r.moves.map((m) => m.to)).toEqual([2, 2, 3, 3])
  })

  it('a rider gives its slot back as soon as a member needs the room', () => {
    const members = Array.from({ length: 11 }, (_, i) =>
      mount(i + 1, { serenity: -500 }, i < 10 ? 1 : null)
    )
    const w: Wave = {
      ...wave(
        'build',
        members.map((m) => m.id)
      ),
      riders: [20]
    }
    const r = waveStep(
      w,
      [...members, mount(20, { serenity: 0 }, 2)],
      [
        { id: 1, bound: true, focus: ['endurance', 'maturite'] },
        { id: 2, bound: true, focus: ['xp'] }
      ],
      NOW
    )
    expect(r.moves).toContainEqual({ id: 11, to: 2, why: 'build' })
    expect(r.moves).toContainEqual({ id: 20, to: null, why: 'rider: only during love' })
    expect(r.focus).toEqual([{ enclosId: 2, bars: ['endurance', 'maturite'] }])
  })

  it('a rider stays during love, keeps the XP bar once its enclos is done, and leaves with the wave', () => {
    const rider = { ...feconde(10), enclosId: 2 }
    const w: Wave = { ...wave('love', [1, 2]), riders: [10] }
    // Enclos 2 is done: its member comes out at once, and the XP bar stays on for the rider while
    // enclos 1 goes on.
    const r = waveStep(w, [lover(1, 1), lover(2, 2, M), rider], pens(2, [...LOVE]), NOW)
    expect(r.moves).toEqual([{ id: 2, to: null, why: 'wave done' }])
    expect(r.focus).toEqual([{ enclosId: 2, bars: ['xp'] }])
    // Love done: members and rider all come out.
    const done = waveStep(w, [lover(1, 1, M), lover(2, 2, M), rider], pens(2, [...LOVE]), NOW)
    expect(done.wave.phase).toBe('done')
    expect(done.moves.map((m) => m.id).sort()).toEqual([1, 10, 2].sort())
    expect(done.wave.riders).toEqual([10])
    const after = waveStep(
      done.wave,
      [lover(1, null, M), lover(2, null, M), { ...rider, enclosId: null }],
      pens(2),
      NOW
    )
    expect(after.wave.riders).toBeUndefined()
  })
})

describe('pipeline — a serenity fix with every enclos on the phase bars', () => {
  // 2026-12-21: 12 build members pushed out of the band waited in the étable for good.
  const BUILD = ['endurance', 'maturite'] as const
  const builder = (id: number, enclosId: number | null, serenity = -800) =>
    mount(id, { serenity }, enclosId)

  it('is made by the group in its own enclos, while the others go on', () => {
    const ms = [
      ...Array.from({ length: 10 }, (_, i) => builder(i + 1, 1)),
      ...Array.from({ length: 4 }, (_, i) => builder(i + 11, 2)),
      builder(20, null, -2200),
      builder(21, null, -2100)
    ]
    const r = waveStep(
      wave(
        'build',
        ms.map((m) => m.id)
      ),
      ms,
      pens(2, [...BUILD]),
      NOW
    )
    // −2200 to −800 fits in the band: all six rise together, nobody comes out.
    expect(r.moves).toEqual([
      { id: 21, to: 2, why: 'calm' },
      { id: 20, to: 2, why: 'calm' }
    ])
    expect(r.focus).toEqual([{ enclosId: 2, bars: ['serenityPlus', 'xp'] }])
    expect(r.wave.groups?.map((g) => g.phase)).toEqual(['build', 'calm'])
  })

  it('takes out only the mounts it would push above the band', () => {
    const ms = [builder(1, 1, -100), builder(2, 1, -1400), builder(3, 1, -2300)]
    const r = waveStep(wave('build', [1, 2, 3]), ms, pens(1, [...BUILD]), NOW)
    expect(r.moves).toEqual([{ id: 1, to: null, why: 'calm reached' }])
    expect(r.focus).toEqual([{ enclosId: 1, bars: ['serenityPlus', 'xp'] }])
  })
})

describe('pipeline — a mount the game keeps failing to move', () => {
  it('is skipped while the rest of the wave goes on: others withdrawn, bars switched', () => {
    // 2026-12-20: one calm member (5) could not be moved; the others had overshot below −1500.
    const ms = [
      mount(1, { serenity: -3000 }, 1),
      mount(2, { serenity: -2900 }, 1),
      mount(3, { serenity: -40 }, 1),
      mount(5, { serenity: 1000 }, 2)
    ]
    const w = wave('calm', [1, 2, 3, 5])
    const r = waveStep(w, ms, pens(2, ['serenityMinus', 'xp']), NOW, { frozen: [5] })
    expect(r.moves).toEqual([{ id: 3, to: null, why: 'calm reached' }])
    const barsOf = Object.fromEntries(r.focus.map((f) => [f.enclosId, f.bars]))
    expect(barsOf[1]).toEqual(['serenityPlus', 'xp'])
    expect(r.wave.phase).toBe('calm')
  })

  it('is never placed, nor withdrawn, nor taken as a rider, and still fills its slot', () => {
    const ms = [mount(1, { serenity: 300 }), mount(2, { serenity: 300 }, 3)]
    const r = waveStep(wave('calm', [1]), ms, pens(3), NOW, { frozen: [1, 2] })
    expect(r.moves).toEqual([])
    const love = waveStep(
      wave('love', [1]),
      [mount(1, { endurance: M, maturite: M, serenity: 500 }, 1), mount(9, {})],
      pens(1, ['amour', 'xp']),
      NOW,
      { riders: [9], frozen: [9] }
    )
    expect(love.moves).toEqual([])
  })

  it('stuck in the étable, it is left behind once the others are calm', () => {
    const ms = [mount(1, { serenity: -40 }, 1), mount(2, { serenity: -900 })]
    const w: Wave = {
      ...wave('calm', [1, 2]),
      groups: [{ enclosId: 1, phase: 'calm', phaseAt: 0, mountIds: [1, 2] }]
    }
    const r = waveStep(w, ms, pens(1, ['serenityMinus', 'xp']), NOW, { frozen: [2] })
    expect(r.wave.groups).toMatchObject([{ phase: 'build', mountIds: [1] }])
    expect(r.log).toContain('enclos 1: goes on without m2')
    expect(r.focus).toEqual([{ enclosId: 1, bars: ['endurance', 'maturite'] }])
  })
})
