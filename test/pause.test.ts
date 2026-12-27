import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeOpenPaddock,
  type BridgeState,
  type Extract,
  everyBarAt,
  type FuelKey,
  GROUP_WAIT_MS,
  type Idle,
  planPause,
  planRefuel,
  type Wave,
  type WaveMount,
  type WavePhase,
  waveFillAt,
  waveIdle
} from '@dd/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPause } from '../packages/live/src/pause.js'
import { pausedUntil } from '../src/Pause.js'

const NOW = 1_800_000_000_000
const MIN = 60_000
const STEP = everyBarAt(3) // refilled at 140000 to 180000, 30 a tick
const FULL = 180_000

const paddock = (
  index: number,
  checked: number[],
  values: Record<number, number> = {}
): BridgeOpenPaddock => ({
  index,
  bars: [0, 1, 2, 3, 4, 5].map((kind) => ({ kind, value: values[kind] ?? FULL })),
  checked
})
const build = (index: number, points: number) => ({
  paddock: index,
  bars: [
    { kind: 2, points },
    { kind: 3, points }
  ]
})
const love = (index: number, points: number) => ({ paddock: index, bars: [{ kind: 4, points }] })

describe('planPause', () => {
  it('comes back when the first enclos ends its phase', () => {
    const idle = { enclos: [build(1, 18_000), love(2, 9000), build(3, 12_000)] }
    const pens = [paddock(1, [2, 3]), paddock(2, [4, 5]), paddock(3, [2, 3])]
    // 9000 points at 30 a tick of 10 s.
    expect(planPause(STEP, idle, pens, NOW)).toEqual({
      bestMs: 50 * MIN,
      ms: 50 * MIN,
      low: [],
      dry: []
    })
  })

  it('waits for the slower of endurance and maturité', () => {
    const idle = {
      enclos: [
        {
          paddock: 1,
          bars: [
            { kind: 2, points: 3000 },
            { kind: 3, points: 9000 }
          ]
        }
      ]
    }
    expect(planPause(STEP, idle, [paddock(1, [2, 3])], NOW)?.ms).toBe(50 * MIN)
  })

  it('names the bars of every enclos that would drop a step before then, XP too', () => {
    const idle = { enclos: [build(1, 18_000), love(2, 9000)] }
    const pens = [paddock(1, [2, 3], { 3: 145_000 }), paddock(2, [4, 5], { 5: 141_000 })]
    const plan = planPause(STEP, idle, pens, NOW)
    expect(plan?.bestMs).toBe(50 * MIN)
    expect(plan?.low).toEqual([
      { paddock: 1, bars: [3] },
      { paddock: 2, bars: [5] }
    ])
  })

  it('leaves a bar alone when it lasts until then, though not for its whole phase', () => {
    const idle = { enclos: [build(1, 18_000), love(2, 6000)] }
    const pens = [paddock(1, [2, 3], { 3: 150_000 }), paddock(2, [4, 5])]
    expect(planPause(STEP, idle, pens, NOW)?.low).toEqual([])
  })

  it('counts the slower steps of a bar that cannot be filled', () => {
    // 3000 at 30 a tick, then 6000 at 20.
    const plan = planPause(
      STEP,
      { enclos: [love(1, 9000)] },
      [paddock(1, [4], { 4: 143_000 })],
      NOW
    )
    expect(plan).toMatchObject({ bestMs: 50 * MIN, low: [{ paddock: 1, bars: [4] }], dry: [] })
    expect(plan!.ms / MIN).toBeCloseTo((400 * 10) / 60, 5)
  })

  it('says which enclos would run dry, the XP bar aside', () => {
    const idle = { enclos: [love(1, 9000), love(2, 9000)] }
    const pens = [paddock(1, [4, 5], { 4: 2000 }), paddock(2, [4, 5], { 5: 100 })]
    expect(planPause(STEP, idle, pens, NOW)?.dry).toEqual([1])
  })

  it('comes back earlier for something else to do', () => {
    const idle = { enclos: [love(1, 18_000)], by: NOW + 25 * MIN }
    expect(planPause(STEP, idle, [paddock(1, [4])], NOW)?.ms).toBe(25 * MIN)
  })

  it('knows nothing when an enclos was not read or its bar is off', () => {
    const idle = { enclos: [love(1, 9000), love(2, 9000)] }
    expect(planPause(STEP, idle, [paddock(1, [4])], NOW)).toBeUndefined()
    expect(planPause(STEP, idle, [paddock(1, [4]), paddock(2, [5])], NOW)).toBeUndefined()
  })
})

describe('waveIdle', () => {
  const PENS = new Map([
    [10, 1],
    [20, 2]
  ])
  const mount = (id: number, enclosId: number | null, over: Partial<WaveMount> = {}) => ({
    id,
    name: `m${id}`,
    linked: true,
    enclosId,
    stats: { endurance: 5000, maturite: 8000, amour: 0, serenity: -50 },
    syncedAt: NOW,
    ...over
  })
  const wave = (...phases: WavePhase[]): Wave => ({
    phase: 'build',
    phaseAt: 0,
    startedAt: 0,
    mountIds: [1, 2],
    groups: phases.map((phase, i) => ({
      enclosId: (i + 1) * 10,
      phase,
      phaseAt: NOW,
      mountIds: [i + 1]
    }))
  })
  const mounts = [mount(1, 10), mount(2, 20)]

  it('gives what the last mount of each enclos lacks', () => {
    expect(waveIdle(wave('build', 'love'), mounts, PENS, NOW)).toEqual([
      {
        paddock: 1,
        bars: [
          { kind: 2, points: 15_000 },
          { kind: 3, points: 12_000 }
        ]
      },
      { paddock: 2, bars: [{ kind: 4, points: 20_000 }] }
    ])
    expect(waveIdle(wave('build', 'done'), mounts, PENS, NOW)).toHaveLength(1)
  })

  it('is null while one enclos is in a short phase, or none raises', () => {
    for (const other of ['calm', 'warm'] as const)
      expect(waveIdle(wave('build', other), mounts, PENS, NOW)).toBeNull()
    expect(waveIdle(wave('done', 'done'), mounts, PENS, NOW)).toBeNull()
  })

  it('is null while a mount is elsewhere, or was not read lately', () => {
    const w = wave('build', 'love')
    expect(waveIdle(w, [mounts[0]!, mount(2, null)], PENS, NOW)).toBeNull()
    expect(waveIdle(w, mounts, PENS, NOW + 10 * MIN)).toBeNull()
  })

  it('a free enclos that has eight mounts to take starts half an hour after it was freed', () => {
    const picks = (n: number) => Array.from({ length: n }, (_, i) => mount(100 + i, null))
    const pens = [10, 20].map((id) => ({ id, bound: true, focus: [] as FuelKey[] }))
    expect(waveFillAt(wave('build', 'done'), picks(8), pens)).toBe(NOW + GROUP_WAIT_MS)
    expect(waveFillAt(wave('build', 'done'), picks(7), pens)).toBeUndefined()
    expect(waveFillAt(wave('build', 'love'), picks(8), pens)).toBeUndefined()
  })
})

it('a bar above its refill level is filled when asked for', () => {
  const stock: Extract[] = [{ id: 1, bar: 4, add: 5000, cap: 180_000, qty: 10 }]
  const bars = [{ kind: 4, value: 150_000 }]
  expect(planRefuel(bars, stock, STEP).passes).toEqual([])
  expect(planRefuel(bars, stock, STEP, [4])).toEqual({
    passes: [[{ id: 1, qty: 6 }]],
    expect: { 4: 180_000 },
    short: {}
  })
})

describe('leaving the game', () => {
  let dir = ''
  let file = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dd-pause-'))
    file = join(dir, 'paused-until')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const idle: Idle = { enclos: [love(1, 9000)] }
  /** `fills`: what each fill leads to: the bar's new value, and what it answers. */
  const setup = (
    value: number,
    fills: Array<{ to?: number; rest: number | undefined }> | null = [],
    tripSoon = () => false
  ) => {
    const g = { value, clock: NOW, busy: undefined as string | undefined, asked: 0 }
    const pause = createPause({
      file,
      steps: STEP,
      ...(fills
        ? {
            fill: async () => {
              g.asked++
              const f = fills.shift()!
              g.value = f.to ?? g.value
              return f.rest
            }
          }
        : {}),
      tripSoon,
      busy: async () => g.busy,
      now: () => g.clock,
      log: () => {}
    })
    const run = (what: Idle = idle) =>
      pause.run(
        {
          rides: [],
          paddocks: [],
          openPaddock: null,
          surveyed: [paddock(1, [4], { 4: g.value })],
          readAt: g.clock
        } satisfies BridgeState,
        what
      )
    return { g, pause, run }
  }
  const HOUR = 60 * MIN

  it('leaves the date, which the engine reads and the return deletes', async () => {
    const { g, run, pause } = setup(FULL)
    expect(await run()).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(String(NOW + 50 * MIN))
    expect(pausedUntil(file)).toBe(NOW + 50 * MIN)
    // The player comes by before the date: it stands.
    expect(await pause.back()).toBe(false)
    expect(pausedUntil(file)).toBe(NOW + 50 * MIN)
    g.clock = NOW + 50 * MIN
    expect(await pause.back()).toBe(true)
    expect(pausedUntil(file)).toBeNull()
    expect(await pause.back()).toBe(true)
  })

  it('stays for less than 20 min, and spends nothing for it', async () => {
    const { g, run } = setup(141_000)
    expect(await run({ enclos: [love(1, 3000)] })).toBe(false)
    expect(g.asked).toBe(0)
    expect(existsSync(file)).toBe(false)
  })

  it('fills the bar first, and leaves on the read that shows it', async () => {
    const { g, run } = setup(141_000, [{ to: FULL, rest: 10 * MIN }])
    expect(await run()).toBe(false)
    expect(await run()).toBe(true)
    expect(g.asked).toBe(1)
  })

  it('short of fuel, leaves the time for a purchase, then fills again', async () => {
    const { g, run, pause } = setup(141_000, [{ rest: HOUR }, { to: FULL, rest: 10 * MIN }])
    expect(await run()).toBe(false)
    pause.forget() // the trip that bought some
    expect(await run()).toBe(false)
    expect(await run()).toBe(true)
    expect(g.asked).toBe(2)
    expect(pausedUntil(file)).toBe(NOW + 50 * MIN)
  })

  it('with no fuel to be had, leaves for the longer time the slower bar takes', async () => {
    const { run } = setup(141_000, [{ rest: HOUR }])
    await run()
    expect(await run()).toBe(true)
    expect(pausedUntil(file)! - NOW).toBeGreaterThan(65 * MIN)
  })

  it('waits for a purchase that was put off, but not for ever', async () => {
    const { g, run } = setup(141_000, [{ rest: 2 * HOUR }], () => true)
    await run()
    expect(await run()).toBe(false)
    g.clock += 44 * MIN
    expect(await run()).toBe(false)
    g.clock += MIN
    expect(await run()).toBe(true)
  })

  it('never leaves an enclos that would run dry', async () => {
    for (const fills of [[{ rest: HOUR }], null]) {
      const { run } = setup(5000, fills)
      expect(await run()).toBe(false)
      expect(await run()).toBe(false)
    }
    expect(existsSync(file)).toBe(false)
  })

  it('a fill that failed is tried again 3 min later, before leaving', async () => {
    const { g, run } = setup(141_000, [{ rest: undefined }, { to: FULL, rest: 10 * MIN }])
    await run()
    expect(await run()).toBe(false)
    expect(g.asked).toBe(1)
    g.clock += 3 * MIN
    expect(await run()).toBe(false)
    expect(await run()).toBe(true)
  })

  it('does not leave in a fight', async () => {
    const { g, run } = setup(FULL)
    g.busy = 'en combat'
    expect(await run()).toBe(false)
    g.busy = undefined
    expect(await run()).toBe(true)
  })

  it('takes a file it cannot read for no pause', () => {
    writeFileSync(file, 'soon')
    expect(pausedUntil(file)).toBeNull()
    expect(pausedUntil(undefined)).toBeNull()
  })
})
