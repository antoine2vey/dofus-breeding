// The game's average prices of the fuels and their ingredients, posted by the companion: what the
// page estimates the cost of the fuel from. In memory: the companion is asked again after a restart.

import { Effect } from 'effect'
import { requireUserId } from './tenant.js'

export interface Prices {
  readonly at: number
  /** [item id, average price]; an item nobody sold lately is absent. */
  readonly averages: ReadonlyArray<readonly [number, number]>
  /** Éleveur level, null = unknown. */
  readonly jobLevel: number | null
}

/** The game works them out about once a day. */
const OLD_MS = 3600_000
const MAX_ITEMS = 2000
const pricesBy = new Map<string, Prices>()

const isPair = (x: unknown): x is readonly [number, number] =>
  Array.isArray(x) &&
  x.length === 2 &&
  Number.isSafeInteger(x[0]) &&
  Number.isFinite(x[1]) &&
  x[0] > 0 &&
  x[1] > 0

/** undefined = not something the companion sends. */
export const parsePrices = (body: unknown, now: number): Prices | undefined => {
  const { averages, jobLevel } = (body ?? {}) as { averages?: unknown; jobLevel?: unknown }
  if (!Array.isArray(averages) || averages.length === 0 || averages.length > MAX_ITEMS)
    return undefined
  if (!averages.every(isPair)) return undefined
  return {
    at: now,
    averages,
    jobLevel: Number.isSafeInteger(jobLevel) ? (jobLevel as number) : null
  }
}

export const rememberPrices = (prices: Prices) =>
  Effect.map(requireUserId, (uid) => {
    pricesBy.set(uid, prices)
  })
export const pricesNow = Effect.map(requireUserId, (uid) => pricesBy.get(uid) ?? null)
/** Should the companion read them again? */
export const pricesWanted = Effect.map(
  pricesNow,
  (prices) => !prices || Date.now() - prices.at >= OLD_MS
)
