// What the herd as it stands will give, and when (core forecast.ts), for the first screen. The games
// are played in the background a few milliseconds at a time, so the engine keeps answering: eight
// games of two weeks of a herd of 170 are three minutes of work, spread over a quarter of an hour.

import {
  DEFAULT_FUEL_STEP,
  type Forecast,
  type ForecastGame,
  type ForecastHerd,
  FUEL_STEPS,
  forecastGame,
  forecastGoal,
  genOf,
  SPECIES_LIST,
  type Species,
  summariseForecast,
  type Wave
} from '@dd/core'
import { Duration, Effect, Layer, Schedule } from 'effect'
import { publish } from './Bus.js'
import { cycleStatus } from './Cycle.js'
import { BARS, bandRate, type Enclos, type Mount, PARENT_LEVEL } from './domain.js'
import { reserveFor } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId, withUser } from './tenant.js'

const DAY = 24 * 3600_000
const GAMES = 8
/** A game that long has not ended. */
const HORIZON_MS = 60 * DAY
/** New games this long after the herd of the last ones was read. */
export const FORECAST_EVERY_MS = 6 * 3600_000
/** A dry herd is played in no time, and what to capture must follow each capture. */
export const DRY_EVERY_MS = 10 * 60_000
const CHECK_EVERY_MS = 60_000
/** Games that failed are not played again before this long. */
const RETRY_MS = 3600_000
/** Play this long, then leave the engine to its other work for that long. */
const SLICE_MS = 8
const REST_MS = 24

/** What is stored; `v` changes with the shape of `forecast` or with what the games play. */
const VERSION = 2
interface Stored {
  readonly v: number
  readonly forecast: Forecast
}

/** Games being played, by user and species. */
const playing = new Map<string, { readonly done: number; readonly of: number }>()
/** When the last games were started (this engine run). */
const startedAt = new Map<string, number>()

/** Points a tick the enclos runs at over the days to come: the step most of its bars are kept at. */
const rateOf = (e: Enclos): number => {
  const rates = BARS.filter((b) => b.key !== 'xp')
    .map((b) => bandRate(e.fuel[b.key]))
    .filter((r) => r > 0)
    .sort((a, b) => a - b)
  return rates[Math.floor(rates.length / 2)] ?? FUEL_STEPS[DEFAULT_FUEL_STEP].rate
}

/** The herd the games start from: what the planner may use, in the enclos the game has. */
export const forecastHerd = (
  species: Species,
  now: number,
  x: {
    readonly mounts: ReadonlyArray<Mount>
    readonly enclos: ReadonlyArray<Enclos>
    readonly wave: Wave | null
    readonly achievements: ReadonlyArray<string>
  }
): ForecastHerd => ({
  species,
  targetGen: 10,
  level: PARENT_LEVEL,
  mounts: x.mounts
    .filter((m) => m.species === species && !m.gone && !m.keeper && genOf(species, m.color) > 0)
    .map((m) => ({
      id: m.id,
      color: m.color,
      sex: m.sex,
      status: m.status,
      enclosId: m.enclosId,
      stats: m.stats,
      grandparents: m.grandparents.filter((c) => !!c),
      ...(m.received ? { received: true } : {})
    })),
  achievements: x.achievements,
  wave: x.wave,
  enclos: x.enclos
    .filter((e) => Number(e.gameId) > 0)
    .map((e) => ({ id: e.id, focus: e.focus, rate: rateOf(e) })),
  at: now
})

/** Are new games due? `last`: when the herd of the stored ones was read. */
export const forecastDue = (last: number | null, now: number, dry = false): boolean =>
  last === null || now - last >= (dry ? DRY_EVERY_MS : FORECAST_EVERY_MS)

const stored = (species: Species) =>
  Effect.gen(function* () {
    const s = yield* (yield* Repo).getRun<Stored>(species, 'forecast')
    return s?.v === VERSION ? s.forecast : null
  })

/** For the page: the last games, and how far the new ones are. */
export const forecastStatus = (species: Species) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    return {
      forecast: yield* stored(species),
      playing: playing.get(`${uid}:${species}`) ?? null
    }
  })

/** One slice of a game; false once it has ended. */
const play = (game: { step(): boolean }) =>
  Effect.sync(() => {
    const until = performance.now() + SLICE_MS
    while (performance.now() < until) if (!game.step()) return false
    return true
  })

const refresh = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    // Only the species the autopilot raises: the games play what it would do.
    const cycle = yield* cycleStatus(species)
    if (!cycle?.on) return
    const key = `${uid}:${species}`
    const last = yield* stored(species)
    if (!forecastDue(last?.at ?? null, Date.now(), cycle.dry)) return
    if (Date.now() - (startedAt.get(key) ?? 0) < (cycle.dry ? DRY_EVERY_MS : RETRY_MS)) return
    const herd = {
      ...forecastHerd(species, Date.now(), {
        mounts: yield* repo.herd,
        enclos: yield* repo.all,
        wave: yield* repo.getWave(species),
        achievements: yield* repo.getAchievements(species)
      }),
      ...(yield* reserveFor(species))
    }
    if (!herd.mounts.length || !herd.enclos.length || !forecastGoal(herd).missing.length) return
    const started = Date.now()
    startedAt.set(key, started)
    const games: ForecastGame[] = []
    yield* Effect.gen(function* () {
      for (let seed = 1; seed <= GAMES; seed++) {
        playing.set(key, { done: games.length, of: GAMES })
        publish(uid)
        const game = forecastGame(herd, seed, HORIZON_MS)
        while (yield* play(game)) yield* Effect.sleep(Duration.millis(REST_MS))
        games.push(game.result())
      }
      const forecast = summariseForecast(herd, games, HORIZON_MS)
      yield* repo.setRun(species, 'forecast', { v: VERSION, forecast } satisfies Stored)
      yield* Effect.logInfo(
        `forecast ${species}: ${games.map((g) => `${g.end} ${(g.endMs / DAY).toFixed(1)} d +${g.unlocked.length}`).join(', ')} (${Math.round((Date.now() - started) / 1000)} s)`
      )
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          playing.delete(key)
          publish(uid)
        })
      )
    )
  })

export const ForecastLive = Layer.scopedDiscard(
  Effect.gen(function* () {
    const repo = yield* Repo
    const check = Effect.gen(function* () {
      for (const uid of yield* repo.liveUsers)
        for (const species of SPECIES_LIST) yield* withUser(uid, refresh(species))
    }).pipe(Effect.catchAllCause((cause) => Effect.logError('forecast failed', cause)))
    yield* Effect.forkScoped(Effect.repeat(check, Schedule.spaced(Duration.millis(CHECK_EVERY_MS))))
  })
)
