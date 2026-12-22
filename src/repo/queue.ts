// The command queue: every in-game action, from asked for (pending) to leased by the companion (sent)
// to confirmed or not in the game (done, failed).

import { type Species } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { requireUserId } from '../tenant.js'

export const makeQueue = (sql: SqlClient.SqlClient) => {
  const enqueueCommands = (
    species: Species,
    commands: ReadonlyArray<{ kind: string; payload: unknown }>
  ) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const now = Date.now()
      const ids: number[] = []
      for (const c of commands) {
        const payload = JSON.stringify(c.payload)
        const dupe = yield* sql<{ id: number }>`
          SELECT id FROM live_command
          WHERE user_id = ${uid} AND state = 'pending' AND kind = ${c.kind} AND payload = ${payload}
          LIMIT 1
        `
        if (dupe.length) {
          ids.push(dupe[0]!.id)
          continue
        }
        const rows = yield* sql<{ id: number }>`
          INSERT INTO live_command (user_id, species, kind, payload, created_at, state)
          VALUES (${uid}, ${species}, ${c.kind}, ${payload}, ${now}, 'pending')
          RETURNING id
        `
        ids.push(rows[0]!.id)
      }
      return ids
    })

  /** Lease the next pending commands for this agent (single writer per user). A cross or cloning
   *  goes before the moves of the open wave: the newborn or clone is one more mount to place. */
  const leaseCommands = (limit: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ id: number; species: string; kind: string; payload: string }>`
        SELECT id, species, kind, payload FROM live_command
        WHERE user_id = ${uid} AND state = 'pending'
        ORDER BY CASE WHEN kind IN ('breed', 'clone') THEN 0 WHEN kind = 'rename' THEN 1 ELSE 2 END, id LIMIT ${Math.max(1, Math.min(limit, 20))}
      `
      for (const r of rows) {
        yield* sql`UPDATE live_command SET state = 'sent', attempts = attempts + 1, leased_at = ${Date.now()} WHERE id = ${r.id}`
      }
      return rows.map((r) => ({
        id: r.id,
        species: r.species,
        kind: r.kind,
        payload: JSON.parse(r.payload)
      }))
    })

  const ackCommand = (id: number, state: 'done' | 'failed', error?: string, result?: unknown) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const res = result === undefined ? null : JSON.stringify(result)
      yield* sql`UPDATE live_command SET state = ${state}, acked_at = ${Date.now()}, last_error = ${error ?? null}, result = ${res} WHERE id = ${id} AND user_id = ${uid}`
    })

  /**
   * Give up every command not yet confirmed: they were planned on a game the companion lost
   * sight of (a crash, a restart). `expired:` errors are not counted as real failures.
   */
  const expireOpenCommands = (reason: string) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ id: number }>`
        UPDATE live_command SET state = 'failed', acked_at = ${Date.now()}, last_error = ${`expired: ${reason}`}
        WHERE user_id = ${uid} AND state IN ('pending', 'sent')
        RETURNING id
      `
      return rows.length
    })

  /** Breed commands created since `since`, newest first, with what the game gave back. */
  const breedCommandsSince = (since: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{
        kind: string
        payload: string
        state: string
        acked_at: number | null
        last_error: string | null
        result: string | null
      }>`
        SELECT kind, payload, state, acked_at, last_error, result FROM live_command
        WHERE user_id = ${uid} AND kind = 'breed' AND created_at >= ${since} ORDER BY id DESC
      `
    })

  /** Clone commands created since `since`, newest first, with what the game gave back. */
  const cloneCommandsSince = (since: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{
        kind: string
        payload: string
        state: string
        acked_at: number | null
        last_error: string | null
        result: string | null
      }>`
        SELECT kind, payload, state, acked_at, last_error, result FROM live_command
        WHERE user_id = ${uid} AND kind = 'clone' AND created_at >= ${since} ORDER BY id DESC
      `
    })

  /** The live feed's queue view: the latest commands in any state, with timings and results. */
  const recentCommands = (limit: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{
        id: number
        kind: string
        payload: string
        state: string
        attempts: number
        last_error: string | null
        created_at: number
        leased_at: number | null
        acked_at: number | null
        result: string | null
      }>`
        SELECT id, kind, payload, state, attempts, last_error, created_at, leased_at, acked_at, result
        FROM live_command WHERE user_id = ${uid} ORDER BY id DESC LIMIT ${limit}
      `
    })

  const listCommands = (state: 'pending' | 'sent' | 'done' | 'failed') =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{
        id: number
        kind: string
        payload: string
        state: string
        last_error: string | null
        created_at: number
      }>`
        SELECT id, kind, payload, state, last_error, created_at FROM live_command
        WHERE user_id = ${uid} AND state = ${state} ORDER BY id DESC LIMIT 100
      `
      return rows
    })

  return {
    enqueueCommands,
    leaseCommands,
    ackCommand,
    expireOpenCommands,
    breedCommandsSince,
    cloneCommandsSince,
    recentCommands,
    listCommands
  }
}

export type Queue = ReturnType<typeof makeQueue>
