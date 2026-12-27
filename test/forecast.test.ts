import { describe, expect, it } from 'vitest'
import {
  type ForecastGame,
  type ForecastHerd,
  type ForecastMount,
  forecastGame,
  summariseForecast,
  waveOnClock
} from '../packages/core/src/forecast.js'
import type { Enclos, Mount } from '../src/domain.js'
import { DRY_EVERY_MS, FORECAST_EVERY_MS, forecastDue, forecastHerd } from '../src/Forecast.js'

const HOUR = 3600_000
const DAY = 24 * HOUR

// Dragodinde, generations 1 and 2: Amande, Dorée, Rousse and their three crosses.
const BASES = ['Amande', 'Dorée', 'Rousse']
const CROSSES = ['Amande et Dorée', 'Amande et Rousse', 'Dorée et Rousse']

const herdOf = (mounts: ReadonlyArray<Omit<ForecastMount, 'id'>>): ForecastHerd => ({
  species: 'dragodinde',
  targetGen: 2,
  level: 39,
  mounts: mounts.map((m, i) => ({ ...m, id: i + 1 })),
  achievements: BASES,
  wave: null,
  enclos: [10, 20, 30, 40, 50].map((id) => ({ id, focus: [], rate: 40 })),
  at: 1_700_000_000_000
})
const some = (
  n: number,
  color: string,
  sex: 'M' | 'F',
  status: ForecastMount['status'] = 'feconde'
): Array<Omit<ForecastMount, 'id'>> =>
  Array.from({ length: n }, () => ({
    color,
    sex,
    status,
    enclosId: null,
    stats:
      status === 'fertile'
        ? { endurance: 0, maturite: 0, amour: 0, serenity: 0 }
        : { endurance: 20000, maturite: 20000, amour: 20000, serenity: 0 },
    grandparents: []
  }))
const play = (herd: ForecastHerd, seed: number, horizonMs = 30 * DAY): ForecastGame => {
  const game = forecastGame(herd, seed, horizonMs)
  while (game.step());
  return game.result()
}

describe('forecastGame', () => {
  const plenty = herdOf([
    ...some(4, 'Amande', 'M'),
    ...some(4, 'Dorée', 'F'),
    ...some(4, 'Rousse', 'M'),
    ...some(4, 'Amande', 'F'),
    ...some(4, 'Dorée', 'M'),
    ...some(4, 'Rousse', 'F')
  ])

  it('ends with every colour when the herd has the parents of each', () => {
    const game = play(plenty, 1)
    expect(game.end).toBe('all')
    expect(game.unlocked.map((u) => u.color).sort()).toEqual(CROSSES)
    expect(game.endMs).toBe(game.unlocked.at(-1)!.ms)
    expect(game.endMs).toBeLessThan(HOUR) // féconde already: only the crosses to make
    expect(game.captures).toEqual([])
  })

  it('is the same game for the same seed', () => {
    expect(play(plenty, 3)).toEqual(play(plenty, 3))
  })

  it('raises the herd first, then stops where the planner has nothing left to cross', () => {
    // No Rousse: one of the three crosses can be made, after the mounts are raised.
    const game = play(
      herdOf([...some(5, 'Amande', 'M', 'fertile'), ...some(5, 'Dorée', 'F', 'fertile')]),
      1
    )
    expect(game.end).toBe('dry')
    expect(game.unlocked.map((u) => u.color)).toEqual(['Amande et Dorée'])
    expect(game.unlocked[0]!.ms).toBeGreaterThan(HOUR) // three gauges to fill at 40 a tick
    expect(game.endMs).toBeGreaterThan(game.unlocked[0]!.ms)
    expect(game.endMs).toBeLessThan(30 * DAY)
    expect(game.captures.map((c) => c.color)).toContain('Rousse')
  })

  it('is dry at once with nothing to cross, and says what to capture', () => {
    const game = play(herdOf([...some(1, 'Amande', 'M'), ...some(1, 'Amande', 'F')]), 1)
    expect(game.end).toBe('dry')
    expect(game.unlocked).toEqual([])
    expect(game.endMs).toBeLessThan(HOUR)
    expect(game.captures).toEqual([
      { color: 'Dorée', count: 2 },
      { color: 'Rousse', count: 2 }
    ])
  })

  it('stops at the horizon when the game is still going', () => {
    const herd = herdOf([...some(5, 'Amande', 'M', 'fertile'), ...some(5, 'Dorée', 'F', 'fertile')])
    const game = play(herd, 1, 10 * 60_000)
    expect(game.end).toBe('horizon')
    expect(game.unlocked).toEqual([])
    expect(game.endMs).toBeGreaterThanOrEqual(10 * 60_000)
  })
})

describe('waveOnClock', () => {
  it('counts every time of the wave from the given moment', () => {
    const wave = {
      phase: 'build' as const,
      phaseAt: 5000,
      mountIds: [1],
      startedAt: 2000,
      releasedAt: 4000,
      groups: [{ enclosId: 10, phase: 'build' as const, phaseAt: 3000, mountIds: [1] }]
    }
    expect(waveOnClock(wave, 5000)).toEqual({
      ...wave,
      phaseAt: 0,
      startedAt: -3000,
      releasedAt: -1000,
      groups: [{ ...wave.groups[0], phaseAt: -2000 }]
    })
    expect(waveOnClock({ phase: 'done', phaseAt: 9, mountIds: [], startedAt: 9 }, 9)).toEqual({
      phase: 'done',
      phaseAt: 0,
      mountIds: [],
      startedAt: 0
    })
  })
})

describe('summariseForecast', () => {
  const herd = herdOf(some(2, 'Amande', 'M'))
  const game = (
    seed: number,
    end: ForecastGame['end'],
    endMs: number,
    unlocked: Array<[string, number]>,
    captures: Array<[string, number]> = []
  ): ForecastGame => ({
    seed,
    end,
    endMs,
    unlocked: unlocked.map(([color, ms]) => ({ color, ms })),
    captures: captures.map(([color, count]) => ({ color, count }))
  })

  it('gives the date of every colour, and the colours that come last, when every game gets them', () => {
    const all = (seed: number, a: number, b: number, c: number) =>
      game(seed, 'all', Math.max(a, b, c) * DAY, [
        [CROSSES[0]!, a * DAY],
        [CROSSES[1]!, b * DAY],
        [CROSSES[2]!, c * DAY]
      ])
    const f = summariseForecast(herd, [all(1, 1, 2, 9), all(2, 1, 5, 4), all(3, 2, 3, 7)], 60 * DAY)
    expect(f).toMatchObject({ at: herd.at, games: 3, total: 6, missing: 3, all: 3, unfinished: 0 })
    expect(f.endMs).toEqual({ low: 5 * DAY, mid: 7 * DAY, high: 9 * DAY })
    expect(f.gained).toEqual({ low: 3, mid: 3, high: 3 })
    expect(f.last).toEqual([
      { color: CROSSES[2], ms: 7 * DAY },
      { color: CROSSES[1], ms: 3 * DAY },
      { color: CROSSES[0], ms: 1 * DAY }
    ])
    expect(f.first).toEqual([...f.last].reverse())
    expect(f.captures).toEqual([])
  })

  it('says what the herd gives and what to capture when it runs dry', () => {
    const f = summariseForecast(
      herd,
      [
        game(
          1,
          'dry',
          12 * DAY,
          [[CROSSES[0]!, DAY]],
          [
            ['Rousse', 4],
            ['Dorée', 2]
          ]
        ),
        game(2, 'dry', 14 * DAY, [], [['Rousse', 6]]),
        game(
          3,
          'dry',
          17 * DAY,
          [
            [CROSSES[0]!, DAY],
            [CROSSES[1]!, 2 * DAY]
          ],
          [
            ['Rousse', 5],
            ['Dorée', 1]
          ]
        ),
        game(4, 'all', 20 * DAY, [
          [CROSSES[0]!, DAY],
          [CROSSES[1]!, 2 * DAY],
          [CROSSES[2]!, 20 * DAY]
        ])
      ],
      60 * DAY
    )
    expect(f).toMatchObject({ games: 4, all: 1, unfinished: 0 })
    // Of two middle games, the later one.
    expect(f.endMs).toEqual({ low: 12 * DAY, mid: 17 * DAY, high: 20 * DAY })
    expect(f.gained).toEqual({ low: 0, mid: 2, high: 3 })
    // Among the dry games only: Rousse 4, 5, 6 and Dorée 0, 1, 2.
    expect(f.captures).toEqual([
      { color: 'Rousse', count: 5 },
      { color: 'Dorée', count: 1 }
    ])
    expect(f.last).toEqual([])
    // Only what most of the games get.
    expect(f.first).toEqual([{ color: CROSSES[0], ms: DAY }])
  })

  it('counts the games still going at the horizon', () => {
    const f = summariseForecast(
      herd,
      [game(1, 'horizon', 60 * DAY, []), game(2, 'dry', DAY, [])],
      60 * DAY
    )
    expect(f).toMatchObject({ all: 0, unfinished: 1 })
  })
})

describe('the herd the games start from', () => {
  const mount = (id: number, over: Partial<Mount> = {}): Mount => ({
    id,
    species: 'muldo',
    name: `m${id}`,
    stats: { endurance: 1, maturite: 2, amour: 3, serenity: 4 },
    notified: false,
    color: 'Ebène',
    sex: 'F',
    status: 'fertile',
    keeper: false,
    enclosId: null,
    parentA: null,
    parentB: null,
    grandparents: [],
    ...over
  })
  const fuel = { serenityMinus: 0, serenityPlus: 0, endurance: 0, maturite: 0, amour: 0, xp: 0 }
  const enclos = (id: number, over: Partial<Enclos> = {}): Enclos => ({
    id,
    name: `Enclos ${id}`,
    fuel,
    focus: [],
    gameId: String(id),
    mounts: [],
    ...over
  })

  it('keeps what the planner may use, in the enclos the game has', () => {
    const herd = forecastHerd('muldo', 123, {
      mounts: [
        mount(1, { enclosId: 2, grandparents: ['Indigo', 'Pourpre'] }),
        mount(2, { keeper: true }),
        mount(3, { gone: true }),
        mount(4, { species: 'dragodinde', color: 'Amande' }),
        mount(5, { color: '' })
      ],
      enclos: [
        // Kept between 80000 and 140000: 20 a tick. The XP bar does not count.
        enclos(2, {
          focus: ['endurance', 'maturite'],
          fuel: { ...fuel, endurance: 100_000, maturite: 90_000, amour: 120_000, xp: 190_000 }
        }),
        enclos(3, { gameId: null }),
        enclos(4)
      ],
      wave: null,
      achievements: ['Ebène']
    })
    expect(herd).toMatchObject({ species: 'muldo', targetGen: 10, level: 39, at: 123, wave: null })
    expect(herd.mounts).toEqual([
      {
        id: 1,
        color: 'Ebène',
        sex: 'F',
        status: 'fertile',
        enclosId: 2,
        stats: { endurance: 1, maturite: 2, amour: 3, serenity: 4 },
        grandparents: ['Indigo', 'Pourpre']
      }
    ])
    expect(herd.enclos).toEqual([
      { id: 2, focus: ['endurance', 'maturite'], rate: 20 },
      { id: 4, focus: [], rate: 30 } // no fuel read yet: the default step
    ])
  })

  it('plays new games six hours after the herd of the last ones was read', () => {
    expect(forecastDue(null, 0)).toBe(true)
    expect(forecastDue(1000, 1000 + FORECAST_EVERY_MS - 1)).toBe(false)
    expect(forecastDue(1000, 1000 + FORECAST_EVERY_MS)).toBe(true)
    // Dry, sooner: what to capture changes with each capture.
    expect(forecastDue(1000, 1000 + DRY_EVERY_MS - 1, true)).toBe(false)
    expect(forecastDue(1000, 1000 + DRY_EVERY_MS, true)).toBe(true)
  })
})
