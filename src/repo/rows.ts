// Rows as stored, and the shapes the store takes and gives.

import { createHash } from 'node:crypto'
import { type LiveMount, normalizeSpecies, type Species } from '@dd/core'
import {
  FOCUSABLE,
  type FocusKey,
  type FuelKey,
  focusAllMaxed,
  MAX_FOCUS,
  type Mount,
  type ReproStatus,
  type Sex,
  type StatKey
} from '../domain.js'

export interface EnclosRow {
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

export interface DragoRow {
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
export const statusFromRow = (r: DragoRow): ReproStatus => {
  if (r.status === 'sterile' || r.status === 'fertile' || r.status === 'feconde') return r.status
  return (r.fertile ?? 1) === 0 ? 'sterile' : 'feconde'
}

export const mountFromRow = (r: DragoRow): Mount => ({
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

export const fuelFromRow = (r: EnclosRow): Record<FuelKey, number> => ({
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
export const sanitizeFocus = (input: ReadonlyArray<string>): ReadonlyArray<FocusKey> => {
  const valid = input.filter((f): f is FocusKey => (FOCUSABLE as ReadonlyArray<string>).includes(f))
  return valid.slice(Math.max(0, valid.length - MAX_FOCUS))
}

// Re-derive a mount's done-state from its stats + the enclos focus. Notifications fire only on a
// tick transition, so an edit that already satisfies the goal is marked done (no ping); one that
// drops below re-arms.
export const withDoneState = (d: Mount, focus: ReadonlyArray<FocusKey>): Mount => ({
  ...d,
  notified: focusAllMaxed(focus, d.stats)
})

export const changed = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b)

/** SHA-256 of an agent bearer token; only the hash is stored. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Row → live projection (facts only; app intent is not represented). */
export const liveMountFromRow = (r: DragoRow): LiveMount => ({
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
export const TICK_MS = Number(process.env.TICK_MS) || 10000
