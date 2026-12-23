// What belongs to a person rather than to the herd: webhook, species options, succès, and the tokens
// the companion and the app sign in with.

import { randomBytes } from 'node:crypto'
import { byNameOf, mergeSpeciesConfig, type Species, type SpeciesConfig } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect, FiberRef } from 'effect'
import { currentUserId, requireUserId } from '../tenant.js'
import { hashToken } from './rows.js'

export const makeSettings = (sql: SqlClient.SqlClient) => {
  /** A user's Discord webhook, looked up directly (system context — no FiberRef). '' if unset. */
  const webhookFor = (userId: string) =>
    sql<{
      webhook_url: string
    }>`SELECT webhook_url FROM user_settings WHERE user_id = ${userId}`.pipe(
      Effect.map((rows) => rows[0]?.webhook_url ?? '')
    )

  /** The current user's Discord webhook ('' when unset, or in the system/ticker context). */
  const getWebhook = Effect.gen(function* () {
    const uid = yield* FiberRef.get(currentUserId)
    if (!uid) return ''
    const rows = yield* sql<{
      webhook_url: string
    }>`SELECT webhook_url FROM user_settings WHERE user_id = ${uid}`
    return rows[0]?.webhook_url ?? ''
  })

  const setWebhook = (url: string) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      yield* sql`INSERT INTO user_settings (user_id, webhook_url) VALUES (${uid}, ${url})
                 ON CONFLICT(user_id) DO UPDATE SET webhook_url = excluded.webhook_url`
    })

  /** Per-species planner settings (the species_config JSON blob), merged over defaults. */
  const getSpeciesConfig = Effect.gen(function* () {
    const uid = yield* requireUserId
    const rows = yield* sql<{
      species_config: string | null
    }>`SELECT species_config FROM user_settings WHERE user_id = ${uid}`
    let parsed: unknown = {}
    try {
      parsed = rows[0]?.species_config ? JSON.parse(rows[0].species_config) : {}
    } catch {
      parsed = {}
    }
    return mergeSpeciesConfig(parsed)
  })

  const setSpeciesConfig = (cfg: SpeciesConfig) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const json = JSON.stringify(mergeSpeciesConfig(cfg))
      yield* sql`INSERT INTO user_settings (user_id, species_config) VALUES (${uid}, ${json})
                 ON CONFLICT(user_id) DO UPDATE SET species_config = excluded.species_config`
    })

  /** This user's unlocked succès for a species. */
  const getAchievements = (species: Species) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{
        color: string
      }>`SELECT color FROM achievement WHERE user_id = ${uid} AND species = ${species}`
      return rows.map((r) => r.color)
    })

  /** Replace this user's whole succès set for ONE species (only that species' colours are stored). */
  const setAchievements = (species: Species, colors: ReadonlyArray<string>) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const byName = byNameOf(species)
        const valid = [...new Set(colors)].filter((c) => byName.has(c))
        yield* sql`DELETE FROM achievement WHERE user_id = ${uid} AND species = ${species} AND color NOT IN ${sql.in(valid)}`
        // A mount held as received may be a child whose cross is not confirmed yet: with its uuid the
        // birth is still told on Discord once it is.
        for (const c of valid)
          yield* sql`INSERT OR IGNORE INTO achievement (user_id, species, color, uuid)
            VALUES (${uid}, ${species}, ${c}, (
              SELECT game_uuid FROM mount
              WHERE user_id = ${uid} AND species = ${species} AND color = ${c} AND received > 0
              ORDER BY id DESC LIMIT 1))`
        return valid
      })
    )

  // ── Seed migration: the configured owner claims all pre-multi-user (orphan, user_id IS NULL)
  //    rows on first login. Cheap-skips once there are no orphans left. ──
  let seedClaimChecked = false

  const claimOrphansIfSeedOwner = (userId: string) =>
    Effect.gen(function* () {
      if (seedClaimChecked) return
      const seedId = process.env.SEED_OWNER_DISCORD_ID
      if (!seedId) {
        seedClaimChecked = true
        return
      }
      const orphans = yield* sql<{ n: number }>`SELECT
        (SELECT COUNT(*) FROM enclos WHERE user_id IS NULL)
        + (SELECT COUNT(*) FROM mount WHERE user_id IS NULL)
        + (SELECT COUNT(*) FROM achievement WHERE user_id IS NULL) AS n`
      if ((orphans[0]?.n ?? 0) === 0) {
        seedClaimChecked = true // nothing left to claim
        return
      }
      const acc = yield* sql<{ accountId: string }>`
        SELECT accountId FROM account WHERE userId = ${userId} AND providerId = 'discord'`
      if (acc[0]?.accountId !== seedId) return // not the owner — leave the orphans for them
      yield* sql`UPDATE enclos SET user_id = ${userId} WHERE user_id IS NULL`
      yield* sql`UPDATE mount SET user_id = ${userId} WHERE user_id IS NULL`
      yield* sql`UPDATE achievement SET user_id = ${userId} WHERE user_id IS NULL`
      seedClaimChecked = true
    })

  // ── Live sync: agents, observations, commands ────────────────────────────
  const liveTokenCreate = (build?: string) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const token = randomBytes(32).toString('hex')
      yield* sql`INSERT INTO live_token (token_hash, user_id, created_at, build) VALUES (${hashToken(token)}, ${uid}, ${Date.now()}, ${build ?? null})`
      return token
    })

  /** Resolve a bearer token to its user, and keep last_seen fresh. Null = unknown/revoked. */
  const liveTokenResolve = (token: string) =>
    Effect.gen(function* () {
      const hash = hashToken(token)
      const rows = yield* sql<{ user_id: string }>`
        SELECT user_id FROM live_token WHERE token_hash = ${hash}
      `
      const row = rows[0]
      if (!row) return null
      yield* sql`UPDATE live_token SET last_seen_at = ${Date.now()} WHERE token_hash = ${hash}`
      return row.user_id
    })

  /** Everyone the live side works for (system context, for the alerts). */
  const liveUsers = Effect.map(
    sql<{ user_id: string }>`SELECT DISTINCT user_id FROM pipeline_cycle`,
    (rows) => rows.map((r) => r.user_id)
  )

  /**
   * The desktop app: one person, no sign-in. Its key becomes the only one accepted, for whoever the
   * data belongs to (rows from before accounts included), or for a new local user.
   */
  const claimForDesktop = (token: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const owners = yield* sql<{ user_id: string }>`
          SELECT user_id FROM (
            SELECT user_id, 0 AS rank, last_seen_at AS seen FROM live_token
            UNION ALL SELECT user_id, 1, 0 FROM enclos WHERE user_id IS NOT NULL
            UNION ALL SELECT user_id, 2, 0 FROM mount WHERE user_id IS NOT NULL
          ) ORDER BY rank, seen DESC LIMIT 1`
        const uid = owners[0]?.user_id ?? 'local'
        yield* sql`UPDATE enclos SET user_id = ${uid} WHERE user_id IS NULL`
        yield* sql`UPDATE mount SET user_id = ${uid} WHERE user_id IS NULL`
        yield* sql`UPDATE achievement SET user_id = ${uid} WHERE user_id IS NULL`
        yield* sql`DELETE FROM live_token WHERE token_hash <> ${hashToken(token)}`
        yield* sql`INSERT INTO live_token (token_hash, user_id, created_at, build)
                   VALUES (${hashToken(token)}, ${uid}, ${Date.now()}, 'desktop')
                   ON CONFLICT (token_hash) DO NOTHING`
        return uid
      })
    )

  const liveTokenRevoke = () =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      yield* sql`DELETE FROM live_token WHERE user_id = ${uid}`
    })

  return {
    webhookFor,
    getWebhook,
    setWebhook,
    getSpeciesConfig,
    setSpeciesConfig,
    getAchievements,
    setAchievements,
    claimOrphansIfSeedOwner,
    liveTokenCreate,
    liveTokenResolve,
    liveUsers,
    claimForDesktop,
    liveTokenRevoke
  }
}

export type Settings = ReturnType<typeof makeSettings>
