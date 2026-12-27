// The spending guard: what the app may pay at the auction house without anyone watching.
//
// The ledger is plain JSON, saved by the caller after every change. A purchase is written as pending
// BEFORE it is sent, so a crash in between leaves it on record. A pending never expires: nobody knows
// whether it was paid, so it blocks every later purchase until `settle` compares the kamas now with
// the kamas noted when it was authorised, however long ago that was.

export const LOTS = [1, 10, 100, 1000] as const
export type Lot = (typeof LOTS)[number]
export const isLot = (n: number): n is Lot => LOTS.some((lot) => lot === n)
export const isPrice = (n: number): boolean => Number.isSafeInteger(n) && n > 0

export interface Purchase {
  readonly itemId: number
  readonly lot: Lot
  /** Of the whole lot. */
  readonly price: number
}

export interface SpendingLimits {
  readonly perPurchase: number
  /** Over any 24 h. */
  readonly perDay: number
  /** Kamas never to go below. */
  readonly reserve: number
}
export const DEFAULT_SPENDING_LIMITS: SpendingLimits = {
  perPurchase: 1_000_000,
  perDay: 3_000_000,
  reserve: 5_000_000
}

export interface Pending extends Purchase {
  readonly id: number
  readonly at: number
  /** Kamas held when it was authorised. */
  readonly kamas: number
}

export interface Halt {
  readonly reason: 'kamas-mismatch'
  readonly purchase: Pending
  readonly kamasAfter: number
  readonly at: number
}

export interface Ledger {
  readonly nextId: number
  readonly spent: ReadonlyArray<{ readonly at: number; readonly kamas: number }>
  readonly state:
    | { readonly kind: 'open' }
    | { readonly kind: 'pending'; readonly purchase: Pending }
    | { readonly kind: 'halted'; readonly halt: Halt }
}
export const EMPTY_LEDGER: Ledger = { nextId: 1, spent: [], state: { kind: 'open' } }

export type SpendingRefusal =
  | { readonly reason: 'halted'; readonly halt: Halt }
  | { readonly reason: 'pending'; readonly purchase: Pending }
  | { readonly reason: 'invalid-price' | 'invalid-lot' | 'invalid-kamas' }
  | { readonly reason: 'per-purchase' | 'per-day' | 'reserve'; readonly available: number }

export type Authorisation =
  | { readonly ok: true; readonly ledger: Ledger; readonly pending: Pending }
  | { readonly ok: false; readonly refusal: SpendingRefusal }

const DAY_MS = 24 * 3600 * 1000
/** What was spent is kept this long: the whole calendar day before today, whatever the hour. */
const KEPT_MS = 3 * DAY_MS

const lastDay = (ledger: Ledger, now: number) => ledger.spent.filter((s) => !(now - s.at >= DAY_MS))

const margins = (ledger: Ledger, limits: SpendingLimits, kamas: number, now: number) =>
  [
    ['per-purchase', limits.perPurchase],
    ['per-day', limits.perDay - lastDay(ledger, now).reduce((sum, s) => sum + s.kamas, 0)],
    ['reserve', kamas - limits.reserve]
  ] as const

/** The dearest purchase `authorise` would accept now: give it to the planner as `maxPurchase`. */
export const spendable = (
  ledger: Ledger,
  limits: SpendingLimits,
  kamas: number,
  now: number
): number =>
  ledger.state.kind === 'open'
    ? Math.max(0, Math.min(...margins(ledger, limits, kamas, now).map(([, margin]) => margin)))
    : 0

export function authorise(
  ledger: Ledger,
  limits: SpendingLimits,
  order: { readonly itemId: number; readonly lot: number; readonly price: number },
  kamas: number,
  now: number
): Authorisation {
  const refuse = (refusal: SpendingRefusal): Authorisation => ({ ok: false, refusal })
  const { itemId, lot, price } = order
  if (ledger.state.kind === 'halted') return refuse({ reason: 'halted', halt: ledger.state.halt })
  if (ledger.state.kind === 'pending')
    return refuse({ reason: 'pending', purchase: ledger.state.purchase })
  if (!isLot(lot)) return refuse({ reason: 'invalid-lot' })
  if (!isPrice(price)) return refuse({ reason: 'invalid-price' })
  if (!Number.isSafeInteger(kamas)) return refuse({ reason: 'invalid-kamas' })
  for (const [reason, available] of margins(ledger, limits, kamas, now))
    if (!(price <= available)) return refuse({ reason, available })
  const pending: Pending = { id: ledger.nextId, itemId, lot, price, at: now, kamas }
  return {
    ok: true,
    pending,
    ledger: {
      nextId: ledger.nextId + 1,
      spent: ledger.spent.filter((s) => !(now - s.at >= KEPT_MS)),
      state: { kind: 'pending', purchase: pending }
    }
  }
}

export type Settlement = 'bought' | 'released' | 'halted' | 'not-pending'

/** Settling the same purchase twice changes nothing the second time. */
export function settle(
  ledger: Ledger,
  pendingId: number,
  kamasAfter: number,
  now: number
): { readonly ledger: Ledger; readonly outcome: Settlement } {
  if (ledger.state.kind !== 'pending' || ledger.state.purchase.id !== pendingId)
    return { ledger, outcome: 'not-pending' }
  const { purchase } = ledger.state
  const paid = purchase.kamas - kamasAfter
  if (paid === 0) return { ledger: { ...ledger, state: { kind: 'open' } }, outcome: 'released' }
  const bought = paid === purchase.price
  const kamas = paid > purchase.price ? paid : purchase.price
  return {
    outcome: bought ? 'bought' : 'halted',
    ledger: {
      ...ledger,
      spent: [...ledger.spent, { at: purchase.at, kamas }],
      state: bought
        ? { kind: 'open' }
        : { kind: 'halted', halt: { reason: 'kamas-mismatch', purchase, kamasAfter, at: now } }
    }
  }
}

/** Lifts a halt, on the user's word. A pending purchase stays: only `settle` ends it. */
export const resume = (ledger: Ledger): Ledger =>
  ledger.state.kind === 'halted' ? { ...ledger, state: { kind: 'open' } } : ledger
