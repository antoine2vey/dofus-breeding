// What goes to Discord, each message once whatever restarts in between: queued under a key that names
// the event, claimed (sending) before it is posted, then settled. Also what the alerts have already
// said, stored together with the messages that say it.

import type { Species } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { requireUserId } from '../tenant.js'

/** Discord refuses longer messages. */
const MAX_CHARS = 2000

/** By scope (a species, or the companion's notices), the problems said: when, and if they last. */
export type Announced = Record<
  string,
  ReadonlyArray<readonly [string, { readonly at: number; readonly active: boolean }]>
>

interface Message {
  readonly user_id: string
  readonly key: string
}

export const colorKey = (species: Species, color: string) => `color:${species}:${color}`

export const makeOutbox = (sql: SqlClient.SqlClient) => {
  /** Queued twice under one key, a message still goes once. */
  const queueMessage = (key: string, content: string, now = Date.now()) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const text = content.length > MAX_CHARS ? `${content.slice(0, MAX_CHARS - 1)}…` : content
      yield* sql`INSERT INTO discord_outbox (user_id, key, content, state, created_at)
                 VALUES (${uid}, ${key}, ${text}, 'queued', ${now})
                 ON CONFLICT (user_id, key) DO NOTHING`
    })

  const hasMessage = (key: string) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql`SELECT 1 FROM discord_outbox WHERE user_id = ${uid} AND key = ${key}`
      return rows.length > 0
    })

  /** The colours announced for the first time in [from, to), oldest first. */
  const colorsAnnounced = (from: number, to: number) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ key: string; created_at: number }>`
        SELECT key, created_at FROM discord_outbox
        WHERE user_id = ${uid} AND key LIKE 'color:%' AND created_at >= ${from} AND created_at < ${to}
        ORDER BY created_at, rowid`
      return rows.map((r) => {
        const [, species, color] = r.key.split(':')
        return { species: species as Species, color: color!, at: r.created_at }
      })
    })

  /** The colours first seen on a child of one of our crosses, not announced yet. Whichever is stored
   *  last, the read that shows the child or the cross's own end, completes the pair. */
  const colorsToAnnounce = (species: Species) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{ color: string; sex: string | null }>`
        SELECT a.color, m.sex FROM achievement a
        LEFT JOIN mount m ON m.user_id = a.user_id AND m.game_uuid = a.uuid
        WHERE a.user_id = ${uid} AND a.species = ${species} AND a.uuid IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM discord_outbox o
            WHERE o.user_id = a.user_id AND o.key = ${colorKey(species, '')} || a.color)
          AND a.uuid IN (
            SELECT child.value FROM live_command c, json_each(c.result, '$.children') child
            WHERE c.user_id = ${uid} AND c.kind = 'breed' AND c.state = 'done')
        ORDER BY a.rowid`
    })

  const announced = Effect.gen(function* () {
    const uid = yield* requireUserId
    const rows = yield* sql<{ state: string }>`
      SELECT state FROM alert_state WHERE user_id = ${uid}`
    return rows[0] ? (JSON.parse(rows[0].state) as Announced) : {}
  })

  /** Store what is said and queue the messages that say it, both or neither. */
  const announce = (
    state: Announced,
    messages: ReadonlyArray<{ readonly key: string; readonly content: string }>,
    now: number
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const uid = yield* requireUserId
        yield* sql`INSERT INTO alert_state (user_id, state) VALUES (${uid}, ${JSON.stringify(state)})
                   ON CONFLICT (user_id) DO UPDATE SET state = excluded.state`
        for (const m of messages) yield* queueMessage(m.key, m.content, now)
      })
    )

  // ── The sender's side: everyone's messages (system context). ──

  /** Messages a process that died was posting: they may have arrived, so they never go again. */
  const loseUnsettled = sql<Message>`
    UPDATE discord_outbox SET state = 'lost', settled_at = ${Date.now()} WHERE state = 'sending'
    RETURNING user_id, key`

  const expireMessages = (before: number, now: number) => sql<Message>`
    UPDATE discord_outbox SET state = 'expired', settled_at = ${now}
    WHERE state = 'queued' AND created_at < ${before}
    RETURNING user_id, key`

  /** Oldest first; those of a user without a webhook wait. */
  const waitingMessages = sql<Message & { content: string; webhook_url: string }>`
    SELECT o.user_id, o.key, o.content, s.webhook_url
    FROM discord_outbox o JOIN user_settings s ON s.user_id = o.user_id
    WHERE o.state = 'queued' AND s.webhook_url <> ''
    ORDER BY o.created_at, o.rowid`

  /** False: someone else has it. */
  const claimMessage = (m: Message) =>
    Effect.map(
      sql`UPDATE discord_outbox SET state = 'sending'
          WHERE user_id = ${m.user_id} AND key = ${m.key} AND state = 'queued' RETURNING key`,
      (rows) => rows.length > 0
    )

  const settleMessage = (m: Message, state: 'queued' | 'sent' | 'lost', now: number) =>
    sql`UPDATE discord_outbox SET state = ${state}, settled_at = ${state === 'queued' ? null : now}
        WHERE user_id = ${m.user_id} AND key = ${m.key} AND state = 'sending'`

  return {
    queueMessage,
    hasMessage,
    colorsAnnounced,
    colorsToAnnounce,
    announced,
    announce,
    loseUnsettled,
    expireMessages,
    waitingMessages,
    claimMessage,
    settleMessage
  }
}
