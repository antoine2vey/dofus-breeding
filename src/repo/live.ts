// Folding what the game shows into the store: links, facts, births, clonings, and rows the game no
// longer has.

import {
  type BridgeRide,
  buildName,
  type CloneOutcomeRows,
  type CloneReport,
  cloneSurvivor,
  type LiveEnclos,
  type LiveMount,
  type LiveState,
  normalizeSpecies,
  type Patch,
  purgeable,
  type Species
} from '@dd/core'
import { colourIdToName } from '@dd/protocol'
import type { SqlClient } from '@effect/sql'
import { Effect, Option } from 'effect'
import { MAX_ENCLOS, type Mount } from '../domain.js'
import { requireUserId } from '../tenant.js'
import type { Herd } from './herd.js'
import {
  type DragoRow,
  type EnclosRow,
  fuelFromRow,
  liveMountFromRow,
  sanitizeFocus
} from './rows.js'

export const makeLive = (sql: SqlClient.SqlClient, { insertDrago }: Pick<Herd, 'insertDrago'>) => {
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
      const crosses = yield* sql<{ result: string }>`
        SELECT result FROM live_command
        WHERE user_id = ${uid} AND kind = 'breed' AND state = 'done' AND result IS NOT NULL
          AND acked_at >= ${Date.now() - 86_400_000}
      `
      const born = new Set(
        crosses.flatMap((r) => {
          const children = (JSON.parse(r.result) as { children?: unknown }).children
          return Array.isArray(children)
            ? children.filter((c): c is string => typeof c === 'string')
            : []
        })
      )
      const state: LiveState = {
        mounts,
        enclos,
        born,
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
  const applyLivePatches = (_species: Species, patches: ReadonlyArray<Patch>) =>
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
                gs
                  .filter((g): g is string => !!g)
                  .sort()
                  .join('|')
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
                grandparents: p.grandparents,
                received: p.received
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
              yield* sql`INSERT OR IGNORE INTO achievement (user_id, species, color, uuid) VALUES (${uid}, ${p.species}, ${p.colour}, ${p.uuid})`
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
        if (
          typeof p.a !== 'string' ||
          typeof p.b !== 'string' ||
          typeof p.aId !== 'number' ||
          typeof p.bId !== 'number'
        )
          continue
        const inputs =
          yield* sql<DragoRow>`SELECT * FROM mount WHERE user_id = ${uid} AND id IN (${p.aId}, ${p.bId})`
        const ra = inputs.find((x) => x.id === p.aId)
        const rb = inputs.find((x) => x.id === p.bId)
        const factsOf = (x: DragoRow) => ({
          name: x.name,
          color: x.color,
          sex: x.sex as 'M' | 'F',
          level: x.level ?? null,
          xp: x.xp ?? null,
          grandparents: [x.grand_a, x.grand_b]
        })
        // The window's result ride, its parent colour ids as names (the reads' own mapping).
        const shown = result.result as
          | (CloneReport['result'] & { colourId?: unknown; parentColourIds?: unknown })
          | undefined
        const species = normalizeSpecies(ra?.species)
        const shownColor = colourIdToName(species, Number(shown?.colourId))
        const res = shown && {
          ...shown,
          ...(shownColor ? { color: shownColor } : {}),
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
          if (holder.length)
            outcome = { error: `uuid ${o.uuid} already belongs to mount ${holder[0]!.id}` }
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
  const purgeGone = (
    species: Species,
    opts: { dryRun?: boolean; stale?: boolean; now?: number } = {}
  ) =>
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
        const applied = (
          JSON.parse(c.result) as { applied?: { consumedId?: unknown; error?: unknown } }
        ).applied
        if (applied && !applied.error && typeof applied.consumedId === 'number')
          consumed.add(applied.consumedId)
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
          .map((p) => ({
            id: p.id,
            why: 'stale: not in a whole-herd read (certificate or ridden not ruled out)'
          })),
        ...decision.kept
      ].map((k) => ({ ...k, name: named(k.id) }))
      if (opts.dryRun !== false || !purge.length)
        return { deleted: 0, purge, kept, dryRun: opts.dryRun !== false }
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
        if (typeof p.aId !== 'number' || typeof p.bId !== 'number' || !Array.isArray(children))
          continue
        const parents = yield* sql<{ id: number; color: string }>`
          SELECT id, color FROM mount WHERE user_id = ${uid} AND id IN (${p.aId}, ${p.bId})
        `
        const ga = parents.find((x) => x.id === p.aId)?.color ?? null
        const gb = parents.find((x) => x.id === p.bId)?.color ?? null
        for (const c of children) {
          if (typeof c !== 'string') continue
          // Read before its cross was confirmed, it was taken for a received one.
          yield* sql`UPDATE mount SET received = 0 WHERE user_id = ${uid} AND game_uuid = ${c} AND received > 0`
          const done = yield* sql<{ id: number }>`
            UPDATE mount SET parent_a_id = ${p.aId}, parent_b_id = ${p.bId},
              grand_a = COALESCE(grand_a, ${ga}), grand_b = COALESCE(grand_b, ${gb})
            WHERE user_id = ${uid} AND game_uuid = ${c} AND parent_a_id IS NULL
            RETURNING id
          `
          linked += done.length
        }
      }
      // A cross the game made though its confirmation was lost: both parents are stérile, and a mount
      // of their two colours was first seen since. Once per pair: the child then has its parents.
      const lost = yield* sql<{ a: number; b: number; ga: string; gb: string; at: number }>`
        SELECT a.id AS a, b.id AS b, a.color AS ga, b.color AS gb, c.created_at AS at
        FROM live_command c
        JOIN mount a ON a.user_id = c.user_id AND a.id = json_extract(c.payload, '$.aId')
        JOIN mount b ON b.user_id = c.user_id AND b.id = json_extract(c.payload, '$.bId')
        WHERE c.user_id = ${uid} AND c.kind = 'breed' AND c.state = 'failed' AND c.created_at >= ${since}
          AND a.status = 'sterile' AND b.status = 'sterile'
        ORDER BY c.id`
      for (const x of lost) {
        const done = yield* sql<{ id: number }>`
          UPDATE mount SET parent_a_id = ${x.a}, parent_b_id = ${x.b}, received = 0
          WHERE id = (
            SELECT id FROM mount
            WHERE user_id = ${uid} AND received >= ${x.at} AND parent_a_id IS NULL
              AND species = (SELECT species FROM mount WHERE id = ${x.a})
              AND ((grand_a = ${x.ga} AND grand_b = ${x.gb}) OR (grand_a = ${x.gb} AND grand_b = ${x.ga}))
            ORDER BY id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM mount WHERE parent_a_id = ${x.a} AND parent_b_id = ${x.b})
          RETURNING id
        `
        linked += done.length
      }
      return linked
    })

  /** Where a read shows the known mounts of the other species: reconcile only follows the one the
   *  companion raises. `moving`: uuids with a move still queued, whose place is the one intended. */
  const placeOthers = (
    species: Species,
    rides: ReadonlyArray<BridgeRide>,
    moving: ReadonlySet<string>
  ) =>
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const rows = yield* sql<{ id: number; game_uuid: string; enclos_id: number | null }>`
        SELECT id, game_uuid, enclos_id FROM mount
        WHERE user_id = ${uid} AND species <> ${species} AND game_uuid IS NOT NULL`
      if (!rows.length) return
      const enclos = yield* sql<{ id: number; game_id: string | null }>`
        SELECT id, game_id FROM enclos WHERE user_id = ${uid}`
      const idOf = new Map(enclos.map((e) => [Number(e.game_id), e.id]))
      const at = new Map(rides.map((r) => [r.uuid, r.location]))
      for (const r of rows) {
        const place = at.get(r.game_uuid)
        if (!place || moving.has(r.game_uuid)) continue
        const to = place.kind === 'stable' ? null : idOf.get(place.index ?? -1)
        if (to !== undefined && to !== r.enclos_id)
          yield* sql`UPDATE mount SET enclos_id = ${to} WHERE id = ${r.id}`
      }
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

  return {
    liveStatus,
    recordLiveEvents,
    liveStateFor,
    linkMountUuid,
    createEnclosForGameId,
    applyLivePatches,
    trackClones,
    purgeGone,
    linkBreedChildren,
    placeOthers,
    recentLiveEvents
  }
}

export type Live = ReturnType<typeof makeLive>
