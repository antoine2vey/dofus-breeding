// The fuel supply trip: leave the paddocks, buy fuel (or its ingredients, and craft it), come back.
// Logic only: the game is behind `World`.
//
// Real money is spent with nobody watching, so:
// - One lot at a time, and only at a price read just before by the plan that asks for it.
// - The purchase is saved as pending before it is sent. It is over once the kamas dropped by the exact
//   price AND the lot is in the bag.
// - Kamas that did not move prove nothing: the answer may be late. The purchase then stays pending,
//   the trip ends without buying anything else, and only after ANSWER_LOST_MS is it called off.
// - Anything else (another amount, a lot paid but not received) halts the ledger until the user
//   resumes it.
// - `away` is saved before leaving and cleared once the paddock window is open again, so a companion
//   killed on the way knows it has to come back (`recover`).

import {
  type Averages,
  authorise,
  type BarNeed,
  type BarRestock,
  compareRoutes,
  DEFAULT_RESTOCK_RULES,
  EMPTY_LEDGER,
  FUELS,
  type Fuel,
  type FuelSteps,
  type Halt,
  isUsedAt,
  judgePrice,
  type Ledger,
  type Offer,
  type Pending,
  type Purchase,
  planRestock,
  type RestockInput,
  type Route,
  type RouteRefusal,
  type SpendingLimits,
  type SpendingRefusal,
  settle,
  spendable
} from '@dd/core'
import { nameOf, offersText, optionsText, routeText, traceWorld } from './trace.js'

export interface Place {
  readonly x: number
  readonly y: number
}
/** Auction house selling the fuels. */
export const FUEL_SHOP: Place = { x: -19, y: 1 }
/** Auction house selling the ingredients. */
export const RESOURCE_SHOP: Place = { x: -16, y: 3 }
/** Éleveur workshop. */
export const WORKSHOP: Place = { x: -20, y: 1 }

export type Shop = 'fuel' | 'resource'

/** Any call may throw. `travel`, `buy` and `craft` return once sent: the trip looks for the effect. */
export interface World {
  /** undefined while a map loads. */
  place(): Promise<Place | undefined>
  /**
   * Why the character must not leave (fight, dialog), in French for the player. The windows this
   * interface opens, and a journey under way, are no reason.
   */
  busy(): Promise<string | undefined>
  travel(to: Place): Promise<void>
  /** Resolves once the window is seen open. */
  openShop(shop: Shop): Promise<void>
  openWorkshop(): Promise<void>
  /** Closes whichever window is open, the paddocks included; nothing open is fine. */
  closeWindow(): Promise<void>
  /** Resolves once the breeding window is seen open; already open is fine. */
  openPaddocks(): Promise<void>
  paddocksOpen(): Promise<boolean>
  averages(): Promise<Averages>
  /** Item id → quantity, whole inventory. */
  carried(): Promise<ReadonlyMap<number, number>>
  kamas(): Promise<number>
  jobLevel(): Promise<number | undefined>
  /** Asked anew from the server, window open. */
  offers(itemId: number): Promise<ReadonlyArray<Offer>>
  /** Must buy at exactly this price or not at all. */
  buy(purchase: Purchase): Promise<void>
  craft(fuelId: number, count: number): Promise<void>
}

export interface SupplyState {
  readonly ledger: Ledger
  /** Of the item of the last purchase authorised, how many were carried just before it. */
  readonly heldBefore: number
  /** Set while the character is, or may be, away from the paddocks. */
  readonly away: { readonly home: Place; readonly since: number } | null
}
export const EMPTY_SUPPLY: SupplyState = { ledger: EMPTY_LEDGER, heldBefore: 0, away: null }

export interface SupplyDeps {
  readonly world: World
  readonly store: {
    load(): Promise<SupplyState>
    save(state: SupplyState): Promise<void>
  }
  readonly limits: SpendingLimits
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  readonly log: (line: string) => void
  readonly stopped: () => boolean
  /** The character is about to leave the paddocks, for these bars. `craft`: only to buy what their
   *  extracts are made of. */
  readonly leaving?: (trip: {
    readonly craft: boolean
    readonly bars: ReadonlyArray<number>
  }) => Promise<void>
}

export interface SupplyOrder {
  readonly steps: FuelSteps
  readonly craft: boolean
  /** What the bars still need given what is carried, see `refillNeed`. */
  readonly needs: (carried: ReadonlyMap<number, number>) => ReadonlyArray<BarNeed>
}

type Answer = 'bought' | 'released' | 'halted' | 'unanswered'

/** Why the trip did not start, or ended early. */
export type Cut =
  | { readonly reason: 'stopped' }
  | { readonly reason: 'busy'; readonly what: string }
  | { readonly reason: 'no-arrival'; readonly to: Place }
  | { readonly reason: 'window'; readonly window: Window }
  | { readonly reason: 'halted'; readonly halt: Halt }
  | {
      readonly reason: 'unanswered'
      readonly purchase: Pending
      /** What became of it by the time the character was home. */
      readonly since: Exclude<Answer, 'halted'>
    }
  | {
      readonly reason: 'limit'
      readonly limit: 'per-purchase' | 'per-day' | 'reserve'
      readonly available: number
      readonly price: number
      /** Of 'per-day': when enough of the last 24 h's spending is forgotten (Unix ms). Absent: waiting
       *  is not enough, the price is above the whole budget or the kamas are too few as well. */
      readonly freeAt?: number
    }
  | { readonly reason: 'bound'; readonly bound: 'purchases' | 'reads' | 'duration' }
  | { readonly reason: 'craft-unconfirmed'; readonly fuelId: number; readonly count: number }
  | { readonly reason: 'save-failed' }
  | { readonly reason: 'failed'; readonly error: string }

type Window = Shop | 'workshop' | 'paddocks'

export interface Items {
  readonly itemId: number
  readonly count: number
}

export type SupplyOutcome = {
  readonly bought: ReadonlyArray<Items>
  readonly crafted: ReadonlyArray<Items>
  /** Kamas gone. */
  readonly spent: number
  readonly cut: Cut | null
  /** Bars left without enough fuel, with every refusal; empty when `cut` alone explains it. */
  readonly missing: ReadonlyArray<BarRestock>
  /** Before calling `supply` again. */
  readonly restMs: number
} & (
  | { readonly kind: 'stayed' | 'back' }
  /** Not home: `supply` or `recover` must be called again, it goes on from there. */
  | { readonly kind: 'stranded'; readonly stuck: Cut }
)

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const POLL_MS = 500
/** How long to wait on the spot for the answer to a purchase; it takes well under a second. */
export const ANSWER_MS = MINUTE
/** Past this, a purchase whose kamas never moved was not made: no answer is that late. */
export const ANSWER_LOST_MS = 5 * MINUTE

const TRAVEL_POLL_MS = 2 * SECOND
const TRAVEL_MS = 10 * MINUTE
/** Same map for this long: the journey was refused or interrupted. */
const STILL_MS = MINUTE
/** The first one and one resend. */
const TRAVEL_SENDS = 2
/** Time for a fight to end by itself. */
const BUSY_MS = 5 * MINUTE
const BUSY_POLL_MS = 5 * SECOND
const WINDOW_TRIES = 2
const WINDOW_RETRY_MS = 3 * SECOND

/** Every enclos waits while the character is away. The way home is not counted. */
export const TRIP_MS = 20 * MINUTE
/** Of 2 s each. 12 h of fuel for 5 enclos took 250 in a simulation with real prices. */
export const MAX_PURCHASES = 400
/** Each purchase takes one read, or two when the price moved; plus every size and ingredient once. */
export const MAX_READS = 1000
const MAX_UNANSWERED = 3
const BAG_MS = 15 * SECOND
const CRAFT_START_MS = 30 * SECOND
const CRAFT_EACH_MS = 3 * SECOND

const REST_AFTER: Readonly<Record<Exclude<Cut['reason'], 'limit'>, number>> = {
  stopped: 0,
  busy: 5 * MINUTE,
  'no-arrival': 15 * MINUTE,
  window: 15 * MINUTE,
  // Costs nothing to ask again, and the user may have resumed the ledger meanwhile.
  halted: 10 * MINUTE,
  unanswered: HOUR,
  bound: 10 * MINUTE,
  'craft-unconfirmed': 30 * MINUTE,
  'save-failed': 30 * MINUTE,
  failed: 15 * MINUTE
}
const REST_STRANDED = 10 * MINUTE
const REST_SERVED = 10 * MINUTE
const REST_NO_OFFER = HOUR
/** Averages are recomputed by the server about once a day, offers move within hours. */
const REST_ABNORMAL = 2 * HOUR
/** Only the user can bring kamas or raise the limits. */
const REST_BROKE = 6 * HOUR

const FUEL_BY_ID: ReadonlyMap<number, Fuel> = new Map(FUELS.map((f) => [f.id, f]))
const samePlace = (a: Place | undefined, b: Place) => a?.x === b.x && a.y === b.y
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
const sum = (ns: ReadonlyArray<number>) => ns.reduce((a, b) => a + b, 0)
const leftToPay = (route: Route) => sum(route.lines.map((line) => line.cost))
const withoutLotLimit = (limits: SpendingLimits): SpendingLimits => ({
  ...limits,
  perPurchase: Number.POSITIVE_INFINITY
})
const setsCarried = (fuel: Fuel, carried: ReadonlyMap<number, number>) =>
  Math.min(...fuel.recipe.map(([id, each]) => Math.floor((carried.get(id) ?? 0) / each)))

const cutOf = (refusal: SpendingRefusal, price: number): Cut => {
  switch (refusal.reason) {
    case 'halted':
      return { reason: 'halted', halt: refusal.halt }
    case 'pending':
      return { reason: 'unanswered', purchase: refusal.purchase, since: 'unanswered' }
    case 'per-purchase':
    case 'per-day':
    case 'reserve':
      return { reason: 'limit', limit: refusal.reason, available: refusal.available, price }
    default:
      return { reason: 'failed', error: refusal.reason }
  }
}

type Seen = { readonly kamas: number; readonly held: number }
type Evidence = 'paid-and-received' | 'nothing-moved' | 'mismatch'

const weigh = (purchase: Pending, heldBefore: number, seen: Seen): Evidence => {
  const paid = purchase.kamas - seen.kamas
  const received = seen.held - heldBefore >= purchase.lot
  if (paid === purchase.price && received) return 'paid-and-received'
  return paid === 0 && !received ? 'nothing-moved' : 'mismatch'
}

/** What trip and recovery share: the saved state, moving, windows, settling and the way home. */
const openSession = (deps: SupplyDeps, loaded: SupplyState) => {
  const { world, store, sleep, now, log, stopped } = deps
  let state = loaded
  let saved = true
  const bought = new Map<number, number>()
  const crafted = new Map<number, number>()
  let spent = 0

  const add = (to: Map<number, number>, itemId: number, n: number) =>
    to.set(itemId, (to.get(itemId) ?? 0) + n)
  const attempt = async (what: string, run: () => Promise<void>): Promise<boolean> => {
    try {
      await run()
      return true
    } catch (err) {
      log(`supply: ${what} failed: ${messageOf(err)}`)
      return false
    }
  }
  const persist = async (next: SupplyState) => {
    saved = await attempt('saving', () => store.save(next))
    const { ledger, away } = next
    if (saved)
      log(
        `supply: accounts saved: purchases ${ledger.state.kind}, ${away ? 'away from' : 'at'} the paddocks`
      )
    return saved
  }

  const look = async (itemId: number): Promise<Seen | undefined> => {
    try {
      const kamas = await world.kamas()
      return { kamas, held: (await world.carried()).get(itemId) ?? 0 }
    } catch (err) {
      log(`supply: reading the kamas or the bag failed: ${messageOf(err)}`)
      return undefined
    }
  }

  const settlePending = async (
    until: number,
    patient: () => boolean = () => true
  ): Promise<Answer | undefined> => {
    if (state.ledger.state.kind !== 'pending') return undefined
    const { purchase } = state.ledger.state
    const from = now()
    log(`supply: purchase #${purchase.id} sent, waiting for the kamas and the bag to move`)
    for (;;) {
      const lastLook = now() >= until || !patient()
      const seen = await look(purchase.itemId)
      const evidence = seen && weigh(purchase, state.heldBefore, seen)
      const conclusive =
        evidence === 'paid-and-received' ||
        (evidence === 'nothing-moved' && now() - purchase.at >= ANSWER_LOST_MS) ||
        (evidence === 'mismatch' && now() >= until)
      if (seen && conclusive) {
        const { kamas } = seen
        const { ledger } = settle(state.ledger, purchase.id, kamas, now())
        const halt: Halt = { reason: 'kamas-mismatch', purchase, kamasAfter: kamas, at: now() }
        state = {
          ...state,
          ledger: evidence === 'mismatch' ? { ...ledger, state: { kind: 'halted', halt } } : ledger
        }
        await persist(state)
        spent += Math.max(0, purchase.kamas - kamas)
        if (evidence === 'paid-and-received') add(bought, purchase.itemId, purchase.lot)
        const answer =
          evidence === 'mismatch' ? 'halted' : evidence === 'nothing-moved' ? 'released' : 'bought'
        log(
          `supply: purchase #${purchase.id}, ${purchase.lot} × ${nameOf(purchase.itemId)} at ${purchase.price}: ${answer} (${evidence}) after ${now() - from} ms, kamas ${purchase.kamas} → ${kamas}, carried ${state.heldBefore} → ${seen.held}`
        )
        return answer
      }
      if (lastLook) {
        log(
          `supply: purchase #${purchase.id}: no answer after ${now() - from} ms, kamas ${purchase.kamas} → ${seen?.kamas ?? 'unreadable'}, carried ${state.heldBefore} → ${seen?.held ?? 'unreadable'} (${evidence ?? 'nothing seen'})`
        )
        return 'unanswered'
      }
      await sleep(POLL_MS)
    }
  }

  const purchase = async (order: Purchase): Promise<Cut | undefined> => {
    const kamas = await world.kamas()
    const heldBefore = (await world.carried()).get(order.itemId) ?? 0
    const asked = authorise(state.ledger, deps.limits, order, kamas, now())
    const what = `${order.lot} × ${nameOf(order.itemId)} at ${order.price}`
    if (!asked.ok) {
      log(`supply: purchase of ${what} not allowed: ${JSON.stringify(asked.refusal)}`)
      return cutOf(asked.refusal, order.price)
    }
    log(`supply: purchase #${asked.pending.id} allowed: ${what}, kamas ${kamas}`)
    const pending: SupplyState = { ...state, ledger: asked.ledger, heldBefore }
    if (!(await persist(pending))) return { reason: 'save-failed' }
    state = pending
    // A purchase that throws may have been sent all the same: only the kamas tell.
    await attempt('buying', () => world.buy(order))
    const answer = await settlePending(now() + ANSWER_MS)
    if (state.ledger.state.kind === 'halted')
      return { reason: 'halted', halt: state.ledger.state.halt }
    if (answer !== 'bought')
      return { reason: 'unanswered', purchase: asked.pending, since: 'unanswered' }
    return saved ? undefined : { reason: 'save-failed' }
  }

  const seeIngredients = async (fuel: Fuel, count: number): Promise<Cut | undefined> => {
    const from = now()
    const until = from + BAG_MS
    for (let looks = 1; ; looks++) {
      let sets = 0
      let kinds = 0
      await attempt('reading the bag', async () => {
        const carried = await world.carried()
        kinds = carried.size
        sets = setsCarried(fuel, carried)
      })
      if (sets >= count) {
        if (looks > 1) log(`supply: ingredients seen after ${now() - from} ms`)
        return undefined
      }
      if (looks === 1) log(`supply: ingredients not in the bag yet (${kinds} kinds of items seen)`)
      if (now() >= until) {
        log(`supply: the bag shows ingredients for ${sets} × ${fuel.name}, not ${count}`)
        return { reason: 'craft-unconfirmed', fuelId: fuel.id, count }
      }
      await sleep(POLL_MS)
    }
  }

  const craft = async (fuel: Fuel, count: number): Promise<Cut | undefined> => {
    const held = async () => (await world.carried()).get(fuel.id) ?? 0
    const before = await held()
    const from = now()
    const until = from + CRAFT_START_MS + count * CRAFT_EACH_MS
    log(`supply: crafting ${count} × ${fuel.name}, ${before} carried`)
    await attempt('crafting', () => world.craft(fuel.id, count))
    let made = 0
    for (;;) {
      await attempt('looking for the craft', async () => {
        made = Math.max(0, (await held()) - before)
      })
      if (made >= count || now() >= until) break
      await sleep(POLL_MS)
    }
    log(`supply: ${made} of ${count} × ${fuel.name} made after ${now() - from} ms`)
    if (made > 0) add(crafted, fuel.id, made)
    return made >= count
      ? undefined
      : { reason: 'craft-unconfirmed', fuelId: fuel.id, count: count - made }
  }

  const whyBusy = async (): Promise<string | undefined> => {
    try {
      return await world.busy()
    } catch (err) {
      return `état illisible (${messageOf(err)})`
    }
  }
  const whereNow = () => world.place().catch(() => undefined)

  const waitUntilFree = async (giveUp: () => Cut | undefined): Promise<Cut | undefined> => {
    const until = now() + BUSY_MS
    for (;;) {
      const what = await whyBusy()
      if (what === undefined) return undefined
      const cut = giveUp()
      if (cut) return cut
      if (now() >= until) return { reason: 'busy', what }
      await sleep(BUSY_POLL_MS)
    }
  }

  const go = async (to: Place, giveUp: () => Cut | undefined): Promise<Cut | undefined> => {
    await attempt('closing the window', () => world.closeWindow())
    const from = now()
    const until = from + TRAVEL_MS
    let here = await whereNow()
    if (samePlace(here, to)) {
      log(`supply: already in ${to.x},${to.y}`)
      return undefined
    }
    for (let sent = 0; sent < TRAVEL_SENDS && now() < until; sent++) {
      const held = await waitUntilFree(giveUp)
      if (held) return held
      log(`supply: travelling to ${to.x},${to.y}, try ${sent + 1} of ${TRAVEL_SENDS}`)
      await attempt('travelling', () => world.travel(to))
      let movedAt = now()
      while (now() - movedAt < STILL_MS && now() < until) {
        await sleep(TRAVEL_POLL_MS)
        const place = await whereNow()
        if (samePlace(place, to)) {
          log(`supply: arrived in ${to.x},${to.y} after ${now() - from} ms`)
          return undefined
        }
        const cut = giveUp()
        if (cut) return cut
        if ((await whyBusy()) !== undefined) {
          const stuck = await waitUntilFree(giveUp)
          if (stuck) return stuck
          movedAt = now()
        } else if (place && !samePlace(here, place)) {
          here = place
          movedAt = now()
        }
      }
    }
    log(`supply: ${to.x},${to.y} not reached after ${now() - from} ms`)
    return { reason: 'no-arrival', to }
  }

  const open = async (window: Window): Promise<Cut | undefined> => {
    for (let tries = 0; tries < WINDOW_TRIES; tries++) {
      if (tries > 0) {
        log(`supply: trying again in ${WINDOW_RETRY_MS} ms`)
        await sleep(WINDOW_RETRY_MS)
      }
      const opened = await attempt(`opening the window (${window})`, () => {
        if (window === 'workshop') return world.openWorkshop()
        if (window === 'paddocks') return world.openPaddocks()
        return world.openShop(window)
      })
      if (opened) return undefined
    }
    return { reason: 'window', window }
  }

  /** When enough of the last 24 h's spending is forgotten; undefined: never by waiting. */
  const freedAt = (price: number, kamas: number, limits: SpendingLimits) =>
    state.ledger.spent
      .map(({ at }) => at + DAY)
      .sort((a, b) => a - b)
      .find((at) => at > now() && spendable(state.ledger, limits, kamas, at) >= price)
  /** The rest that follows the ledger. */
  const untilSpendable = (price: number, kamas: number) => {
    const freed = freedAt(price, kamas, deps.limits)
    return freed === undefined ? REST_BROKE : freed - now()
  }
  const withFreeAt = (cut: Cut | null, kamas: number): Cut | null => {
    if (cut?.reason !== 'limit' || cut.limit !== 'per-day') return cut
    // A whole craft may cost more than one lot is allowed to.
    const freeAt = freedAt(cut.price, kamas, withoutLotLimit(deps.limits))
    return freeAt === undefined ? cut : { ...cut, freeAt }
  }
  const restAfter = (cut: Cut | null, missing: ReadonlyArray<BarRestock>, kamas: number) => {
    if (cut?.reason === 'unanswered' && cut.since !== 'released') return REST_SERVED
    if (cut && cut.reason !== 'limit') return REST_AFTER[cut.reason]
    if (missing.length > 0)
      return Math.min(
        ...missing.map(({ refused }) => {
          const tooDear = refused.flatMap(({ why }) =>
            why.reason === 'above-max-purchase' ? why.price : []
          )
          if (tooDear.length > 0) return untilSpendable(Math.min(...tooDear), kamas)
          return refused.some(
            ({ why }) => why.reason === 'no-offer' || why.reason === 'lots-too-big'
          )
            ? REST_NO_OFFER
            : REST_ABNORMAL
        })
      )
    return cut ? untilSpendable(cut.price, kamas) : REST_SERVED
  }

  /** What the ledger knows by now tells more than the reason the trip was cut for. */
  const amend = (cut: Cut | null, late: Answer | undefined): Cut | null => {
    if (state.ledger.state.kind === 'halted')
      return { reason: 'halted', halt: state.ledger.state.halt }
    if (cut?.reason === 'unanswered' && late && late !== 'halted') return { ...cut, since: late }
    return cut
  }

  const report = async (cut: Cut | null, missing: ReadonlyArray<BarRestock> = []) => {
    const items = (from: ReadonlyMap<number, number>) =>
      [...from].map(([itemId, count]) => ({ itemId, count }))
    const kamas = await world.kamas().catch(() => 0)
    const restMs = restAfter(cut, missing, kamas)
    return {
      bought: items(bought),
      crafted: items(crafted),
      spent,
      cut: withFreeAt(cut, kamas),
      missing,
      restMs
    }
  }

  /** Home whatever happened, stop or not, then settles what the trip left pending. */
  const comeBack = async (
    cut: Cut | null,
    missing: ReadonlyArray<BarRestock> = []
  ): Promise<SupplyOutcome> => {
    const { away } = state
    if (away)
      log(
        `supply: going home to ${away.home.x},${away.home.y}${cut ? `, trip cut: ${JSON.stringify(cut)}` : ''}`
      )
    const stuck = away
      ? ((await go(away.home, () => undefined)) ?? (await open('paddocks')))
      : undefined
    // At home the companion refuels, which spends what was received: settle before that.
    let late: Answer | undefined
    if (state.ledger.state.kind === 'pending')
      late = await settlePending(
        state.ledger.state.purchase.at + ANSWER_LOST_MS,
        () => !stopped() && !stuck
      )
    const end = await report(amend(cut, late), missing)
    if (stuck) return { ...end, kind: 'stranded', stuck, restMs: REST_STRANDED }
    if (away) {
      state = { ...state, away: null }
      await persist(state)
    }
    return { ...end, kind: away ? 'back' : 'stayed' }
  }

  return {
    ledger: () => state.ledger,
    leave: async (home: Place) => {
      const away: SupplyState = { ...state, away: { home, since: now() } }
      if (!(await persist(away))) return false
      state = away
      return true
    },
    isAway: () => state.away !== null,
    settlePending,
    purchase,
    seeIngredients,
    craft,
    whyBusy,
    whereNow,
    go,
    open,
    report,
    comeBack
  }
}
type Craft = { readonly fuel: Fuel; readonly count: number }
type Session = ReturnType<typeof openSession>

type ShopStep =
  | { readonly kind: 'read'; readonly items: ReadonlyArray<number> }
  | { readonly kind: 'buy'; readonly purchase: Purchase; readonly bar: BarRestock }
  | { readonly kind: 'done' }

/**
 * Of a recipe, the ingredient with the most still to buy goes first, so that they grow together: when
 * a price climbs too high on the way, what was bought makes whole fuels all the same.
 */
const firstPurchase = (bars: ReadonlyArray<BarRestock>): ShopStep => {
  for (const bar of bars) {
    const each = new Map(bar.route?.fuel.recipe)
    const setsLeft = ({ itemId, count }: Route['lines'][number]) => count / (each.get(itemId) ?? 1)
    const lines = [...(bar.route?.lines ?? [])].sort((a, b) => setsLeft(b) - setsLeft(a))
    for (const line of lines)
      if (!line.estimated && line.purchases[0])
        return { kind: 'buy', purchase: line.purchases[0], bar }
  }
  return { kind: 'done' }
}

type Prices = Pick<RestockInput, 'averages'> & { readonly jobLevel: number | undefined }

/** One outing: decides per bar, from the real prices as they are read, and buys. */
const planOuting = (
  { world, limits, now, log, stopped }: SupplyDeps,
  { steps, craft, needs }: SupplyOrder,
  { averages, jobLevel }: Prices,
  session: Session
) => {
  const deadline = now() + TRIP_MS
  const offers = new Map<number, ReadonlyArray<Offer>>()
  /**
   * Bars with an ingredient bought: their craft is kept. The planner counts carried ingredients at
   * their average, so one bought at a bargain would make it change its mind and buy everything twice.
   */
  const started = new Map<number, Fuel>()
  /** Bars whose craft was given up, with the refusals of the craft. */
  const toBuy = new Map<number, BarRestock['refused']>()
  let reads = 0
  let unanswered = 0
  let purchases = 0

  const sizesOf = (bar: number) => FUELS.filter((f) => f.bar === bar && isUsedAt(steps)(f))
  /** An ingredient without an average can never be judged, so its recipe is never made. */
  const craftableSizes = (bar: number) =>
    craft && jobLevel !== undefined
      ? sizesOf(bar).filter(
          (f) => f.level <= jobLevel && f.recipe.every(([id]) => (averages.get(id) ?? 0) > 0)
        )
      : []

  /** The planner names the last lot it refused, not the one that needs the least kamas. */
  const withCheapestLot = (why: RouteRefusal): RouteRefusal => {
    if (why.reason !== 'above-max-purchase') return why
    const fair = (offers.get(why.itemId) ?? []).filter(
      ({ lot, price }) => judgePrice(why.itemId, price / lot, averages).ok
    )
    return { ...why, price: Math.min(why.price, ...fair.map(({ price }) => price)) }
  }

  /**
   * What is really carried once the crafts are done: with the workshop open, the game lists 1355 more
   * kinds of items (the bank, by the look of it), and fuel in there does not reach the paddocks.
   */
  let atWorkshop: ReadonlyMap<number, number> | undefined
  /** The needs as last planned, with what was carried: for the journal. */
  let planned: Pick<RestockInput, 'carried' | 'needs' | 'rules'> | undefined
  const bars = async (): Promise<BarRestock[]> => {
    const carried = new Map(atWorkshop ?? (await world.carried()))
    const kamas = await world.kamas()
    const wanted = needs(carried).filter((need) => need.points > 0)
    const maxPurchase = spendable(session.ledger(), limits, kamas, now())
    let budget = spendable(session.ledger(), withoutLotLimit(limits), kamas, now())
    planned = { carried: new Map(carried), needs: wanted, rules: { maxPurchase } }

    const planBar = (need: BarNeed, over: Partial<RestockInput>): BarRestock => {
      const plan = planRestock({
        steps,
        needs: [need],
        averages,
        offers,
        carried,
        craft: craft && { jobLevel },
        rules: { maxPurchase },
        ...over
      }).bars[0]
      return {
        ...need,
        route: plan?.route ?? null,
        refused: (plan?.refused ?? []).map((r) => ({ ...r, why: withCheapestLot(r.why) }))
      }
    }
    const buying = (need: BarNeed, craftRefused: BarRestock['refused']): BarRestock => {
      const plan = planBar(need, { craft: false })
      return {
        ...plan,
        refused: [...plan.refused.filter((r) => r.kind === 'buy'), ...craftRefused]
      }
    }
    const crafting = (need: BarNeed, fuel: Fuel) => {
      const kept = new Set([...fuel.recipe.map(([id]) => id), ...FUELS.map((f) => f.id)])
      const unsold = sizesOf(need.bar).map((f) => [f.id, []] as const)
      return planBar(need, {
        begun: fuel,
        averages: new Map([...averages].filter(([id]) => kept.has(id))),
        offers: new Map<number, ReadonlyArray<Offer>>([...offers, ...unsold])
      })
    }
    const decide = (need: BarNeed): BarRestock => {
      const refused = toBuy.get(need.bar)
      if (refused) return buying(need, refused)
      const fuel = started.get(need.bar)
      const plan = fuel ? crafting(need, fuel) : planBar(need, {})
      const craftRefused = plan.refused.filter(
        (r) => r.kind === 'craft' && (!fuel || r.fuelId === fuel.id)
      )
      if (plan.route?.kind !== 'craft') return fuel ? buying(need, craftRefused) : plan
      const price = leftToPay(plan.route)
      const itemId = plan.route.fuel.id
      if (price > budget)
        return buying(need, [
          ...craftRefused,
          { kind: 'craft', fuelId: itemId, why: { reason: 'above-max-purchase', itemId, price } }
        ])
      if (!fuel) return plan
      const instead = buying(need, craftRefused)
      if (instead.route && instead.route.cost < price) return instead
      // A price that climbed on the way can make another craft cheaper, even from nothing.
      const other = planBar(need, {})
      return other.route?.kind === 'craft' &&
        other.route.fuel.id !== fuel.id &&
        other.route.lines.length > 0 &&
        other.route.cost < price * (1 - DEFAULT_RESTOCK_RULES.minCraftSaving)
        ? other
        : plan
    }

    const startedFirst = [...wanted].sort(
      (a, b) => Number(started.has(b.bar)) - Number(started.has(a.bar))
    )
    return startedFirst.map((need) => {
      const bar = decide(need)
      if (bar.route?.kind === 'craft') {
        budget -= leftToPay(bar.route)
        for (const [id, each] of bar.route.fuel.recipe)
          carried.set(id, Math.max(0, (carried.get(id) ?? 0) - bar.route.count * each))
      }
      return bar
    })
  }

  const tired = (): Cut | undefined => {
    if (stopped()) return { reason: 'stopped' }
    if (now() >= deadline) return { reason: 'bound', bound: 'duration' }
    return undefined
  }
  const shoppedOut = (): Cut | undefined => {
    if (reads >= MAX_READS) return { reason: 'bound', bound: 'reads' }
    if (purchases >= MAX_PURCHASES) return { reason: 'bound', bound: 'purchases' }
    return undefined
  }
  const read = async (itemId: number) => {
    reads++
    try {
      const seen = await world.offers(itemId)
      offers.set(itemId, seen)
      log(`supply: ${offersText(itemId, seen, averages)}`)
      unanswered = 0
    } catch (err) {
      // The server may not answer for an item nobody sells: that one is skipped. Several in a row
      // means the window or the bridge.
      if (++unanswered >= MAX_UNANSWERED) throw err
      log(`supply: no offers for ${nameOf(itemId)}: ${messageOf(err)}`)
      offers.set(itemId, [])
    }
  }

  const shop = async (
    next: (bars: ReadonlyArray<BarRestock>) => ShopStep
  ): Promise<Cut | undefined> => {
    let justRead: number | undefined
    for (;;) {
      const cut = tired() ?? shoppedOut()
      if (cut) return cut
      const todo = next(await bars())
      if (todo.kind === 'done') {
        log('supply: nothing more to do in this shop')
        return undefined
      }
      if (todo.kind === 'read') {
        log(`supply: ${todo.items.length} price(s) to read`)
        for (const itemId of todo.items) {
          const cut = tired() ?? shoppedOut()
          if (cut) return cut
          await read(itemId)
        }
        justRead = undefined
      } else if (todo.purchase.itemId !== justRead) {
        log(`supply: reading ${nameOf(todo.purchase.itemId)} again just before buying it`)
        await read(todo.purchase.itemId)
        justRead = todo.purchase.itemId
      } else {
        if (todo.bar.route?.kind === 'craft') started.set(todo.bar.bar, todo.bar.route.fuel)
        purchases++
        if (todo.bar.route)
          log(`supply: buying for bar ${todo.bar.bar}: ${routeText(todo.bar.route)}`)
        const cut = await session.purchase(todo.purchase)
        if (cut) return cut
        justRead = undefined
      }
    }
  }

  const unreadOf = (items: ReadonlyArray<number>): ShopStep | undefined => {
    const unread = [...new Set(items)].filter((id) => !offers.has(id))
    return unread.length > 0 ? { kind: 'read', items: unread } : undefined
  }
  const readFuels = (all: ReadonlyArray<BarRestock>): ShopStep =>
    unreadOf(all.flatMap(({ bar }) => sizesOf(bar).map((f) => f.id))) ?? { kind: 'done' }
  const buyFuels =
    (inScope: (bar: number) => boolean) =>
    (all: ReadonlyArray<BarRestock>): ShopStep => {
      const scope = all.filter(({ bar }) => inScope(bar))
      const toRead = readFuels(scope)
      if (toRead.kind === 'read') return toRead
      return firstPurchase(scope.filter(({ route }) => route?.kind === 'buy'))
    }

  /** Every option of every bar and the one kept. */
  const explain = (when: string, all: ReadonlyArray<BarRestock>) => {
    for (const { bar, points, route } of all) {
      log(
        `supply: bar ${bar}, ${points} points, ${when}: ${route ? routeText(route) : 'nothing acceptable'}`
      )
      if (!planned) continue
      const input = { steps, averages, offers, craft: craft && { jobLevel }, ...planned }
      const { routes, refused } = compareRoutes({ bar, points }, input)
      for (const line of optionsText(routes, refused)) log(`supply:   ${line}`)
    }
  }
  /** Every ingredient of every size, before the first choice: an average can hide a bargain. */
  const readIngredients = (all: ReadonlyArray<BarRestock>): ShopStep =>
    unreadOf(
      all.flatMap(({ bar }) =>
        toBuy.has(bar) ? [] : craftableSizes(bar).flatMap((f) => f.recipe.map(([id]) => id))
      )
    ) ?? { kind: 'done' }

  const ingredientStep = (all: ReadonlyArray<BarRestock>): ShopStep => {
    const toRead = readIngredients(all)
    if (toRead.kind === 'read') return toRead
    for (const { bar, route, refused } of all)
      if (route?.kind === 'buy' && !toBuy.has(bar))
        toBuy.set(
          bar,
          refused.filter((r) => r.kind === 'craft')
        )
    const crafts = all.filter(({ route }) => route?.kind === 'craft')
    return firstPurchase(crafts)
  }

  const visit = async (place: Place, window: Window) => {
    const cut = tired()
    if (cut) return cut
    atWorkshop = undefined
    return (await session.go(place, tired)) ?? (await session.open(window))
  }

  /** Also what a craft given up half way can still make. */
  const craftable = async (): Promise<Craft[]> => {
    const carried = new Map(await world.carried())
    return (await bars()).flatMap(({ bar, points, route }) => {
      const ready = route?.kind === 'craft' && route.lines.length === 0 ? route.fuel : undefined
      const fuel = started.get(bar) ?? ready
      if (!fuel) return []
      const count = Math.min(Math.ceil(points / fuel.add), setsCarried(fuel, carried))
      if (count <= 0) return []
      for (const [id, each] of fuel.recipe) carried.set(id, (carried.get(id) ?? 0) - count * each)
      return [{ fuel, count }]
    })
  }
  /**
   * What was decided before the workshop is made there or the trip ends: on the third trial the bag
   * showed no ingredient just after the window opened, and the fuel was bought on top of them.
   */
  const craftAll = async (crafts: ReadonlyArray<Craft>): Promise<Cut | undefined> => {
    for (const { fuel, count } of crafts) {
      const cut =
        tired() ?? (await session.seeIngredients(fuel, count)) ?? (await session.craft(fuel, count))
      if (cut) return cut
    }
    return undefined
  }

  const craftReady = async (): Promise<Cut | undefined> => {
    const crafts = await craftable()
    if (crafts.length === 0) {
      log('supply: nothing to craft')
      return undefined
    }
    log(`supply: to craft: ${crafts.map((c) => `${c.count} × ${c.fuel.name}`).join(', ')}`)
    const carried = new Map(await world.carried())
    const cut = (await visit(WORKSHOP, 'workshop')) ?? (await craftAll(crafts))
    if (cut) return cut
    const change = (id: number, n: number) =>
      carried.set(id, Math.max(0, (carried.get(id) ?? 0) + n))
    for (const { fuel, count } of crafts) {
      for (const [id, each] of fuel.recipe) change(id, -count * each)
      change(fuel.id, count)
    }
    atWorkshop = carried
    return undefined
  }

  const buyOnly = async () => {
    const cut = (await visit(FUEL_SHOP, 'fuel')) ?? (await shop(readFuels))
    if (cut) return cut
    explain('every price read', await bars())
    return shop(buyFuels(() => true))
  }

  const buyIngredients = async (): Promise<Cut | undefined> => {
    const crafts = (await bars()).flatMap(({ route }) =>
      route?.kind === 'craft' && route.lines.length > 0 ? route.fuel : []
    )
    if (crafts.length === 0) {
      log('supply: no ingredient to buy')
      return undefined
    }
    log(`supply: back for the ingredients of ${crafts.map((f) => f.name).join(', ')}`)
    const cut = await visit(RESOURCE_SHOP, 'resource')
    if (cut) return cut
    // Read minutes ago, before the fuels: all of a recipe is read again before any of it is bought.
    for (const [id] of crafts.flatMap((fuel) => fuel.recipe)) offers.delete(id)
    const unread = await shop(readIngredients)
    if (unread) return unread
    explain('ingredients read again', await bars())
    return shop(ingredientStep)
  }

  const run = async (): Promise<Cut | undefined> => {
    if ((await bars()).every(({ bar }) => craftableSizes(bar).length === 0)) return buyOnly()
    const read =
      (await visit(RESOURCE_SHOP, 'resource')) ??
      (await shop(readIngredients)) ??
      (await visit(FUEL_SHOP, 'fuel')) ??
      (await shop(readFuels))
    if (read) return read
    const all = await bars()
    explain('every price read', all)
    const cut = (await shop(buyFuels(() => true))) ?? (await buyIngredients())
    // Too many purchases, but still time to craft what they bought.
    if (cut && !(cut.reason === 'bound' && cut.bound !== 'duration')) return cut
    const crafted = await craftReady()
    if (cut || crafted) return crafted ?? cut
    const again = (await bars()).filter(({ bar, route }) => toBuy.has(bar) && route)
    if (again.length === 0) return undefined
    log(`supply: ${again.length} bar(s) to buy ready made`)
    const arrived = await visit(FUEL_SHOP, 'fuel')
    if (arrived) return arrived
    for (const { bar } of again) for (const fuel of sizesOf(bar)) offers.delete(fuel.id)
    return shop(buyFuels((bar) => toBuy.has(bar)))
  }

  const cheapestUnit = (bar: number) =>
    Math.min(...sizesOf(bar).flatMap((f) => averages.get(f.id) || []))

  return { bars, run, cheapestUnit, explain }
}

/** The limit in the way of the cheapest thing refused for its price alone. */
const limitHit = async (
  { world, limits, now }: SupplyDeps,
  ledger: Ledger,
  missing: ReadonlyArray<BarRestock>
): Promise<Cut | null> => {
  const tooDear = missing
    .flatMap(({ refused }) => refused)
    .flatMap(({ kind, fuelId, why }) =>
      why.reason === 'above-max-purchase'
        ? [{ ...why, wholeCraft: kind === 'craft' && why.itemId === fuelId }]
        : []
    )
    .sort((a, b) => a.price - b.price)[0]
  if (!tooDear) return null
  const inTheWay = tooDear.wholeCraft ? withoutLotLimit(limits) : limits
  const order = { itemId: tooDear.itemId, lot: 1, price: Math.ceil(tooDear.price) }
  const asked = authorise(ledger, inTheWay, order, await world.kamas(), now())
  return asked.ok ? null : cutOf(asked.refusal, order.price)
}

const NOTHING: SupplyOutcome = {
  kind: 'stayed',
  bought: [],
  crafted: [],
  spent: 0,
  cut: null,
  missing: [],
  restMs: 0
}
const nothingDone = (error: string): SupplyOutcome => ({
  ...NOTHING,
  cut: { reason: 'failed', error },
  restMs: REST_AFTER.failed
})

/** Ends what a companion before this one left under way: a purchase to settle, a way back to do. */
const resumeSession = async (session: Session, now: () => number): Promise<SupplyOutcome> => {
  const { state } = session.ledger()
  await session.settlePending(now() + ANSWER_MS)
  const cut: Cut | null =
    state.kind === 'pending'
      ? { reason: 'unanswered', purchase: state.purchase, since: 'unanswered' }
      : null
  const settled = cut && session.ledger().state.kind === 'open'
  return session.comeBack(settled ? null : cut)
}

/** The same trip with its journal: every step, every change seen, how it ended. */
const traced = async (
  what: string,
  given: SupplyDeps,
  run: (deps: SupplyDeps) => Promise<SupplyOutcome>
): Promise<SupplyOutcome> => {
  const { log, now, limits } = given
  const from = now()
  log(`supply: ${what} begins, limits ${JSON.stringify(limits)}`)
  const out = await run({ ...given, world: traceWorld(given.world, log, now) })
  log(`supply: ${what} ends after ${now() - from} ms: ${JSON.stringify(out)}`)
  return out
}

/** To call when the companion starts. Does nothing when nothing was under way. */
export const recover = (deps: SupplyDeps) => traced('recovery', deps, recoverTrip)

async function recoverTrip(deps: SupplyDeps): Promise<SupplyOutcome> {
  try {
    const session = openSession(deps, await deps.store.load())
    const underWay = session.isAway() || session.ledger().state.kind === 'pending'
    return underWay ? await resumeSession(session, deps.now) : NOTHING
  } catch (err) {
    return nothingDone(messageOf(err))
  }
}

/** What a trip would do now, from the average prices alone. Only reads. */
export async function previewTrip(
  deps: SupplyDeps,
  order: SupplyOrder
): Promise<{ readonly bars: ReadonlyArray<BarRestock>; readonly budgetLeft: number }> {
  const { world, limits, now } = deps
  const session = openSession(deps, await deps.store.load())
  const averages = await world.averages()
  const jobLevel = order.craft ? await world.jobLevel() : undefined
  const bars = await planOuting(deps, order, { averages, jobLevel }, session).bars()
  const left = spendable(session.ledger(), withoutLotLimit(limits), await world.kamas(), now())
  return { bars, budgetLeft: Math.max(0, left) }
}

/** One trip. Never throws, and never returns without having tried to bring the character home. */
export const supply = (deps: SupplyDeps, order: SupplyOrder) =>
  traced(`trip (steps ${order.steps.join()}, craft ${order.craft ? 'on' : 'off'})`, deps, (d) =>
    supplyTrip(d, order)
  )

async function supplyTrip(deps: SupplyDeps, order: SupplyOrder): Promise<SupplyOutcome> {
  const { world, stopped, now, log } = deps
  let session: Session
  try {
    session = openSession(deps, await deps.store.load())
  } catch (err) {
    return nothingDone(messageOf(err))
  }
  if (session.isAway()) return resumeSession(session, now)

  const stay = async (cut: Cut | null, missing: ReadonlyArray<BarRestock> = []) => ({
    ...(await session.report(cut, missing)),
    kind: 'stayed' as const
  })
  try {
    if (stopped()) return await stay({ reason: 'stopped' })
    const { state } = session.ledger()
    if (state.kind === 'pending') return await resumeSession(session, now)
    if (state.kind === 'halted') return await stay({ reason: 'halted', halt: state.halt })
    const what = await session.whyBusy()
    if (what !== undefined) return await stay({ reason: 'busy', what })
    const home = await session.whereNow()
    if (!home) return await stay({ reason: 'busy', what: 'carte en chargement' })

    const averages = await world.averages()
    const jobLevel = order.craft ? await world.jobLevel() : undefined
    const outing = planOuting(deps, order, { averages, jobLevel }, session)
    const estimate = await outing.bars()
    outing.explain('from the average prices', estimate)
    const routed = estimate.filter(({ route }) => route)
    if (routed.length === 0) return await stay(null, estimate)
    const price = Math.min(
      ...routed.map(({ bar, route }) =>
        route?.kind === 'craft' ? 1 : Math.ceil(outing.cheapestUnit(bar))
      )
    )
    const probe = { itemId: 0, lot: 1, price }
    const asked = authorise(session.ledger(), deps.limits, probe, await world.kamas(), now())
    const nothingToPay = routed.some(
      ({ route }) => route?.kind === 'craft' && route.lines.length === 0
    )
    if (!asked.ok && !nothingToPay) return await stay(cutOf(asked.refusal, price))

    // Home is where the paddocks can be opened again: leaving from elsewhere ends with nowhere to go.
    const noPaddock = await session.open('paddocks')
    if (noPaddock) return await stay(noPaddock)
    if (!(await session.leave(home))) return await stay({ reason: 'save-failed' })
    await deps.leaving?.({
      craft: routed.every(({ route }) => route?.kind === 'craft'),
      bars: routed.map(({ bar }) => bar)
    })
    log(`supply: leaving ${home.x},${home.y} for ${routed.length} bar(s)`)
    let cut: Cut | null = null
    let missing: ReadonlyArray<BarRestock> = []
    try {
      cut = (await outing.run()) ?? null
      if (!cut) {
        missing = await outing.bars()
        outing.explain('still missing', missing)
        cut = await limitHit(deps, session.ledger(), missing)
      }
    } catch (err) {
      cut = { reason: 'failed', error: messageOf(err) }
    }
    return await session.comeBack(cut, missing)
  } catch (err) {
    if (session.isAway()) return session.comeBack({ reason: 'failed', error: messageOf(err) })
    return nothingDone(messageOf(err))
  }
}

export const NOTICE_MAX = 400

const kamasText = (n: number) => `${String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, ' ')} kamas`
const itemsText = (items: ReadonlyArray<Items>) =>
  items.map(({ itemId, count }) => `${count} × ${nameOf(itemId)}`).join(', ')
const lotText = ({ lot, itemId }: Purchase) => `${lot} × ${nameOf(itemId)}`

const haltText = ({ purchase, kamasAfter }: Halt) => {
  const paid = purchase.kamas - kamasAfter
  const what =
    paid === purchase.price
      ? `${lotText(purchase)} payé ${kamasText(paid)} mais pas reçu`
      : `${kamasText(paid)} partis pour ${lotText(purchase)} à ${kamasText(purchase.price)}`
  return `Achats bloqués, à vérifier en jeu : ${what}. Pour reprendre, mets le budget par jour à 0, puis remets-le.`
}

const WINDOW_NAMES: Readonly<Record<Window, string>> = {
  fuel: "l'hôtel de vente des carburants",
  resource: "l'hôtel de vente des ressources",
  workshop: "l'atelier d'Éleveur",
  paddocks: "la fenêtre d'élevage"
}
const LIMIT_NAMES = {
  'per-purchase': 'plafond par achat',
  'per-day': 'budget du jour',
  reserve: 'kamas au-dessus de la réserve'
} as const
const BOUND_NAMES = {
  purchases: "trop d'achats",
  reads: 'trop de prix lus',
  duration: 'trop long'
} as const

const cutText = (cut: Cut): string | null => {
  switch (cut.reason) {
    case 'stopped':
      return null
    case 'busy':
      return `Personnage occupé : ${cut.what}.`
    case 'no-arrival':
      return `Le trajet vers ${cut.to.x},${cut.to.y} n'aboutit pas.`
    case 'window':
      return `Impossible d'ouvrir ${WINDOW_NAMES[cut.window]}.`
    case 'halted':
      return haltText(cut.halt)
    case 'unanswered':
      return {
        unanswered: `Achat sans réponse, à confirmer : ${lotText(cut.purchase)}.`,
        bought: 'Voyage écourté : le serveur a tardé à confirmer un achat.',
        released: `Achat jamais passé : ${lotText(cut.purchase)}.`
      }[cut.since]
    case 'limit':
      return `Limite de dépense atteinte (${LIMIT_NAMES[cut.limit]}) : reste ${kamasText(Math.max(0, cut.available))}, il en faut ${kamasText(cut.price)}.`
    case 'bound':
      return `Voyage écourté : ${BOUND_NAMES[cut.bound]}.`
    case 'craft-unconfirmed':
      return `Fabrication non confirmée : ${cut.count} × ${nameOf(cut.fuelId)}.`
    case 'save-failed':
      return "Achats suspendus : la sauvegarde des dépenses n'a pas marché."
    case 'failed':
      return `Erreur : ${cut.error.slice(0, 120)}.`
  }
}

const refusalText = (why: RouteRefusal, fuelId: number): string | null => {
  switch (why.reason) {
    case 'above-average':
    case 'above-sisters':
      return `prix anormal pour ${nameOf(why.itemId)}, ${kamasText(why.unitPrice)} pièce (limite ${kamasText(why.limit)})`
    case 'no-offer':
      return `${nameOf(why.itemId)} pas en vente`
    case 'lots-too-big':
      return `${nameOf(why.itemId)} en lots trop gros`
    case 'invalid-price':
    case 'no-reference':
      return `prix moyen inconnu pour ${nameOf(why.itemId)}`
    case 'job-level':
      return `niveau ${why.needs} d'Éleveur requis pour ${nameOf(fuelId)}`
    case 'above-max-purchase':
    case 'craft-off':
      return null
  }
}

/** The most useful first: a price just over its limit, then what is missing, then the job. */
const weight = (why: RouteRefusal): number => {
  switch (why.reason) {
    case 'above-average':
    case 'above-sisters':
      return why.unitPrice / why.limit
    case 'job-level':
      return Number.MAX_VALUE
    default:
      return Number.MAX_SAFE_INTEGER
  }
}
const refusalsText = (missing: ReadonlyArray<BarRestock>): string[] => {
  const perBar = missing.map(({ refused }) =>
    [...refused]
      .sort((a, b) => weight(a.why) - weight(b.why))
      .flatMap(({ why, fuelId }) => refusalText(why, fuelId) ?? [])
  )
  const longest = Math.max(0, ...perBar.map((texts) => texts.length))
  const byTurns = Array.from({ length: longest }, (_, i) => perBar.flatMap((t) => t[i] ?? []))
  return [...new Set(byTurns.flat())]
}

/** One notice for the player, at most NOTICE_MAX characters; null = nothing worth saying. */
export function supplyText(outcome: SupplyOutcome): string | null {
  const { bought, crafted, spent, cut, missing } = outcome
  const fuels = bought.filter(({ itemId }) => FUEL_BY_ID.has(itemId))
  const gains = [
    ...(fuels.length > 0 ? [`acheté ${itemsText(fuels)}`] : []),
    ...(crafted.length > 0 ? [`fabriqué ${itemsText(crafted)}`] : []),
    ...(crafted.length === 0 && bought.length > fuels.length
      ? ['ingrédients achetés, pas encore fabriqués']
      : [])
  ].join(', ')
  const total = spent > 0 ? `${kamasText(spent)} dépensés` : ''
  const summary = [gains, total].filter(Boolean).join(' ; ')
  const cutLine = cut && cutText(cut)
  const alarming = cut?.reason === 'halted'
  const lines = [
    alarming ? cutLine : null,
    outcome.kind === 'stranded'
      ? `Personnage resté en route. ${cutText(outcome.stuck) ?? ''}`.trim()
      : null,
    summary ? `Ravitaillement : ${summary}.` : null,
    alarming ? null : cutLine
  ].filter((line) => line !== null)
  const refusals = refusalsText(missing)
  if (lines.length === 0 && refusals.length === 0) return null

  let text = lines.join(' ')
  let said = 0
  for (const refusal of refusals) {
    const lead = said > 0 ? ' ; ' : `${text && ' '}Carburant manquant : `
    const next = `${text}${lead}${refusal}`
    if (next.length > NOTICE_MAX - 2) break
    text = next
    said++
  }
  if (said > 0) text += said < refusals.length ? ' …' : '.'
  return text.length > NOTICE_MAX ? `${text.slice(0, NOTICE_MAX - 1)}…` : text
}
