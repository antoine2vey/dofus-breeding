// The enclos and the mounts: reading them, and every change the app makes to them.

import { buildName, byNameOf, normalizeSpecies, parseName, SPECIES, type Species } from '@dd/core'
import type { SqlClient } from '@effect/sql'
import { Effect, Option } from 'effect'
import {
  advanceEnclos,
  clamp,
  DEFAULT_FOCUS,
  type Enclos,
  emptyFuel,
  FUEL_KEYS,
  FUEL_MAX,
  MAX_DRAGODINDES,
  MAX_ENCLOS,
  MAX_STABLE,
  type Mount,
  type ReproStatus,
  reproStatus,
  SERENITY_MAX,
  SERENITY_MIN,
  type Sex,
  STAT_MAX
} from '../domain.js'
import { requireUserId } from '../tenant.js'
import type { Queue } from './queue.js'
import {
  type CloneInput,
  type CompletedItem,
  type CrossInput,
  changed,
  type DragoPatch,
  type DragoRow,
  type EnclosPatch,
  type EnclosRow,
  fuelFromRow,
  type ImportRow,
  mountFromRow,
  type SeedInput,
  type SweepGroup,
  sanitizeFocus,
  statusFromRow,
  TICK_MS,
  withDoneState
} from './rows.js'

export const makeHerd = (
  sql: SqlClient.SqlClient,
  { enqueueCommands }: Pick<Queue, 'enqueueCommands'>
) => {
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
    readonly name?: string | undefined // omitted -> auto-named from the convention (colour+sex+keeper+grandparents)
    readonly enclosId?: number | null // default null = born into the stable
    readonly color?: string | undefined
    readonly sex?: Sex | undefined
    readonly status?: ReproStatus | undefined
    readonly keeper?: boolean | undefined
    readonly parentA?: number | null
    readonly parentB?: number | null
    readonly grandparents?: ReadonlyArray<string> | undefined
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
      const rows = yield* sql<EnclosRow>`SELECT * FROM enclos WHERE id = ${id} AND user_id = ${uid}`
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
        const dragos = yield* sql<DragoRow>`SELECT * FROM mount WHERE enclos_id = ${id} ORDER BY id`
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
        yield* enqueueCommands('dragodinde', [{ kind: 'focus', payload: { paddock, bars: focus } }])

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
        const rows = yield* sql<DragoRow>`SELECT * FROM mount WHERE id = ${id} AND user_id = ${uid}`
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

  /** Level and XP per mount id (not on the Mount domain type). */
  const levels = Effect.gen(function* () {
    const uid = yield* requireUserId
    return yield* sql<{
      id: number
      level: number | null
      xp: number | null
      gone: number
      game_uuid: string | null
    }>`
      SELECT id, level, xp, gone, game_uuid FROM mount WHERE user_id = ${uid}
    `
  })

  return {
    insertDrago,
    all,
    stable,
    allMounts,
    herd,
    createEnclos,
    removeEnclos,
    patchEnclos,
    addDrago,
    recordCross,
    recordClone,
    importMounts,
    moveDrago,
    removeDrago,
    patchDrago,
    moveMany,
    patchMany,
    removeMany,
    sweep,
    levels
  }
}

export type Herd = ReturnType<typeof makeHerd>
