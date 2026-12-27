// The command queue: every in-game action, from asked for (pending) to leased by the companion (sent)
// to confirmed or not in the game (done, failed).

import type { Species } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { requireUserId } from '../tenant.js'

/** What makes commands one job for the companion, or null for one that goes alone: moves out of one
 *  paddock, moves into one, crosses, clonings. */
const jobOf = (kind: string, payload: Record<string, unknown>): string | null => {
  if (kind === 'breed' || kind === 'clone') return kind
  if (kind !== 'move') return null
  const from = typeof payload.from === 'number' ? payload.from : 0
  if (payload.destination === 0) return from > 0 ? `out of ${from}` : null
  return from > 0 ? null : `into ${payload.destination}`
}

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

  /** Lease the next job for this agent (single writer per user): the first pending command and, up
   *  to `limit`, those right after it that go with it (jobOf). A cross or cloning goes before
   *  the moves: the newborn or clone is one more mount to place. A bar change goes before both, an
   *  enclos raises nothing until then, but never before the withdrawals queued ahead of it. */
  const leaseCommands = (limit: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ id: number; species: string; kind: string; payload: string }>`
        SELECT id, species, kind, payload FROM live_command
        WHERE user_id = ${uid} AND state = 'pending'
        ORDER BY CASE
          WHEN kind = 'focus' AND NOT EXISTS (
            SELECT 1 FROM live_command m
            WHERE m.user_id = ${uid} AND m.state = 'pending' AND m.kind = 'move' AND m.id < live_command.id
          ) THEN 0
          WHEN kind IN ('breed', 'clone') THEN 1
          WHEN kind = 'rename' THEN 2
          ELSE 3 END, id LIMIT ${Math.max(1, Math.min(limit, 20))}
      `
      const next = rows.map((r) => ({
        id: r.id,
        species: r.species,
        kind: r.kind,
        payload: JSON.parse(r.payload) as Record<string, unknown>
      }))
      const job = next[0] && jobOf(next[0].kind, next[0].payload)
      const end = next.findIndex((c, i) => i > 0 && (!job || jobOf(c.kind, c.payload) !== job))
      const leased = end < 0 ? next : next.slice(0, end)
      for (const c of leased) {
        yield* sql`UPDATE live_command SET state = 'sent', attempts = attempts + 1, leased_at = ${Date.now()} WHERE id = ${c.id}`
      }
      return leased
    })

  /** Settle a command. A move that is done puts its mount where it went: the companion saw it there,
   *  and the next reads may not show that enclos. */
  const ackCommand = (id: number, state: 'done' | 'failed', error?: string, result?: unknown) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const res = result === undefined ? null : JSON.stringify(result)
      yield* sql`UPDATE live_command SET state = ${state}, acked_at = ${Date.now()}, last_error = ${error ?? null}, result = ${res} WHERE id = ${id} AND user_id = ${uid}`
      if (state !== 'done') return
      const [c] = yield* sql<{ payload: string }>`
        SELECT payload FROM live_command WHERE id = ${id} AND user_id = ${uid} AND kind = 'move'
      `
      if (!c) return
      const { uuid, destination } = JSON.parse(c.payload) as { uuid: string; destination: number }
      const [to] = yield* sql<{ id: number }>`
        SELECT id FROM enclos WHERE user_id = ${uid} AND game_id = ${String(destination)}
      `
      if (destination === 0 || to)
        yield* sql`UPDATE mount SET enclos_id = ${to?.id ?? null} WHERE user_id = ${uid} AND game_uuid = ${uuid}`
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

  /** Breed commands of a species created since `since`, newest first, with what the game gave back. */
  const breedCommandsSince = (species: Species, since: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{
        kind: string
        payload: string
        state: string
        acked_at: number | null
        last_error: string | null
        result: string | null
        created_at: number
      }>`
        SELECT kind, payload, state, acked_at, last_error, result, created_at FROM live_command
        WHERE user_id = ${uid} AND species = ${species} AND kind = 'breed' AND created_at >= ${since} ORDER BY id DESC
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
        created_at: number
      }>`
        SELECT kind, payload, state, acked_at, last_error, result, created_at FROM live_command
        WHERE user_id = ${uid} AND kind = 'clone' AND created_at >= ${since} ORDER BY id DESC
      `
    })

  /** The crosses and clonings the game confirmed in [from, to), all species. */
  const labDoneBetween = (from: number, to: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{ kind: string; result: string | null }>`
        SELECT kind, result FROM live_command
        WHERE user_id = ${uid} AND kind IN ('breed', 'clone') AND state = 'done'
          AND acked_at >= ${from} AND acked_at < ${to}`
    })

  /** The live feed's queue view: the latest commands in any state, with timings and results. */
  const recentCommands = (limit: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{
        id: number
        species: string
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
        SELECT id, species, kind, payload, state, attempts, last_error, created_at, leased_at, acked_at, result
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
    labDoneBetween,
    recentCommands,
    listCommands
  }
}

export type Queue = ReturnType<typeof makeQueue>
