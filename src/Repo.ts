import { createHash, randomBytes } from 'node:crypto'
import {
  buildName,
  byNameOf,
  type CloneOutcomeRows,
  type CloneReport,
  cloneSurvivor,
  purgeable,
  type LiveEnclos,
  type LiveMount,
  type LiveState,
  mergeSpeciesConfig,
  normalizeSpecies,
  type Patch,
  type Wave,
  parseName,
  SPECIES,
  type Species,
  type SpeciesConfig
} from '@dd/core'
import { colourIdToName } from '@dd/protocol'
import { SqlClient } from '@effect/sql'
import { Effect, FiberRef, Option } from 'effect'
import { decryptSecret, encryptSecret } from './crypto.js'
import {
  advanceEnclos,
  clamp,
  DEFAULT_FOCUS,
  type Enclos,
  emptyFuel,
  FOCUSABLE,
  type FocusKey,
  FUEL_KEYS,
  FUEL_MAX,
  type FuelKey,
  focusAllMaxed,
  MAX_DRAGODINDES,
  MAX_ENCLOS,
  MAX_FOCUS,
  MAX_STABLE,
  type Mount,
  type ReproStatus,
  reproStatus,
  SERENITY_MAX,
  SERENITY_MIN,
  type Sex,
  STAT_MAX,
  type StatKey
} from './domain.js'
import { currentUserId, requireUserId } from './tenant.js'

interface EnclosRow {
  readonly id: number
  readonly name: string
  readonly fuel_serenityMinus: number
  readonly fuel_serenityPlus: number
  readonly fuel_endurance: number
  readonly fuel_maturite: number
  readonly fuel_amour: number
  readonly fuel_xp?: number | null
  readonly focus: string
  readonly ticked_at: number // wall-clock ms of the last persisted tick (elapsed-time model)
  readonly user_id: string | null
  readonly game_id?: string | null
  readonly synced_at?: number | null
}

interface DragoRow {
  readonly id: number
  readonly species: string // 'dragodinde' | 'muldo' | 'volkorne' (backfilled 'dragodinde')
  readonly enclos_id: number | null
  readonly name: string
  readonly stat_endurance: number
  readonly stat_maturite: number
  readonly stat_amour: number
  readonly stat_serenity: number
  readonly notified: number
  readonly color: string
  readonly sex: string
  readonly fertile: number // legacy boolean column, superseded by `status`
  readonly status: string | null
  readonly keeper: number
  readonly parent_a_id: number | null
  readonly parent_b_id: number | null
  readonly grand_a: string | null
  readonly grand_b: string | null
  readonly game_uuid: string | null
  readonly level: number | null
  readonly xp: number | null
  readonly missed: number
  readonly gone: number
  readonly synced_at?: number | null
}

/** Normalise a stored status, falling back to the legacy `fertile` boolean for old rows. */
const statusFromRow = (r: DragoRow): ReproStatus => {
  if (r.status === 'sterile' || r.status === 'fertile' || r.status === 'feconde') return r.status
  return (r.fertile ?? 1) === 0 ? 'sterile' : 'feconde'
}

const mountFromRow = (r: DragoRow): Mount => ({
  id: r.id,
  species: normalizeSpecies(r.species),
  name: r.name,
  stats: {
    endurance: r.stat_endurance,
    maturite: r.stat_maturite,
    amour: r.stat_amour,
    serenity: r.stat_serenity
  },
  notified: r.notified === 1,
  color: r.color ?? '',
  sex: (r.sex === 'M' ? 'M' : 'F') as Sex,
  status: statusFromRow(r),
  keeper: (r.keeper ?? 0) === 1,
  enclosId: r.enclos_id ?? null,
  gameUuid: r.game_uuid ?? null,
  ...((r.gone ?? 0) === 1 ? { gone: true } : {}),
  parentA: r.parent_a_id ?? null,
  parentB: r.parent_b_id ?? null,
  grandparents: [r.grand_a, r.grand_b].filter((c): c is string => !!c)
})

const fuelFromRow = (r: EnclosRow): Record<FuelKey, number> => ({
  serenityMinus: r.fuel_serenityMinus,
  serenityPlus: r.fuel_serenityPlus,
  endurance: r.fuel_endurance,
  maturite: r.fuel_maturite,
  amour: r.fuel_amour,
  xp: r.fuel_xp ?? 0
})

export interface EnclosPatch {
  readonly name?: string
  readonly fuel?: Partial<Record<FuelKey, number>>
  readonly focus?: ReadonlyArray<string>
}

export interface DragoPatch {
  readonly name?: string
  readonly stats?: Partial<Record<StatKey, number>>
  readonly color?: string
  readonly sex?: Sex
  readonly status?: ReproStatus
  readonly keeper?: boolean
  readonly grandparents?: ReadonlyArray<string>
}

/** One mount to bulk-import (decoded from an in-game name, with fertility from the screen). The
 *  species is supplied once to importMounts (import is species-scoped), not per row. */
export interface ImportRow {
  readonly name?: string
  readonly color: string
  readonly sex: Sex
  readonly status?: ReproStatus
  readonly keeper?: boolean
  readonly grandparents?: ReadonlyArray<string>
}

export interface SeedInput {
  readonly species?: Species
  readonly color?: string
  readonly sex?: Sex
  readonly status?: ReproStatus
  readonly name?: string
}

/** Record one breeding: a baby of `color`/`sex` (born to the stable) whose parents are sterilised.
 *  The baby's species is derived from the parents (same-species only). */
export interface CrossInput {
  readonly parentAId: number
  readonly parentBId: number
  readonly color: string
  readonly sex: Sex
  readonly name?: string
}

/** Record one clonage: two same-generation steriles go in, ONE survives. The survivor (chosen by
 *  the user) is refreshed to fertile keeping its own sex/colour/lineage; the other is consumed. */
export interface CloneInput {
  readonly survivorId: number // the mount that comes back (refreshed to fertile)
  readonly consumedId: number // the mount destroyed by the clonage
}

export interface CompletedItem {
  readonly kind: 'focus' | 'feconde' // focus goals maxed, or just became féconde (ready to breed)
  readonly enclosName: string
  readonly focus: ReadonlyArray<FocusKey>
  readonly mount: Mount
}

/** A sweep's completions for one user — routed to that user's own webhook. */
export interface SweepGroup {
  readonly userId: string
  readonly items: ReadonlyArray<CompletedItem>
}

// Keep only valid focus keys, capped to the last MAX_FOCUS (rolling: newest win).
const sanitizeFocus = (input: ReadonlyArray<string>): ReadonlyArray<FocusKey> => {
  const valid = input.filter((f): f is FocusKey => (FOCUSABLE as ReadonlyArray<string>).includes(f))
  return valid.slice(Math.max(0, valid.length - MAX_FOCUS))
}

// Re-derive a mount's done-state from its stats + the enclos focus. Notifications fire only on a
// tick transition, so an edit that already satisfies the goal is marked done (no ping); one that
// drops below re-arms.
const withDoneState = (d: Mount, focus: ReadonlyArray<FocusKey>): Mount => ({
  ...d,
  notified: focusAllMaxed(focus, d.stats)
})

const changed = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b)

/** SHA-256 of an agent bearer token; only the hash is stored. */
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Row → live projection (facts only; app intent is not represented). */
const liveMountFromRow = (r: DragoRow): LiveMount => ({
  id: r.id,
  gameUuid: r.game_uuid ?? null,
  species: normalizeSpecies(r.species),
  name: r.name,
  colour: r.color ?? '',
  sex: (r.sex === 'M' ? 'M' : 'F') as Sex,
  status: statusFromRow(r),
  stats: {
    endurance: r.stat_endurance,
    maturite: r.stat_maturite,
    amour: r.stat_amour,
    serenity: r.stat_serenity
  },
  keeper: (r.keeper ?? 0) === 1,
  enclosId: r.enclos_id ?? null,
  grandparents: [r.grand_a, r.grand_b].filter((c): c is string => !!c),
  level: r.level ?? null,
  xp: r.xp ?? null,
  missed: r.missed ?? 0,
  gone: (r.gone ?? 0) === 1
})

/** One in-game tick = 10s (override with TICK_MS). The elapsed-time model quantizes wall-clock
 *  time into this many-ms ticks. */
const TICK_MS = Number(process.env.TICK_MS) || 10000

export class Repo extends Effect.Service<Repo>()('app/Repo', {
  effect: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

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
      yield* Effect.die(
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
    // The autopilot (src/Cycle.ts): raise → breed → raise …, one row per species.
    yield* sql`CREATE TABLE IF NOT EXISTS pipeline_cycle (user_id TEXT NOT NULL, species TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, species))`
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
      if (!cols.some((c) => c.name === 'result')) yield* sql`ALTER TABLE live_command ADD COLUMN result TEXT`
    }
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

    const writeEnclos = (e: Enclos) => sql`
      UPDATE enclos SET
        name = ${e.name},
        fuel_serenityMinus = ${e.fuel.serenityMinus},
        fuel_serenityPlus = ${e.fuel.serenityPlus},
        fuel_endurance = ${e.fuel.endurance},
        fuel_maturite = ${e.fuel.maturite},
        fuel_amour = ${e.fuel.amour},
        fuel_xp = ${e.fuel.xp ?? 0},
        focus = ${JSON.stringify(e.focus)}
      WHERE id = ${e.id}
    `

    const writeDrago = (d: Mount) => sql`
      UPDATE mount SET
        name = ${d.name},
        stat_endurance = ${d.stats.endurance},
        stat_maturite = ${d.stats.maturite},
        stat_amour = ${d.stats.amour},
        stat_serenity = ${d.stats.serenity},
        notified = ${d.notified ? 1 : 0},
        color = ${d.color},
        sex = ${d.sex},
        status = ${d.status},
        fertile = ${d.status === 'sterile' ? 0 : 1},
        keeper = ${d.keeper ? 1 : 0},
        parent_a_id = ${d.parentA},
        parent_b_id = ${d.parentB},
        grand_a = ${d.grandparents[0] ?? null},
        grand_b = ${d.grandparents[1] ?? null}
      WHERE id = ${d.id}
    `

    interface InsertOpts {
      readonly species: Species
      readonly name?: string // omitted -> auto-named from the convention (colour+sex+keeper+grandparents)
      readonly enclosId?: number | null // default null = born into the stable
      readonly color?: string
      readonly sex?: Sex
      readonly status?: ReproStatus
      readonly keeper?: boolean
      readonly parentA?: number | null
      readonly parentB?: number | null
      readonly grandparents?: ReadonlyArray<string>
    }
    const insertDrago = (opts: InsertOpts) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const species = opts.species
        const gps = opts.grandparents ?? []
        const status = opts.status ?? 'fertile'
        const sex: Sex = opts.sex ?? 'F'
        // Auto-name from the in-game convention (species-scoped) when no explicit name is given.
        const name =
          opts.name?.trim() ||
          (opts.color
            ? buildName(species, {
                color: opts.color,
                sex,
                keeper: opts.keeper ?? false,
                grandparents: gps
              })
            : SPECIES[species].label)
        const rows = yield* sql<DragoRow>`
          INSERT INTO mount
            (user_id, species, enclos_id, name, color, sex, status, fertile, keeper, parent_a_id, parent_b_id, grand_a, grand_b)
          VALUES (
            ${uid}, ${species}, ${opts.enclosId ?? null}, ${name}, ${opts.color ?? ''}, ${sex},
            ${status}, ${status === 'sterile' ? 0 : 1}, ${opts.keeper ? 1 : 0},
            ${opts.parentA ?? null}, ${opts.parentB ?? null}, ${gps[0] ?? null}, ${gps[1] ?? null}
          ) RETURNING *
        `
        // Registering a mount of a colour means you've obtained it in-game → unlock its succès for
        // this user+species (idempotent) so the planner stops counting it.
        if (opts.color && byNameOf(species).has(opts.color))
          yield* sql`INSERT OR IGNORE INTO achievement (user_id, species, color) VALUES (${uid}, ${species}, ${opts.color})`
        return mountFromRow(rows[0])
      })

    /** Build the enclos list (with their mounts). userFilter null = everyone (the system/ticker view). */
    const loadEnclos = (userFilter: string | null) =>
      Effect.gen(function* () {
        const enclosRows =
          userFilter === null
            ? yield* sql<EnclosRow>`SELECT * FROM enclos ORDER BY id`
            : yield* sql<EnclosRow>`SELECT * FROM enclos WHERE user_id = ${userFilter} ORDER BY id`
        const mountRows =
          userFilter === null
            ? yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id IS NOT NULL ORDER BY id`
            : yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id IS NOT NULL AND user_id = ${userFilter} ORDER BY id`
        const byEnclos = new Map<number, Array<Mount>>()
        for (const r of mountRows) {
          if (r.enclos_id == null) continue
          const list = byEnclos.get(r.enclos_id) ?? []
          list.push(mountFromRow(r))
          byEnclos.set(r.enclos_id, list)
        }
        const now = Date.now()
        return enclosRows.map((r): Enclos => {
          const e: Enclos = {
            id: r.id,
            name: r.name,
            fuel: fuelFromRow(r),
            focus: sanitizeFocus(JSON.parse(r.focus) as ReadonlyArray<string>),
            gameId: r.game_id ?? null,
            mounts: byEnclos.get(r.id) ?? []
          }
          // Project forward by the ticks elapsed since the last persisted tick — WITHOUT writing.
          const nTicks = Math.floor((now - (r.ticked_at ?? now)) / TICK_MS)
          return nTicks > 0 ? advanceEnclos(e, nTicks).enclos : e
        })
      })

    const all = Effect.gen(function* () {
      const uid = yield* requireUserId
      let list = yield* loadEnclos(uid)
      if (list.length === 0) {
        yield* createEnclos
        list = yield* loadEnclos(uid)
      }
      return list
    })

    /** The stable: this user's mounts not currently placed in an enclos. */
    const stable = Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows =
        yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id IS NULL AND user_id = ${uid} ORDER BY id`
      return rows.map(mountFromRow)
    })
    /** Every mount this user owns, wherever it lives (for the recommender / AI inventory). */
    const allMounts = Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<DragoRow>`SELECT * FROM mount WHERE user_id = ${uid} ORDER BY id`
      return rows.map(mountFromRow)
    })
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
    /** The mounts still in the game: every planner reads these, never the ones marked gone. */
    const herd = Effect.map(allMounts, (ms) => ms.filter((m) => !m.gone))

    const countEnclos = Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{
        n: number
      }>`SELECT COUNT(*) AS n FROM enclos WHERE user_id = ${uid}`
      return rows[0]?.n ?? 0
    })
    const countDragos = (enclosId: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{
          n: number
        }>`SELECT COUNT(*) AS n FROM mount WHERE enclos_id = ${enclosId} AND user_id = ${uid}`
        return rows[0]?.n ?? 0
      })
    const countStable = Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{
        n: number
      }>`SELECT COUNT(*) AS n FROM mount WHERE enclos_id IS NULL AND user_id = ${uid}`
      return rows[0]?.n ?? 0
    })

    const createEnclos = Effect.gen(function* () {
      const uid = yield* requireUserId
      if ((yield* countEnclos) >= MAX_ENCLOS) return Option.none<Enclos>()
      const rows = yield* sql<{ id: number }>`
        INSERT INTO enclos (name, user_id, ticked_at) VALUES (${'Enclosure'}, ${uid}, ${Date.now()}) RETURNING id
      `
      const id = rows[0].id
      yield* sql`UPDATE enclos SET name = ${`Enclosure ${id}`} WHERE id = ${id}`
      return Option.some<Enclos>({
        id,
        name: `Enclosure ${id}`,
        fuel: emptyFuel(),
        focus: DEFAULT_FOCUS,
        mounts: [] // starts empty
      })
    })

    const removeEnclos = (id: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        if ((yield* countEnclos) <= 1) return false
        // Mounts inside go back to the stable (not destroyed) — they're your collection.
        yield* sql`UPDATE mount SET enclos_id = NULL WHERE enclos_id = ${id} AND user_id = ${uid}`
        yield* sql`DELETE FROM enclos WHERE id = ${id} AND user_id = ${uid}`
        return true
      })

    const patchEnclos = (id: number, body: EnclosPatch) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows =
          yield* sql<EnclosRow>`SELECT * FROM enclos WHERE id = ${id} AND user_id = ${uid}`
        if (!rows[0]) return false
        let r = rows[0]

        // Settle the ticks elapsed on the CURRENT fuel/focus and rebase ticked_at to now BEFORE
        // applying the edit. The read-projection replays (now - ticked_at) ticks against whatever
        // fuel/focus it finds; without rebasing, a freshly-set fuel value (or a freshly-checked
        // bar) gets replayed across the whole gap since the last tick and instant-fills the gauges.
        // That gap grows unbounded while an enclos sits idle (the sweep skips ticked_at for idle
        // enclos) and is huge after a DB sync/restore — so a manual edit must take effect from now
        // forward, never retroactively. Persist the genuinely-earned gains first so none are lost.
        const now = Date.now()
        const nTicks = Math.floor((now - (r.ticked_at ?? now)) / TICK_MS)
        if (nTicks > 0) {
          const dragos =
            yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id = ${id} ORDER BY id`
          const before: Enclos = {
            id: r.id,
            name: r.name,
            fuel: fuelFromRow(r),
            focus: sanitizeFocus(JSON.parse(r.focus) as ReadonlyArray<string>),
            gameId: r.game_id ?? null,
            mounts: dragos.map(mountFromRow)
          }
          const settled = advanceEnclos(before, nTicks).enclos
          yield* writeEnclos(settled)
          for (let i = 0; i < settled.mounts.length; i++)
            if (changed(before.mounts[i], settled.mounts[i])) yield* writeDrago(settled.mounts[i])
          r = (yield* sql<EnclosRow>`SELECT * FROM enclos WHERE id = ${id}`)[0]
        }

        const fuel = fuelFromRow(r)
        if (body.fuel) {
          for (const k of FUEL_KEYS) {
            const v = body.fuel[k]
            if (v != null) fuel[k] = clamp(Number(v) || 0, 0, FUEL_MAX)
          }
        }
        const focus = Array.isArray(body.focus)
          ? sanitizeFocus(body.focus)
          : sanitizeFocus(JSON.parse(r.focus) as ReadonlyArray<string>)
        const name = typeof body.name === 'string' ? body.name.slice(0, 40) : r.name
        yield* writeEnclos({ id, name, fuel, focus, mounts: [] })
        yield* sql`UPDATE enclos SET ticked_at = ${now} WHERE id = ${id}`
        // A bound enclos whose bars the player changed in the app: ask the game for the same bars.
        // Reconcile writes focus with its own SQL, so a change read from the game never echoes.
        const before = sanitizeFocus(JSON.parse(rows[0].focus) as ReadonlyArray<string>)
        const paddock = Number(r.game_id)
        if (
          Array.isArray(body.focus) &&
          Number.isInteger(paddock) &&
          paddock > 0 &&
          changed([...before].sort(), [...focus].sort())
        )
          yield* enqueueCommands('dragodinde', [
            { kind: 'focus', payload: { paddock, bars: focus } }
          ])

        // Focus changed -> resync each mount's done-state (re-arm if newly unsatisfied; mark
        // satisfied if it already meets the new focus -> no ping).
        if (Array.isArray(body.focus)) {
          const dragos =
            yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id = ${id} AND user_id = ${uid}`
          for (const dr of dragos) {
            const d = mountFromRow(dr)
            const synced = withDoneState(d, focus)
            if (synced.notified !== d.notified) yield* writeDrago(synced)
          }
        }
        return true
      })

    /** Seed one mount into the stable (no enclos). */
    const addDrago = (seed?: SeedInput) =>
      Effect.gen(function* () {
        const n = yield* countStable
        if (n >= MAX_STABLE) return Option.none<Mount>()
        const created = yield* insertDrago({
          species: seed?.species ?? 'dragodinde',
          name: seed?.name, // undefined -> insertDrago auto-names from the convention
          color: seed?.color,
          sex: seed?.sex,
          status: seed?.status
        })
        return Option.some(created)
      })

    /** Record a real breeding: baby born into the stable; both parents become sterile AND are
     * auto-evicted from any enclos back to the stable. Same-species only. */
    const recordCross = (input: CrossInput) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const uid = yield* requireUserId
          const parents = yield* sql<DragoRow>`
            SELECT * FROM mount WHERE id IN (${input.parentAId}, ${input.parentBId}) AND user_id = ${uid}
          `
          const a = parents.find((p) => p.id === input.parentAId)
          const b = parents.find((p) => p.id === input.parentBId)
          if (!a || !b) return Option.none<Mount>()
          // Only FÉCONDE mounts can breed; refuse anything else. Keepers are trophies — never breed.
          if (statusFromRow(a) !== 'feconde' || statusFromRow(b) !== 'feconde')
            return Option.none<Mount>()
          if (a.keeper === 1 || b.keeper === 1) return Option.none<Mount>()
          // Same-species only — you cannot cross a dragodinde with a muldo/volkorne.
          const species = normalizeSpecies(a.species)
          if (species !== normalizeSpecies(b.species)) return Option.none<Mount>()
          if ((yield* countStable) >= MAX_STABLE) return Option.none<Mount>()
          const baby = yield* insertDrago({
            species,
            name: input.name, // auto-named from colour + sex + grandparents (parents' colours)
            color: input.color,
            sex: input.sex,
            status: 'fertile', // a newborn isn't féconde yet — its gauges must be raised first
            parentA: input.parentAId,
            parentB: input.parentBId,
            grandparents: [a.color, b.color].filter((c) => !!c)
          })
          yield* sql`UPDATE mount SET status = 'sterile', fertile = 0, enclos_id = NULL
                     WHERE id IN (${input.parentAId}, ${input.parentBId}) AND user_id = ${uid}`
          return Option.some(baby)
        })
      )

    /** Record a clonage: two same-generation steriles go in, ONE survives. Same-species only. */
    const recordClone = (input: CloneInput) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.survivorId === input.consumedId) return Option.none<Mount>()
          const uid = yield* requireUserId
          const rows = yield* sql<DragoRow>`
            SELECT * FROM mount WHERE id IN (${input.survivorId}, ${input.consumedId}) AND user_id = ${uid}
          `
          const survivor = rows.find((p) => p.id === input.survivorId)
          const consumed = rows.find((p) => p.id === input.consumedId)
          if (!survivor || !consumed) return Option.none<Mount>()
          // Both must be STÉRILE, never keepers, SAME species, and of the SAME generation.
          if (statusFromRow(survivor) !== 'sterile' || statusFromRow(consumed) !== 'sterile')
            return Option.none<Mount>()
          if (survivor.keeper === 1 || consumed.keeper === 1) return Option.none<Mount>()
          const species = normalizeSpecies(survivor.species)
          if (species !== normalizeSpecies(consumed.species)) return Option.none<Mount>()
          const byName = byNameOf(species)
          const genOf = (c: string | null) => (c ? (byName.get(c)?.gen ?? 0) : 0)
          const gen = genOf(survivor.color)
          if (gen === 0 || gen !== genOf(consumed.color)) return Option.none<Mount>()
          // Consume the other; refresh the survivor in place (fertile again, gauges to 0).
          yield* sql`DELETE FROM mount WHERE id = ${input.consumedId} AND user_id = ${uid}`
          yield* sql`
            UPDATE mount
            SET status = 'fertile', fertile = 1, notified = 0,
                stat_endurance = 0, stat_maturite = 0, stat_amour = 0, stat_serenity = 0
            WHERE id = ${input.survivorId} AND user_id = ${uid}
          `
          const after =
            yield* sql<DragoRow>`SELECT * FROM mount WHERE id = ${input.survivorId} AND user_id = ${uid}`
          return Option.some(mountFromRow(after[0]))
        })
      )

    /** Bulk-insert mounts of ONE species (import is species-scoped). enclosId null → straight into
     * the stable; a valid enclos id fills that enclos to its 10-cap then spills into the stable. */
    const importMounts = (
      mounts: ReadonlyArray<ImportRow>,
      enclosId: number | null,
      species: Species
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const uid = yield* requireUserId
          let target = enclosId
          if (target !== null) {
            const exists = yield* sql<{
              id: number
            }>`SELECT id FROM enclos WHERE id = ${target} AND user_id = ${uid}`
            if (!exists[0]) target = null // unknown/foreign enclos → fall back to the stable
          }
          let inEnclos = target !== null ? yield* countDragos(target) : 0
          let inStable = yield* countStable
          const created: Mount[] = []
          let toEnclos = 0
          let skipped = 0
          for (const r of mounts) {
            let place: number | null
            if (target !== null && inEnclos < MAX_DRAGODINDES) {
              place = target
              inEnclos++
              toEnclos++
            } else if (inStable < MAX_STABLE) {
              place = null
              inStable++
            } else {
              skipped++
              continue
            }
            const d = yield* insertDrago({
              species,
              enclosId: place,
              name: r.name, // undefined (e.g. AI-recorded capture) -> convention name
              color: r.color,
              sex: r.sex,
              status: r.status,
              keeper: r.keeper,
              grandparents: r.grandparents
            })
            created.push(d)
          }
          return { created, skipped, toEnclos }
        })
      )

    /** Move a mount to an enclos (validated against its 10-cap) or back to the stable (enclosId
     * null). Returns None if the mount/enclos is missing or the target enclos is full. */
    /** A move made in the app on a game-linked mount becomes a game move for the companion: étable =
     *  destination 0, a bound enclos = its game index. Unbound enclos or unlinked mounts stay
     *  app-only. Only `moveDrago`/`moveMany` call this — reconcile writes locations directly, so a
     *  move the game reported never echoes back as a command. */
    /** App moves → game moves, for linked mounts. `from` is the enclos each mount left (null =
     *  étable); it rides along as the game paddock (0 = étable) so the companion can open that
     *  paddock to find a mount it cannot see. Unbound enclos on either side: app-only. */
    const queueGameMoves = (
      moves: ReadonlyArray<{ readonly id: number; readonly from: number | null }>,
      enclosId: number | null
    ) =>
      Effect.gen(function* () {
        if (!moves.length) return
        const uid = yield* requireUserId
        const enclos = yield* sql<{ id: number; game_id: string | null }>`
          SELECT id, game_id FROM enclos WHERE user_id = ${uid}`
        const gameOf = (id: number | null): number | undefined => {
          if (id === null) return 0
          const g = Number(enclos.find((e) => e.id === id)?.game_id)
          return Number.isInteger(g) && g > 0 ? g : undefined
        }
        const destination = gameOf(enclosId)
        if (destination === undefined) return
        const fromById = new Map(moves.map((m) => [m.id, m.from]))
        const rows = yield* sql<{ id: number; species: string; game_uuid: string | null }>`
          SELECT id, species, game_uuid FROM mount
          WHERE user_id = ${uid} AND id IN ${sql.in(moves.map((m) => m.id))}`
        for (const r of rows) {
          if (!r.game_uuid) continue
          const from = gameOf(fromById.get(r.id) ?? null)
          yield* enqueueCommands(normalizeSpecies(r.species), [
            {
              kind: 'move',
              payload: { uuid: r.game_uuid, destination, ...(from !== undefined ? { from } : {}) }
            }
          ])
        }
      })

    const moveDrago = (id: number, enclosId: number | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const uid = yield* requireUserId
          const rows =
            yield* sql<DragoRow>`SELECT * FROM mount WHERE id = ${id} AND user_id = ${uid}`
          if (!rows[0]) return Option.none<Mount>()
          if (enclosId !== null) {
            const exists = yield* sql<{
              id: number
            }>`SELECT id FROM enclos WHERE id = ${enclosId} AND user_id = ${uid}`
            if (!exists[0]) return Option.none<Mount>()
            if (rows[0].enclos_id !== enclosId && (yield* countDragos(enclosId)) >= MAX_DRAGODINDES)
              return Option.none<Mount>()
          }
          yield* sql`UPDATE mount SET enclos_id = ${enclosId} WHERE id = ${id} AND user_id = ${uid}`
          if (rows[0].enclos_id !== enclosId)
            yield* queueGameMoves([{ id, from: rows[0].enclos_id ?? null }], enclosId)
          const after =
            yield* sql<DragoRow>`SELECT * FROM mount WHERE id = ${id} AND user_id = ${uid}`
          return Option.some(mountFromRow(after[0]))
        })
      )

    const removeDrago = (id: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{
          id: number
        }>`SELECT id FROM mount WHERE id = ${id} AND user_id = ${uid}`
        if (!rows[0]) return false
        yield* sql`DELETE FROM mount WHERE id = ${id} AND user_id = ${uid}`
        return true
      })

    const patchDrago = (id: number, body: DragoPatch) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<DragoRow & { focus: string | null }>`
          SELECT d.*, e.focus AS focus FROM mount d
          LEFT JOIN enclos e ON e.id = d.enclos_id WHERE d.id = ${id} AND d.user_id = ${uid}
        `
        if (!rows[0]) return Option.none<Mount>()
        const focus = sanitizeFocus(JSON.parse(rows[0].focus ?? '[]') as ReadonlyArray<string>)
        const current = mountFromRow(rows[0])
        const stats = { ...current.stats }
        if (body.stats) {
          for (const k of ['endurance', 'maturite', 'amour'] as const) {
            const v = body.stats[k]
            if (v != null) stats[k] = clamp(Number(v) || 0, 0, STAT_MAX)
          }
          if (body.stats.serenity != null)
            stats.serenity = clamp(Number(body.stats.serenity) || 0, SERENITY_MIN, SERENITY_MAX)
        }
        const color = typeof body.color === 'string' ? body.color : current.color
        const sex: Sex = body.sex === 'M' || body.sex === 'F' ? body.sex : current.sex
        const keeper = typeof body.keeper === 'boolean' ? body.keeper : current.keeper
        const grandparents = Array.isArray(body.grandparents)
          ? body.grandparents.filter((c): c is string => typeof c === 'string' && !!c).slice(0, 2)
          : current.grandparents
        // Keep an auto-generated convention name in sync with the patched parts (species-scoped).
        const name =
          typeof body.name === 'string'
            ? body.name.slice(0, 40)
            : color && parseName(current.species, current.name)
              ? buildName(current.species, { color, sex, keeper, grandparents })
              : current.name
        const next = withDoneState(
          {
            ...current,
            name,
            stats,
            color,
            sex,
            status: reproStatus(
              body.status === 'sterile' || body.status === 'fertile' || body.status === 'feconde'
                ? body.status
                : current.status,
              stats
            ),
            keeper,
            grandparents
          },
          focus
        )
        yield* writeDrago(next)
        // A linked mount renamed in the app (by hand, or by the naming convention after a colour,
        // sex or keeper change): rename it in the game too. Reconcile writes names with its own
        // SQL, so a name read from the game never echoes back as a command.
        if (next.name !== current.name && current.gameUuid)
          yield* enqueueCommands(current.species, [
            { kind: 'rename', payload: { uuid: current.gameUuid, name: next.name } }
          ])
        return Option.some(next)
      })

    /** Move many mounts to an enclos (filling to its 10-cap in the given order) or to the stable. */
    const moveMany = (ids: ReadonlyArray<number>, enclosId: number | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const uid = yield* requireUserId
          const movedIds: number[] = []
          const moves: Array<{ id: number; from: number | null }> = []
          let skipped = 0
          if (enclosId === null) {
            for (const id of ids) {
              const cur = yield* sql<{
                id: number
                enclos_id: number | null
              }>`SELECT id, enclos_id FROM mount WHERE id = ${id} AND user_id = ${uid}`
              if (!cur[0]) continue
              yield* sql`UPDATE mount SET enclos_id = NULL WHERE id = ${id} AND user_id = ${uid}`
              movedIds.push(id)
              if (cur[0].enclos_id !== null) moves.push({ id, from: cur[0].enclos_id })
            }
            yield* queueGameMoves(moves, null)
            return { movedIds, skipped }
          }
          const exists = yield* sql<{
            id: number
          }>`SELECT id FROM enclos WHERE id = ${enclosId} AND user_id = ${uid}`
          if (!exists[0]) return { movedIds, skipped: ids.length }
          let count = yield* countDragos(enclosId)
          for (const id of ids) {
            const cur = yield* sql<{
              enclos_id: number | null
            }>`SELECT enclos_id FROM mount WHERE id = ${id} AND user_id = ${uid}`
            if (!cur[0]) continue // gone or not yours
            if (cur[0].enclos_id === enclosId) continue // already there — no-op
            if (count >= MAX_DRAGODINDES) {
              skipped++
              continue
            }
            yield* sql`UPDATE mount SET enclos_id = ${enclosId} WHERE id = ${id} AND user_id = ${uid}`
            count++
            movedIds.push(id)
            moves.push({ id, from: cur[0].enclos_id ?? null })
          }
          yield* queueGameMoves(moves, enclosId)
          return { movedIds, skipped }
        })
      )

    /** Apply one patch (status / keeper / …) to many mounts; returns how many were updated. */
    const patchMany = (ids: ReadonlyArray<number>, patch: DragoPatch) =>
      sql.withTransaction(
        Effect.gen(function* () {
          let n = 0
          for (const id of ids) if (Option.isSome(yield* patchDrago(id, patch))) n++
          return n
        })
      )

    /** Delete many mounts; returns how many were removed. */
    const removeMany = (ids: ReadonlyArray<number>) =>
      sql.withTransaction(
        Effect.gen(function* () {
          let n = 0
          for (const id of ids) if (yield* removeDrago(id)) n++
          return n
        })
      )

    /** The notification sweep (system actor): advance every enclos by the elapsed ticks, PERSIST the
     *  change + bump ticked_at, and collect the rising-edge completions grouped by owning user. */
    const sweep = (nowMs: number = Date.now()) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<EnclosRow>`SELECT * FROM enclos ORDER BY id`
          const byUser = new Map<string, CompletedItem[]>()
          for (const r of rows) {
            const nTicks = Math.floor((nowMs - (r.ticked_at ?? nowMs)) / TICK_MS)
            if (nTicks <= 0) continue
            const dragos =
              yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id = ${r.id} ORDER BY id`
            const e: Enclos = {
              id: r.id,
              name: r.name,
              fuel: fuelFromRow(r),
              focus: sanitizeFocus(JSON.parse(r.focus) as ReadonlyArray<string>),
              gameId: r.game_id ?? null,
              mounts: dragos.map(mountFromRow)
            }
            const result = advanceEnclos(e, nTicks)
            const enclosChanged =
              changed(result.enclos.fuel, e.fuel) || changed(result.enclos.focus, e.focus)
            const dragoChanged = result.enclos.mounts.some((d, i) => changed(e.mounts[i], d))
            if (!enclosChanged && !dragoChanged) continue // idle — no write
            if (enclosChanged) yield* writeEnclos(result.enclos)
            for (let i = 0; i < result.enclos.mounts.length; i++) {
              const after = result.enclos.mounts[i]
              if (changed(e.mounts[i], after)) yield* writeDrago(after)
            }
            yield* sql`UPDATE enclos SET ticked_at = ${nowMs} WHERE id = ${r.id}`
            const uid = r.user_id
            if (uid && (result.completed.length || result.becameFeconde.length)) {
              const items = byUser.get(uid) ?? []
              for (const d of result.completed)
                items.push({ kind: 'focus', enclosName: e.name, focus: e.focus, mount: d })
              for (const d of result.becameFeconde)
                items.push({ kind: 'feconde', enclosName: e.name, focus: e.focus, mount: d })
              byUser.set(uid, items)
            }
          }
          return [...byUser.entries()].map(([userId, items]): SweepGroup => ({ userId, items }))
        })
      )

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

    /** The current user's OpenAI key, decrypted (null if unset). Server-side only. */
    const getAiKey = Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{
        ai_key_enc: string | null
      }>`SELECT ai_key_enc FROM user_settings WHERE user_id = ${uid}`
      const enc = rows[0]?.ai_key_enc
      return enc ? decryptSecret(enc) : null
    })
    const hasAiKey = getAiKey.pipe(Effect.map((k) => !!k))
    const setAiKey = (key: string) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const enc = key.trim() ? encryptSecret(key.trim()) : null
        yield* sql`INSERT INTO user_settings (user_id, ai_key_enc) VALUES (${uid}, ${enc})
                   ON CONFLICT(user_id) DO UPDATE SET ai_key_enc = excluded.ai_key_enc`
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
          yield* sql`DELETE FROM achievement WHERE user_id = ${uid} AND species = ${species}`
          for (const c of valid)
            yield* sql`INSERT INTO achievement (user_id, species, color) VALUES (${uid}, ${species}, ${c})`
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

    const liveTokenRevoke = () =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        yield* sql`DELETE FROM live_token WHERE user_id = ${uid}`
      })

    const liveStatus = () =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{ last_seen_at: number | null }>`
          SELECT last_seen_at FROM live_token WHERE user_id = ${uid} LIMIT 1
        `
        const lastEvent = yield* sql<{ n: number | null }>`
          SELECT MAX(observed_at) AS n FROM live_event WHERE user_id = ${uid}
        `
        const unmatched = yield* sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM mount WHERE user_id = ${uid} AND game_uuid IS NULL
        `
        const pending = yield* sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM live_command WHERE user_id = ${uid} AND state = 'pending'
        `
        return {
          linked: rows.length > 0,
          lastSeenAt: rows[0]?.last_seen_at ?? null,
          lastEventAt: lastEvent[0]?.n ?? null,
          unmatched: unmatched[0]?.n ?? 0,
          pendingCommands: pending[0]?.n ?? 0
        }
      })

    const recordLiveEvents = (
      build: string | null,
      events: ReadonlyArray<{ kind: string | null; body: string }>
    ) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const now = Date.now()
        for (const e of events) {
          yield* sql`INSERT INTO live_event (user_id, build, kind, body, observed_at) VALUES (${uid}, ${build}, ${e.kind}, ${e.body}, ${now})`
        }
        // Keep the audit table bounded: 20k rows per user is plenty for fixture capture.
        yield* sql`DELETE FROM live_event WHERE user_id = ${uid} AND id < (
          SELECT MIN(id) FROM (SELECT id FROM live_event WHERE user_id = ${uid} ORDER BY id DESC LIMIT 20000)
        )`
      })

    /** Everything `reconcile` needs, already scoped to this user and species. */
    const liveStateFor = (species: Species) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const mountRows = yield* sql<DragoRow>`
          SELECT * FROM mount WHERE user_id = ${uid} AND species = ${species}
        `
        const enclosRows = yield* sql<EnclosRow & { game_id: string | null }>`
          SELECT * FROM enclos WHERE user_id = ${uid}
        `
        const ach = yield* sql<{ species: string; color: string }>`
          SELECT species, color FROM achievement WHERE user_id = ${uid}
        `
        const mounts: LiveMount[] = mountRows.map(liveMountFromRow)
        const enclos: LiveEnclos[] = enclosRows.map((r) => ({
          id: r.id,
          gameId: r.game_id ?? null,
          fuel: fuelFromRow(r),
          focus: sanitizeFocus(JSON.parse(r.focus) as ReadonlyArray<string>)
        }))
        // Expected names from the convention, so a manual rename shows up as a deviation.
        const expectedNames: Record<string, string> = {}
        for (const m of mounts) {
          if (!m.gameUuid || !m.colour) continue
          expectedNames[m.gameUuid] = buildName(m.species, {
            color: m.colour,
            sex: m.sex,
            keeper: m.keeper,
            grandparents: m.grandparents
          })
        }
        const state: LiveState = {
          mounts,
          enclos,
          achievements: ach.map((a) => ({ species: normalizeSpecies(a.species), colour: a.color })),
          expectedNames
        }
        return state
      })

    const linkMountUuid = (id: number, uuid: string) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        yield* sql`UPDATE mount SET game_uuid = ${uuid}, missed = 0, gone = 0, synced_at = ${Date.now()} WHERE id = ${id} AND user_id = ${uid}`
      })

    const unlinkMountUuid = (id: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        yield* sql`UPDATE mount SET game_uuid = NULL WHERE id = ${id} AND user_id = ${uid}`
      })

    const setEnclosGameId = (id: number, gameId: string | null) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        yield* sql`UPDATE enclos SET game_id = ${gameId} WHERE id = ${id} AND user_id = ${uid}`
      })

    const createEnclosForGameId = (gameId: string) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const count = yield* sql<{
          n: number
        }>`SELECT COUNT(*) AS n FROM enclos WHERE user_id = ${uid}`
        if ((count[0]?.n ?? 0) >= MAX_ENCLOS) return Option.none<number>()
        const rows = yield* sql<{ id: number }>`
          INSERT INTO enclos (user_id, name, focus, ticked_at, game_id)
          VALUES (${uid}, ${`Enclos ${Number(gameId)}`}, '[]', ${Date.now()}, ${gameId})
          RETURNING id
        `
        return Option.some(rows[0]!.id)
      })

    /**
     * Apply reconcile patches. Transactional; the game wins on facts, app intent is untouched.
     * A newborn (`insert` carrying grandparent colours) gets its parents inferred when exactly one
     * féconde pair in the same enclos matches, and both are sterilised — same as /api/breed.
     */
    const applyLivePatches = (species: Species, patches: ReadonlyArray<Patch>) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const uid = yield* requireUserId
          const now = Date.now()
          const created: Mount[] = []
          const createdEnclos: number[] = []
          let applied = 0
          let sterilised = 0

          for (const p of patches) {
            switch (p.kind) {
              case 'update-facts': {
                const f = p.fields
                yield* sql`UPDATE mount SET
                  name = COALESCE(${f.name ?? null}, name),
                  sex = COALESCE(${f.sex ?? null}, sex),
                  color = COALESCE(${f.colour ?? null}, color),
                  level = COALESCE(${f.level ?? null}, level),
                  xp = COALESCE(${f.xp ?? null}, xp),
                  stat_endurance = COALESCE(${f.stats?.endurance ?? null}, stat_endurance),
                  stat_maturite = COALESCE(${f.stats?.maturite ?? null}, stat_maturite),
                  stat_amour = COALESCE(${f.stats?.amour ?? null}, stat_amour),
                  stat_serenity = COALESCE(${f.stats?.serenity ?? null}, stat_serenity),
                  status = COALESCE(${f.status ?? null}, status),
                  fertile = CASE COALESCE(${f.status ?? null}, status) WHEN 'sterile' THEN 0 ELSE 1 END,
                  grand_a = COALESCE(${f.grandparents?.[0] ?? null}, grand_a),
                  grand_b = COALESCE(${f.grandparents?.[1] ?? null}, grand_b),
                  synced_at = ${now}
                  WHERE id = ${p.id} AND user_id = ${uid}`
                // Location is tri-state: absent = keep, null = étable, number = enclos.
                if (f.enclosId !== undefined) {
                  yield* sql`UPDATE mount SET enclos_id = ${f.enclosId} WHERE id = ${p.id} AND user_id = ${uid}`
                }
                applied++
                break
              }
              case 'insert': {
                // A birth recorded in the app has no uuid yet: the newborn the game reports adopts
                // it (same colour, sex and parent colours, oldest first), keeping its lineage,
                // instead of becoming a second row beside it. The next read syncs the rest.
                const gpKey = (gs: ReadonlyArray<string | null>) =>
                  gs.filter((g): g is string => !!g).sort().join('|')
                const recorded = (yield* sql<DragoRow>`
                  SELECT * FROM mount
                  WHERE user_id = ${uid} AND species = ${p.species} AND game_uuid IS NULL
                    AND COALESCE(gone, 0) = 0 AND color = ${p.colour} AND sex = ${p.sex}
                  ORDER BY id
                `).find((r) => gpKey([r.grand_a, r.grand_b]) === gpKey(p.grandparents))
                if (recorded) {
                  yield* sql`UPDATE mount SET
                    game_uuid = ${p.uuid},
                    name = ${p.name},
                    level = ${p.level ?? null},
                    xp = ${p.xp ?? null},
                    enclos_id = ${p.enclosId},
                    missed = 0,
                    synced_at = ${now}
                    WHERE id = ${recorded.id}`
                  applied++
                  break
                }
                const baby = yield* insertDrago({
                  species: p.species,
                  name: p.name,
                  color: p.colour,
                  sex: p.sex,
                  status: p.status,
                  enclosId: p.enclosId,
                  grandparents: p.grandparents
                })
                yield* sql`UPDATE mount SET
                  game_uuid = ${p.uuid},
                  level = ${p.level ?? null},
                  xp = ${p.xp ?? null},
                  synced_at = ${now}
                  WHERE id = ${baby.id}`
                created.push(baby)
                applied++
                // Parent inference: exactly one féconde M + one féconde F of the same species in the
                // same enclos, of the grandparents' colours.
                if (p.grandparents.length && p.enclosId !== null) {
                  const cands = yield* sql<DragoRow>`
                    SELECT * FROM mount
                    WHERE user_id = ${uid} AND species = ${p.species} AND enclos_id = ${p.enclosId}
                      AND status = 'feconde' AND keeper = 0 AND color IN ${sql.in(p.grandparents)}
                  `
                  const male = cands.find((c) => c.sex === 'M')
                  const female = cands.find((c) => c.sex === 'F')
                  if (male && female && male.id !== female.id) {
                    yield* sql`UPDATE mount SET parent_a_id = ${male.id}, parent_b_id = ${female.id} WHERE id = ${baby.id}`
                    yield* sql`UPDATE mount SET status = 'sterile', fertile = 0, enclos_id = NULL WHERE id IN (${male.id}, ${female.id})`
                    sterilised += 2
                  }
                }
                break
              }
              case 'miss':
                yield* p.gone
                  ? sql`UPDATE mount SET missed = ${p.missed}, gone = 1, enclos_id = NULL WHERE id = ${p.id} AND user_id = ${uid}`
                  : sql`UPDATE mount SET missed = ${p.missed}, gone = 0 WHERE id = ${p.id} AND user_id = ${uid}`
                applied++
                break
              case 'relink':
                yield* sql`UPDATE mount SET game_uuid = ${p.uuid}, missed = 0, gone = 0 WHERE id = ${p.id} AND user_id = ${uid}`
                applied++
                break
              case 'mark-alive':
                yield* sql`UPDATE mount SET missed = 0, gone = 0 WHERE id = ${p.id} AND user_id = ${uid}`
                applied++
                break
              case 'enclos-fuel':
                yield* sql`UPDATE enclos SET
                  fuel_serenityMinus = ${p.fuel.serenityMinus},
                  fuel_serenityPlus = ${p.fuel.serenityPlus},
                  fuel_endurance = ${p.fuel.endurance},
                  fuel_maturite = ${p.fuel.maturite},
                  fuel_amour = ${p.fuel.amour},
                  fuel_xp = COALESCE(${p.fuel.xp ?? null}, fuel_xp),
                  focus = ${JSON.stringify(p.focus)},
                  ticked_at = ${p.observedAt},
                  synced_at = ${now}
                  WHERE id = ${p.enclosId} AND user_id = ${uid}`
                applied++
                break
              case 'unlock-achievement':
                yield* sql`INSERT OR IGNORE INTO achievement (user_id, species, color) VALUES (${uid}, ${p.species}, ${p.colour})`
                applied++
                break
              case 'enclos-seen': {
                const existing = yield* sql<{ id: number }>`
                  SELECT id FROM enclos WHERE user_id = ${uid} AND game_id = ${String(p.index)}
                `
                if (existing.length) break
                const made = yield* createEnclosForGameId(String(p.index))
                if (Option.isSome(made)) createdEnclos.push(made.value)
                applied++
                break
              }
              case 'done-move':
                applied++
                break
            }
          }
          return { applied, created, createdEnclos, sterilised }
        })
      )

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

    /** Lease the next pending commands for this agent (single writer per user). */
    const leaseCommands = (limit: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{ id: number; species: string; kind: string; payload: string }>`
          SELECT id, species, kind, payload FROM live_command
          WHERE user_id = ${uid} AND state = 'pending'
          ORDER BY id LIMIT ${Math.max(1, Math.min(limit, 20))}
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
     * Keep the row of the ride a confirmed game cloning kept, and mark the other one consumed. The
     * game keeps one ride under the same name, so the name cannot tell the rows apart: the engine
     * decides on what the companion saw (cloneSurvivor: the uuid still listed, else the window's
     * result ride, else facts). The survivor takes the kept ride's uuid (the game may issue a new
     * one) and is fertile again; the consumed row is marked gone (kept for lineage), never deleted.
     * Applied once per command (the outcome is written back into its result), before the read
     * that confirmed it is reconciled — the companion acks before it uploads that read.
     */
    const trackClones = (since: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{ id: number; payload: string; result: string }>`
          SELECT id, payload, result FROM live_command
          WHERE user_id = ${uid} AND kind = 'clone' AND state = 'done' AND result IS NOT NULL AND acked_at >= ${since}
        `
        const out: Array<{ id: number; outcome: unknown }> = []
        for (const r of rows) {
          const result = JSON.parse(r.result) as CloneReport & { applied?: unknown }
          if (result.applied !== undefined) continue
          const p = JSON.parse(r.payload) as { a?: string; b?: string; aId?: number; bId?: number }
          if (typeof p.a !== 'string' || typeof p.b !== 'string' || typeof p.aId !== 'number' || typeof p.bId !== 'number')
            continue
          const inputs = yield* sql<DragoRow>`SELECT * FROM mount WHERE user_id = ${uid} AND id IN (${p.aId}, ${p.bId})`
          const ra = inputs.find((x) => x.id === p.aId)
          const rb = inputs.find((x) => x.id === p.bId)
          const factsOf = (x: DragoRow) => ({
            name: x.name,
            sex: x.sex as 'M' | 'F',
            level: x.level ?? null,
            xp: x.xp ?? null,
            grandparents: [x.grand_a, x.grand_b]
          })
          // The window's result ride, its parent colour ids as names (the reads' own mapping).
          const shown = result.result as (CloneReport['result'] & { parentColourIds?: unknown }) | undefined
          const species = normalizeSpecies(ra?.species)
          const res = shown && {
            ...shown,
            grandparents: (Array.isArray(shown.parentColourIds) ? shown.parentColourIds : [])
              .map((id) => colourIdToName(species, Number(id)))
              .filter((c): c is string => !!c)
          }
          let outcome: CloneOutcomeRows =
            ra && rb
              ? cloneSurvivor(
                  { aId: p.aId, bId: p.bId, a: p.a, b: p.b },
                  { listed: result.listed ?? [], ...(res ? { result: res } : {}) },
                  { a: factsOf(ra), b: factsOf(rb) }
                )
              : { error: 'an input row is missing' }
          if (!('error' in outcome)) {
            const o = outcome
            const holder = yield* sql<{ id: number }>`
              SELECT id FROM mount WHERE user_id = ${uid} AND game_uuid = ${o.uuid} AND id NOT IN (${p.aId}, ${p.bId})
            `
            if (holder.length) outcome = { error: `uuid ${o.uuid} already belongs to mount ${holder[0]!.id}` }
            else
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  // The consumed row lets go of its uuid: reconcile relinks re-issued uuids onto
                  // unlisted rows of the same name, and this one must never come back.
                  yield* sql`UPDATE mount SET gone = 1, missed = 99, enclos_id = NULL, game_uuid = NULL, synced_at = ${Date.now()}
                             WHERE id = ${o.consumedId} AND user_id = ${uid}`
                  yield* sql`UPDATE mount SET game_uuid = ${o.uuid}, gone = 0, missed = 0, status = 'fertile', fertile = 1,
                               notified = 0, synced_at = ${Date.now()}
                             WHERE id = ${o.survivorId} AND user_id = ${uid}`
                })
              )
          }
          yield* sql`UPDATE live_command SET result = ${JSON.stringify({ ...result, applied: outcome })} WHERE id = ${r.id}`
          out.push({ id: r.id, outcome })
        }
        return out
      })

    /**
     * Delete the "gone" rows the game has proven are no longer in it (core `purgeable`: consumed by
     * a confirmed cloning, or unseen through several whole-herd reads). Children keep their
     * grandparent colours; the deleted parent's id is cleared from them. `dryRun` (the default)
     * only says what it would do. Stale rows are deleted only with `stale: true`: a whole-herd read
     * covers the stable and the paddocks, not certificates in the bag or the ridden mount.
     */
    const purgeGone = (species: Species, opts: { dryRun?: boolean; stale?: boolean; now?: number } = {}) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const now = opts.now ?? Date.now()
        const rows = yield* sql<DragoRow>`
          SELECT * FROM mount WHERE user_id = ${uid} AND species = ${species} AND gone = 1
        `
        const consumed = new Set<number>()
        for (const c of yield* sql<{ result: string }>`
          SELECT result FROM live_command
          WHERE user_id = ${uid} AND kind = 'clone' AND state = 'done' AND result IS NOT NULL
        `) {
          const applied = (JSON.parse(c.result) as { applied?: { consumedId?: unknown; error?: unknown } }).applied
          if (applied && !applied.error && typeof applied.consumedId === 'number') consumed.add(applied.consumedId)
        }
        const oldest = Math.min(now, ...rows.map((r) => r.synced_at ?? 0))
        const completeReads = (yield* sql<{ observed_at: number; body: string }>`
          SELECT observed_at, body FROM live_event
          WHERE user_id = ${uid} AND kind = 'bridge' AND observed_at > ${oldest}
        `)
          .filter((e) => (JSON.parse(e.body) as { complete?: boolean }).complete === true)
          .map((e) => e.observed_at)
        const decision = purgeable({
          rows: rows.map((r) => ({
            id: r.id,
            gone: r.gone === 1,
            keeper: r.keeper === 1,
            gameUuid: r.game_uuid ?? null,
            syncedAt: r.synced_at ?? null
          })),
          consumed,
          completeReads,
          listed: new Set(),
          now
        })
        const named = (id: number) => rows.find((r) => r.id === id)?.name ?? '?'
        const allowed = decision.purge.filter((p) => p.why === 'clone' || opts.stale === true)
        const purge = allowed.map((p) => ({ ...p, name: named(p.id) }))
        const kept = [
          ...decision.purge
            .filter((p) => !allowed.includes(p))
            .map((p) => ({ id: p.id, why: 'stale: not in a whole-herd read (certificate or ridden not ruled out)' })),
          ...decision.kept
        ].map((k) => ({ ...k, name: named(k.id) }))
        if (opts.dryRun !== false || !purge.length) return { deleted: 0, purge, kept, dryRun: opts.dryRun !== false }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const p of purge) {
              const colour = rows.find((r) => r.id === p.id)?.color || null
              yield* sql`UPDATE mount SET grand_a = COALESCE(grand_a, ${colour}), parent_a_id = NULL
                         WHERE user_id = ${uid} AND parent_a_id = ${p.id}`
              yield* sql`UPDATE mount SET grand_b = COALESCE(grand_b, ${colour}), parent_b_id = NULL
                         WHERE user_id = ${uid} AND parent_b_id = ${p.id}`
              yield* sql`DELETE FROM mount WHERE user_id = ${uid} AND id = ${p.id} AND gone = 1`
            }
          })
        )
        return { deleted: purge.length, purge, kept, dryRun: false }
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

    /**
     * Give each child of a confirmed game breeding its parents (the breed command's pair), once its
     * row exists: the companion confirms a breeding when the child shows in a read, which may be
     * before that read was stored. Only fills parents that are still unknown.
     */
    const linkBreedChildren = (since: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        const rows = yield* sql<{ payload: string; result: string }>`
          SELECT payload, result FROM live_command
          WHERE user_id = ${uid} AND kind = 'breed' AND state = 'done' AND result IS NOT NULL AND acked_at >= ${since}
        `
        let linked = 0
        for (const r of rows) {
          const p = JSON.parse(r.payload) as { aId?: number; bId?: number }
          const children = (JSON.parse(r.result) as { children?: unknown }).children
          if (typeof p.aId !== 'number' || typeof p.bId !== 'number' || !Array.isArray(children)) continue
          const parents = yield* sql<{ id: number; color: string }>`
            SELECT id, color FROM mount WHERE user_id = ${uid} AND id IN (${p.aId}, ${p.bId})
          `
          const ga = parents.find((x) => x.id === p.aId)?.color ?? null
          const gb = parents.find((x) => x.id === p.bId)?.color ?? null
          for (const c of children) {
            if (typeof c !== 'string') continue
            const done = yield* sql<{ id: number }>`
              UPDATE mount SET parent_a_id = ${p.aId}, parent_b_id = ${p.bId},
                grand_a = COALESCE(grand_a, ${ga}), grand_b = COALESCE(grand_b, ${gb})
              WHERE user_id = ${uid} AND game_uuid = ${c} AND parent_a_id IS NULL
              RETURNING id
            `
            linked += done.length
          }
        }
        return linked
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

    /** The live feed's read history: the latest audit events of a kind. */
    const recentLiveEvents = (kind: string, limit: number) =>
      Effect.gen(function* () {
        const uid = yield* requireUserId
        return yield* sql<{ id: number; observed_at: number; body: string }>`
          SELECT id, observed_at, body FROM live_event
          WHERE user_id = ${uid} AND kind = ${kind} ORDER BY id DESC LIMIT ${limit}
        `
      })

    /** Level and XP per mount id (not on the Mount domain type). */
    const levels = Effect.gen(function* () {
      const uid = yield* requireUserId
      return yield* sql<{ id: number; level: number | null; xp: number | null; gone: number; game_uuid: string | null }>`
        SELECT id, level, xp, gone, game_uuid FROM mount WHERE user_id = ${uid}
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
      all,
      stable,
      allMounts,
      herd,
      getWave,
      getCycle,
      setCycle,
      setWave,
      createEnclos,
      removeEnclos,
      patchEnclos,
      addDrago,
      recordCross,
      recordClone,
      importMounts,
      moveDrago,
      moveMany,
      patchMany,
      removeMany,
      removeDrago,
      patchDrago,
      sweep,
      webhookFor,
      getWebhook,
      setWebhook,
      getAiKey,
      hasAiKey,
      setAiKey,
      getSpeciesConfig,
      setSpeciesConfig,
      getAchievements,
      setAchievements,
      claimOrphansIfSeedOwner,
      liveTokenCreate,
      liveTokenResolve,
      liveTokenRevoke,
      liveStatus,
      recordLiveEvents,
      liveStateFor,
      linkMountUuid,
      unlinkMountUuid,
      setEnclosGameId,
      createEnclosForGameId,
      applyLivePatches,
      enqueueCommands,
      leaseCommands,
      ackCommand,
      linkBreedChildren,
      breedCommandsSince,
      trackClones,
      cloneCommandsSince,
      purgeGone,
      recentCommands,
      recentLiveEvents,
      levels,
      expireOpenCommands,
      listCommands
    } as const
  })
}) {}
