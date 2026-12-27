// Where the engine stands, one row per user and species: the raising wave, the autopilot, the
// breeding and cloning runs, and the last forecast. A restart goes on from here.

import type { Species, Wave } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { requireUserId } from '../tenant.js'

/** 'across': what the game said of clonings of two colours (src/Cloning.ts). */
type RunKind = 'breed' | 'clone' | 'forecast' | 'across'

export const makeRuns = (sql: SqlClient.SqlClient) => {
  /** The raising pipeline's wave for a species, or null when none was started. */
  const getWave = (species: Species) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ wave: string }>`
        SELECT wave FROM pipeline_wave WHERE user_id = ${uid} AND species = ${species}`
      return rows[0] ? (JSON.parse(rows[0].wave) as Wave) : null
    })

  /** The autopilot's state for a species (src/Cycle.ts), or null. */
  const getCycle = (species: Species) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ state: string }>`
        SELECT state FROM pipeline_cycle WHERE user_id = ${uid} AND species = ${species}`
      return rows[0] ? (JSON.parse(rows[0].state) as unknown) : null
    })

  const setCycle = (species: Species, state: unknown) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      yield* sql`
        INSERT INTO pipeline_cycle (user_id, species, state, updated_at)
        VALUES (${uid}, ${species}, ${JSON.stringify(state)}, ${Date.now()})
        ON CONFLICT (user_id, species) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`
    })

  /** The breeding or cloning run of a species (src/Breeding.ts, src/Cloning.ts) or its forecast
   *  (src/Forecast.ts), or null. */
  const getRun = <T>(species: Species, kind: RunKind) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ state: string }>`
        SELECT state FROM pipeline_run WHERE user_id = ${uid} AND species = ${species} AND kind = ${kind}`
      return rows[0] ? (JSON.parse(rows[0].state) as T) : null
    })

  /** Store a run; writes only what changed (a waiting run says the same thing on every read). */
  const setRun = (species: Species, kind: RunKind, state: unknown) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const json = JSON.stringify(state)
      yield* sql`
        INSERT INTO pipeline_run (user_id, species, kind, state, updated_at)
        VALUES (${uid}, ${species}, ${kind}, ${json}, ${Date.now()})
        ON CONFLICT (user_id, species, kind) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
        WHERE state <> excluded.state`
    })

  /** Store (or, with null, clear) the wave for a species. */
  const setWave = (species: Species, wave: Wave | null) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      if (!wave) {
        yield* sql`DELETE FROM pipeline_wave WHERE user_id = ${uid} AND species = ${species}`
        return
      }
      yield* sql`
        INSERT INTO pipeline_wave (user_id, species, wave, updated_at)
        VALUES (${uid}, ${species}, ${JSON.stringify(wave)}, ${Date.now()})
        ON CONFLICT (user_id, species) DO UPDATE SET wave = excluded.wave, updated_at = excluded.updated_at`
    })

  return { getWave, getCycle, setCycle, getRun, setRun, setWave }
}

export type Runs = ReturnType<typeof makeRuns>
