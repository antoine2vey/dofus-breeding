// The game's average prices of the fuels and their ingredients, posted by the companion: what the
// page estimates the cost of the fuel from. In memory: the companion is asked again after a restart.

import { parseFuelSteps, type TripPreview } from '@dd/core'
import { Effect } from 'effect'
import { requireUserId } from './tenant.js'

export interface Prices {
  readonly at: number
  /** [item id, average price]; an item nobody sold lately is absent. */
  readonly averages: ReadonlyArray<readonly [number, number]>
  /** Éleveur level, null = unknown. */
  readonly jobLevel: number | null
  /** What a supply trip would do; null = not known. */
  readonly preview: TripPreview | null
}

/** The game works them out about once a day. */
const OLD_MS = 3600_000
/** While the player looks at them, for the preview: the bag and the gauges change. */
const WATCHED_OLD_MS = 30_000
const WATCHING_MS = 60_000
const MAX_ITEMS = 2000
const pricesBy = new Map<string, Prices>()
const watchedAt = new Map<string, number>()

const isPair = (x: unknown): x is readonly [number, number] =>
  Array.isArray(x) &&
  x.length === 2 &&
  Number.isSafeInteger(x[0]) &&
  Number.isFinite(x[1]) &&
  x[0] > 0 &&
  x[1] > 0

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null
const areNumbers = (x: Record<string, unknown>, ...keys: string[]) =>
  keys.every((key) => Number.isFinite(x[key]))
const isRoute = (x: unknown) =>
  x === null ||
  (isObject(x) &&
    (x.kind === 'buy' || x.kind === 'craft') &&
    areNumbers(x, 'fuelId', 'count', 'cost') &&
    Array.isArray(x.lines) &&
    x.lines.every((line) => isObject(line) && areNumbers(line, 'itemId', 'count', 'cost')))
const isPreview = (x: unknown): x is TripPreview =>
  isObject(x) &&
  areNumbers(x, 'budgetLeft') &&
  Array.isArray(x.steps) &&
  parseFuelSteps(x.steps) !== undefined &&
  Array.isArray(x.bars) &&
  x.bars.every((b) => isObject(b) && areNumbers(b, 'bar', 'points') && isRoute(b.route))

/** undefined = not something the companion sends. */
export const parsePrices = (body: unknown, now: number): Prices | undefined => {
  const { averages, jobLevel, preview } = isObject(body) ? body : {}
  if (!Array.isArray(averages) || averages.length === 0 || averages.length > MAX_ITEMS)
    return undefined
  if (!averages.every(isPair)) return undefined
  return {
    at: now,
    averages,
    jobLevel: Number.isSafeInteger(jobLevel) ? (jobLevel as number) : null,
    preview: isPreview(preview) ? preview : null
  }
}

export const rememberPrices = (prices: Prices) =>
  Effect.map(requireUserId, (uid) => {
    pricesBy.set(uid, prices)
  })
export const pricesNow = Effect.map(requireUserId, (uid) => pricesBy.get(uid) ?? null)
/** The player has the page of the prices open. */
export const watchPrices = Effect.map(requireUserId, (uid) => {
  watchedAt.set(uid, Date.now())
})
/** Should the companion read them again? */
export const pricesWanted = Effect.map(requireUserId, (uid) => {
  const prices = pricesBy.get(uid)
  const watched = Date.now() - (watchedAt.get(uid) ?? 0) < WATCHING_MS
  return !prices || Date.now() - prices.at >= (watched ? WATCHED_OLD_MS : OLD_MS)
})
