// The tables, and every step from any older version of them. Runs at each start; safe to run again.

import type { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { STAT_MAX } from '../domain.js'

export const migrate = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
    CREATE TABLE IF NOT EXISTS enclos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      fuel_serenityMinus INTEGER NOT NULL DEFAULT 0,
      fuel_serenityPlus INTEGER NOT NULL DEFAULT 0,
      fuel_endurance INTEGER NOT NULL DEFAULT 0,
      fuel_maturite INTEGER NOT NULL DEFAULT 0,
      fuel_amour INTEGER NOT NULL DEFAULT 0,
      focus TEXT NOT NULL DEFAULT '["endurance","amour"]',
      ticked_at INTEGER NOT NULL DEFAULT 0
    )
  `

    // ── Mounts table. Generalised from the original single-species `dragodinde` table. The species
    //    migration RENAMES dragodinde -> mount FIRST, then every later step targets `mount`. This
    //    must work for a FRESH db, a renamed pre-multi-user db (data.remote-snapshot.db), AND an
    //    already-multi-user db (data.db), idempotently. ──
    const tbls = yield* sql<{
      name: string
    }>`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dragodinde','mount')`
    const haveTbl = new Set(tbls.map((t) => t.name))
    if (haveTbl.has('dragodinde') && haveTbl.has('mount')) {
      // Half-migrated: refuse to guess which is canonical.
      return yield* Effect.die(
        new Error(
          'Repo migration: both `dragodinde` and `mount` tables exist — manual intervention needed'
        )
      )
    }
    if (haveTbl.has('dragodinde')) {
      yield* sql`ALTER TABLE dragodinde RENAME TO mount`
    } else if (!haveTbl.has('mount')) {
      // Fresh db: create the full mount schema directly (nullable enclos_id + all columns).
      yield* sql`
      CREATE TABLE mount (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        enclos_id INTEGER REFERENCES enclos(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        stat_endurance INTEGER NOT NULL DEFAULT 0,
        stat_maturite INTEGER NOT NULL DEFAULT 0,
        stat_amour INTEGER NOT NULL DEFAULT 0,
        stat_serenity INTEGER NOT NULL DEFAULT 0,
        notified INTEGER NOT NULL DEFAULT 0,
        color TEXT NOT NULL DEFAULT '',
        sex TEXT NOT NULL DEFAULT 'F',
        fertile INTEGER NOT NULL DEFAULT 1,
        keeper INTEGER NOT NULL DEFAULT 0,
        parent_a_id INTEGER,
        parent_b_id INTEGER,
        grand_a TEXT,
        grand_b TEXT,
        status TEXT NOT NULL DEFAULT 'fertile',
        species TEXT NOT NULL DEFAULT 'dragodinde',
        user_id TEXT
      )`
    }

    // Recompute the column picture from `mount` (after the rename) — every step below targets mount.
    const mountCols = yield* sql<{
      name: string
      notnull: number
    }>`SELECT name, "notnull" FROM pragma_table_info('mount')`
    const haveCol = new Set(mountCols.map((c) => c.name))
    const ensureCol = (name: string, ddl: string) =>
      haveCol.has(name) ? Effect.void : sql.unsafe(`ALTER TABLE mount ADD COLUMN ${ddl}`)

    yield* ensureCol('color', "color TEXT NOT NULL DEFAULT ''")
    yield* ensureCol('sex', "sex TEXT NOT NULL DEFAULT 'F'")
    yield* ensureCol('fertile', 'fertile INTEGER NOT NULL DEFAULT 1') // legacy, kept for old DBs
    yield* ensureCol('keeper', 'keeper INTEGER NOT NULL DEFAULT 0')
    // 3-state reproduction status (sterile / fertile / feconde), superseding the boolean.
    const addedStatus = !haveCol.has('status')
    yield* ensureCol('status', "status TEXT NOT NULL DEFAULT 'fertile'")
    if (addedStatus) {
      yield* sql`UPDATE mount SET status = CASE
      WHEN fertile = 0 THEN 'sterile'
      WHEN stat_endurance >= ${STAT_MAX} AND stat_maturite >= ${STAT_MAX} AND stat_amour >= ${STAT_MAX} THEN 'feconde'
      ELSE 'fertile' END`
    }

    // Étable rework: enclos_id must be NULLABLE (null = stable) with ON DELETE SET NULL. Old DBs
    // created it NOT NULL + ON DELETE CASCADE — rebuild the table (SQLite can't ALTER a constraint).
    const enclosNotNull = mountCols.find((c) => c.name === 'enclos_id')?.notnull === 1
    if (enclosNotNull) {
      yield* sql`
      CREATE TABLE mount_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        enclos_id INTEGER REFERENCES enclos(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        stat_endurance INTEGER NOT NULL DEFAULT 0,
        stat_maturite INTEGER NOT NULL DEFAULT 0,
        stat_amour INTEGER NOT NULL DEFAULT 0,
        stat_serenity INTEGER NOT NULL DEFAULT 0,
        notified INTEGER NOT NULL DEFAULT 0,
        color TEXT NOT NULL DEFAULT '',
        sex TEXT NOT NULL DEFAULT 'F',
        fertile INTEGER NOT NULL DEFAULT 1,
        keeper INTEGER NOT NULL DEFAULT 0,
        parent_a_id INTEGER,
        parent_b_id INTEGER,
        grand_a TEXT,
        grand_b TEXT,
        status TEXT NOT NULL DEFAULT 'fertile'
      )`
      yield* sql`
      INSERT INTO mount_new
        (id, enclos_id, name, stat_endurance, stat_maturite, stat_amour, stat_serenity, notified,
         color, sex, fertile, keeper, parent_a_id, parent_b_id, grand_a, grand_b, status)
      SELECT id, enclos_id, name, stat_endurance, stat_maturite, stat_amour, stat_serenity, notified,
         color, sex, fertile, keeper, parent_a_id, parent_b_id, grand_a, grand_b, status FROM mount`
      yield* sql`DROP TABLE mount`
      yield* sql`ALTER TABLE mount_new RENAME TO mount`
    }
    yield* ensureCol('parent_a_id', 'parent_a_id INTEGER')
    yield* ensureCol('parent_b_id', 'parent_b_id INTEGER')
    // Grandparent colours, denormalised (Phase: name-encoded lineage / import).
    const addedGrandA = !haveCol.has('grand_a')
    yield* ensureCol('grand_a', 'grand_a TEXT')
    yield* ensureCol('grand_b', 'grand_b TEXT')
    if (addedGrandA) {
      yield* sql`
      UPDATE mount SET grand_a = (SELECT p.color FROM mount p WHERE p.id = mount.parent_a_id)
      WHERE parent_a_id IS NOT NULL
    `
      yield* sql`
      UPDATE mount SET grand_b = (SELECT p.color FROM mount p WHERE p.id = mount.parent_b_id)
      WHERE parent_b_id IS NOT NULL
    `
    }
    // Species discriminator (backfilled 'dragodinde' for every pre-existing row).
    yield* ensureCol('species', "species TEXT NOT NULL DEFAULT 'dragodinde'")

    // Succès table. Final shape is the per-(user, species, colour) composite PK. Chain the rebuilds
    // so a pre-multi-user single-PK (color only) table goes legacy → (user_id,color) → 3-col in one
    // boot; fresh dbs get the 3-col directly.
    yield* sql`CREATE TABLE IF NOT EXISTS achievement (user_id TEXT, species TEXT NOT NULL DEFAULT 'dragodinde', color TEXT NOT NULL, PRIMARY KEY (user_id, species, color))`
    const achCols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('achievement')`
    const achHas = new Set(achCols.map((c) => c.name))
    if (!achHas.has('user_id')) {
      // legacy single-PK (color) → (user_id, color); orphan rows carry user_id NULL.
      yield* sql`ALTER TABLE achievement RENAME TO achievement_old`
      yield* sql`CREATE TABLE achievement (user_id TEXT, color TEXT NOT NULL, PRIMARY KEY (user_id, color))`
      yield* sql`INSERT INTO achievement (user_id, color) SELECT NULL, color FROM achievement_old`
      yield* sql`DROP TABLE achievement_old`
    }
    if (!achHas.has('species')) {
      // (user_id, color) → (user_id, species, color); backfill species 'dragodinde'.
      yield* sql`ALTER TABLE achievement RENAME TO achievement_old2`
      yield* sql`CREATE TABLE achievement (user_id TEXT, species TEXT NOT NULL DEFAULT 'dragodinde', color TEXT NOT NULL, PRIMARY KEY (user_id, species, color))`
      yield* sql`INSERT INTO achievement (user_id, species, color) SELECT user_id, 'dragodinde', color FROM achievement_old2`
      yield* sql`DROP TABLE achievement_old2`
    }
    // The first mount seen of the colour (game uuid): says if it was born here. NULL: from before.
    if (!achHas.has('uuid')) yield* sql`ALTER TABLE achievement ADD COLUMN uuid TEXT`

    // ── Multi-user: every cheptel table carries the owning user (a Better Auth user id). Pre-existing
    //    rows get user_id = NULL (orphans); the seed owner claims them on first login. ──
    const enclosCols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('enclos')`
    if (!enclosCols.some((c) => c.name === 'user_id'))
      yield* sql.unsafe(`ALTER TABLE enclos ADD COLUMN user_id TEXT`)
    if (!haveCol.has('user_id')) yield* sql.unsafe(`ALTER TABLE mount ADD COLUMN user_id TEXT`)
    yield* sql`CREATE INDEX IF NOT EXISTS idx_enclos_user ON enclos(user_id)`
    yield* sql`DROP INDEX IF EXISTS idx_dragodinde_user` // renamed alongside the table
    yield* sql`CREATE INDEX IF NOT EXISTS idx_mount_user ON mount(user_id)`
    // Elapsed-time model: per-enclos last-tick timestamp. Existing enclos start "now" so they don't
    // replay history on the first sweep.
    if (!enclosCols.some((c) => c.name === 'ticked_at'))
      yield* sql.unsafe(`ALTER TABLE enclos ADD COLUMN ticked_at INTEGER NOT NULL DEFAULT 0`)
    yield* sql`UPDATE enclos SET ticked_at = ${Date.now()} WHERE ticked_at = 0`

    // Per-user app settings (Discord webhook, encrypted AI key, per-species planner config).
    yield* sql`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY NOT NULL,
      webhook_url TEXT NOT NULL DEFAULT '',
      ai_key_enc TEXT,
      species_config TEXT NOT NULL DEFAULT '{}'
    )
  `
    const usCols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('user_settings')`
    if (!usCols.some((c) => c.name === 'species_config'))
      yield* sql.unsafe(
        `ALTER TABLE user_settings ADD COLUMN species_config TEXT NOT NULL DEFAULT '{}'`
      )

    // ── Live sync ─────────────────────────────────────────────────────────────
    // game_uuid is the identity anchor: mounts are matched on it, never on the name.
    yield* ensureCol('game_uuid', 'game_uuid TEXT')
    yield* ensureCol('level', 'level INTEGER')
    yield* ensureCol('xp', 'xp INTEGER')
    yield* ensureCol('missed', 'missed INTEGER NOT NULL DEFAULT 0')
    yield* ensureCol('gone', 'gone INTEGER NOT NULL DEFAULT 0')
    yield* ensureCol('synced_at', 'synced_at INTEGER')
    // From another player: when it was first seen. 0: the player's own, as every row from before.
    yield* ensureCol('received', 'received INTEGER NOT NULL DEFAULT 0')
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_mount_game_uuid ON mount(user_id, game_uuid) WHERE game_uuid IS NOT NULL`
    const enclosLive = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('enclos')`
    if (!enclosLive.some((c) => c.name === 'fuel_xp'))
      yield* sql.unsafe(`ALTER TABLE enclos ADD COLUMN fuel_xp INTEGER NOT NULL DEFAULT 0`)
    if (!enclosLive.some((c) => c.name === 'game_id'))
      yield* sql.unsafe(`ALTER TABLE enclos ADD COLUMN game_id TEXT`)
    if (!enclosLive.some((c) => c.name === 'synced_at'))
      yield* sql.unsafe(`ALTER TABLE enclos ADD COLUMN synced_at INTEGER`)
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_enclos_game_id ON enclos(user_id, game_id) WHERE game_id IS NOT NULL`
    // The raising pipeline's running wave, one per user and species (core/pipeline.ts).
    yield* sql`CREATE TABLE IF NOT EXISTS pipeline_wave (user_id TEXT NOT NULL, species TEXT NOT NULL, wave TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, species))`
    // Breeding and cloning runs, so a restart resumes them where they were.
    yield* sql`CREATE TABLE IF NOT EXISTS pipeline_run (user_id TEXT NOT NULL, species TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, species, kind))`
    // The autopilot (src/Cycle.ts): raise → breed → raise …, one row per species.
    yield* sql`CREATE TABLE IF NOT EXISTS pipeline_cycle (user_id TEXT NOT NULL, species TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, species))`
    // An autopilot with nothing left to do used to stop: it now stays on, dry.
    yield* sql`
      UPDATE pipeline_cycle
      SET state = json_set(json_remove(state, '$.last'), '$.on', json('true'), '$.dry', json('true'),
                           '$.message', 'plus rien à accoupler, cloner ou élever')
      WHERE state ->> '$.message' = 'terminé : plus rien à accoupler, cloner ou élever'`
    // A mount no longer in the game is in no paddock either (it used to keep its enclos and a slot).
    yield* sql`UPDATE mount SET enclos_id = NULL WHERE gone = 1 AND enclos_id IS NOT NULL`

    yield* sql`
    CREATE TABLE IF NOT EXISTS live_token (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      build TEXT
    )
  `
    yield* sql`
    CREATE TABLE IF NOT EXISTS live_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      build TEXT,
      kind TEXT,
      body TEXT,
      observed_at INTEGER NOT NULL
    )
  `
    yield* sql`CREATE INDEX IF NOT EXISTS idx_live_event_user ON live_event(user_id, id DESC)`
    // Learned type-name → kind bindings, per client build (names reshuffle every patch).
    yield* sql`
    CREATE TABLE IF NOT EXISTS live_build (
      build TEXT NOT NULL,
      type TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (build, type)
    )
  `
    // The command queue the agent drains. One row per in-game action.
    yield* sql`
    CREATE TABLE IF NOT EXISTS live_command (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      species TEXT NOT NULL DEFAULT 'dragodinde',
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      leased_at INTEGER,
      acked_at INTEGER
    )
  `
    yield* sql`CREATE INDEX IF NOT EXISTS idx_live_command_pending ON live_command(user_id, state, id)`
    {
      // What the game gave back for a command (a breeding's children), as JSON.
      const cols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('live_command')`
      if (!cols.some((c) => c.name === 'result'))
        yield* sql`ALTER TABLE live_command ADD COLUMN result TEXT`
    }
    // Messages for Discord, one row per event: queued → sending → sent | lost | expired.
    yield* sql`
    CREATE TABLE IF NOT EXISTS discord_outbox (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      settled_at INTEGER,
      PRIMARY KEY (user_id, key)
    )
  `
    // The problems already said on Discord (src/Alerts.ts).
    yield* sql`CREATE TABLE IF NOT EXISTS alert_state (user_id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL)`
    yield* sql`
    CREATE TABLE IF NOT EXISTS live_drift (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      mount_uuid TEXT NOT NULL,
      field TEXT NOT NULL,
      projected REAL,
      observed REAL,
      at INTEGER NOT NULL
    )
  `
  })
