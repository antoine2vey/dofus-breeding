// Restocking paddock fuel: how much is missing, and the cheapest way to get it that is not a
// swindle — pure planning, no IO.
//
// The auction house shows one offer per lot size, the cheapest, and only while standing there.
// Elsewhere the game gives an average price per item, enough to estimate a route but not to buy.
// Buying a lot reveals the next, usually dearer, offer: a plan is only sure of its first purchase
// (`next`), so read the prices and plan again after each one.

import { FUELS, type Fuel } from './fuel-catalogue.js'
import { type FuelSteps, stepOf } from './refuel.js'
import { isLot, isPrice, type Purchase } from './spending.js'

const TICKS_PER_HOUR = 360
const FUEL_BY_ID: ReadonlyMap<number, Fuel> = new Map(FUELS.map((f) => [f.id, f]))

/** Is this the fuel its bar runs on? */
export const isUsedAt = (steps: FuelSteps) => (fuel: Fuel) =>
  fuel.step === stepOf(steps, fuel.bar).step

export interface BarNeed {
  /** Bridge bar kind. */
  readonly bar: number
  readonly points: number
}

/**
 * Points to restock per bar so that every enclos can have one full refill of it, less what `stock`
 * already holds. An enclos goes through every bar in a breeding cycle, so they all count, on or off.
 * A bar above the refill level is counted as it will be when its refill comes.
 */
export function refillNeed(
  steps: FuelSteps,
  paddocks: ReadonlyArray<{
    readonly bars: ReadonlyArray<{ readonly kind: number; readonly value: number }>
  }>,
  stock: ReadonlyMap<number, number>
): BarNeed[] {
  const points = new Map<number, number>()
  const add = (bar: number, n: number) => points.set(bar, (points.get(bar) ?? 0) + n)
  for (const { kind, value } of paddocks.flatMap((p) => p.bars)) {
    const { at, to } = stepOf(steps, kind)
    add(kind, to - Math.min(at, value))
  }
  // Only the fuels of the bar's step: counted on, what is left of another one would hide a need until
  // fuel of this step is bought.
  for (const f of FUELS.filter(isUsedAt(steps))) add(f.bar, -f.add * (stock.get(f.id) ?? 0))
  return [...points]
    .map(([bar, n]) => ({ bar, points: Math.ceil(n) }))
    .filter((need) => need.points > 0)
    .sort((a, b) => a.bar - b.bar)
}

/** Item id → the game's average unit price; absent or 0 = unknown. */
export type Averages = ReadonlyMap<number, number>

export interface PriceGuard {
  /** Dearest unit price accepted, as a multiple of the item's average. */
  readonly maxOverAverage: number
  /** Dearest fuel point accepted, as a multiple of what its sister sizes cost on average. */
  readonly maxOverSisters: number
}
export const DEFAULT_PRICE_GUARD: PriceGuard = { maxOverAverage: 1.5, maxOverSisters: 3 }

export type PriceRefusal =
  | { readonly reason: 'invalid-price'; readonly itemId: number }
  | {
      readonly reason: 'no-reference'
      readonly itemId: number
      readonly missing: 'average' | 'sisters'
    }
  | {
      readonly reason: 'above-average' | 'above-sisters'
      readonly itemId: number
      readonly unitPrice: number
      readonly limit: number
    }
export type PriceVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: PriceRefusal }

const averageOf = (averages: Averages, itemId: number): number | undefined => {
  const average = averages.get(itemId)
  return average !== undefined && average > 0 && Number.isFinite(average) ? average : undefined
}

/**
 * The item itself is left out, or a pumped average would lift its own limit. Of an even number of
 * sisters the lower middle one counts.
 */
function sistersPerPoint(fuel: Fuel, averages: Averages): number | undefined {
  const perPoint = FUELS.filter(
    (f) => f.bar === fuel.bar && f.step === fuel.step && f.id !== fuel.id
  )
    .flatMap((f) => {
      const average = averageOf(averages, f.id)
      return average === undefined ? [] : [average / f.add]
    })
    .sort((a, b) => a - b)
  return perPoint[Math.floor((perPoint.length - 1) / 2)]
}

/**
 * Whether a unit price is fair. The last price paid is deliberately no reference: one bargain would
 * set it so low that every normal price after it is refused, and the bars would run dry. A pumped
 * average is caught by the sister sizes; a pumped ingredient, by the check on the fuel it makes.
 */
export function judgePrice(
  itemId: number,
  unitPrice: number,
  averages: Averages,
  guard: PriceGuard = DEFAULT_PRICE_GUARD,
  /** Kamas over the average that are always accepted. */
  slack = 0
): PriceVerdict {
  const refuse = (refusal: PriceRefusal): PriceVerdict => ({ ok: false, refusal })
  if (!(unitPrice > 0)) return refuse({ reason: 'invalid-price', itemId })
  const average = averageOf(averages, itemId)
  if (average === undefined) return refuse({ reason: 'no-reference', itemId, missing: 'average' })
  const limit = Math.max(average * guard.maxOverAverage, average + slack)
  if (!(unitPrice <= limit)) return refuse({ reason: 'above-average', itemId, unitPrice, limit })
  const fuel = FUEL_BY_ID.get(itemId)
  if (fuel) {
    const sisters = sistersPerPoint(fuel, averages)
    if (sisters === undefined) return refuse({ reason: 'no-reference', itemId, missing: 'sisters' })
    const limit = sisters * fuel.add * guard.maxOverSisters
    if (!(unitPrice <= limit)) return refuse({ reason: 'above-sisters', itemId, unitPrice, limit })
  }
  return { ok: true }
}

/** Cheapest offer of one lot size; `price` is the whole lot's, 0 = nobody sells that size. */
export interface Offer {
  readonly lot: number
  readonly price: number
}

export interface RestockRules extends PriceGuard {
  /** Never buy more than this many times what is needed. */
  readonly maxOverbuy: number
  /** Share of the buying price a craft must save to be worth it. */
  readonly minCraftSaving: number
  /**
   * An ingredient may cost this share of its fuel's average over its own: a herb at 47 instead of 31
   * must not rule out a craft that saves thousands. The craft as a whole is still judged.
   */
  readonly ingredientSlack: number
  /** Dearest lot to consider, see `spendable`. */
  readonly maxPurchase: number
  /**
   * Kamas a purchase must save over a bigger lot: each takes 2 s, and 72 single ores to save 11 kamas
   * apiece kept the character away for minutes. Never part of a cost.
   */
  readonly perPurchase: number
}
export const DEFAULT_RESTOCK_RULES: RestockRules = {
  ...DEFAULT_PRICE_GUARD,
  maxOverbuy: 2,
  minCraftSaving: 0.15,
  ingredientSlack: 0.05,
  maxPurchase: Infinity,
  perPurchase: 100
}

export interface RestockInput {
  readonly steps: FuelSteps
  readonly needs: ReadonlyArray<BarNeed>
  readonly averages: Averages
  /** Offers read at the auction house. An item absent here is unread, an empty list is unsold. */
  readonly offers: ReadonlyMap<number, ReadonlyArray<Offer>>
  /** Item id → ingredients in the inventory. */
  readonly carried: ReadonlyMap<number, number>
  /** Craft this one, begun: its carried ingredients are paid for, only what is missing counts. */
  readonly begun?: Fuel
  /** false = never craft; an unknown Éleveur level crafts nothing either. */
  readonly craft: false | { readonly jobLevel: number | undefined }
  readonly rules?: Partial<RestockRules>
}

/**
 * An item to buy. Only a line priced from read offers names purchases, at the prices listed now:
 * `cost` is what they should come to, more when a lot is alone at its price.
 */
export type BuyLine = { readonly itemId: number; readonly count: number; readonly cost: number } & (
  | { readonly estimated: true }
  | { readonly estimated: false; readonly purchases: ReadonlyArray<Purchase> }
)

export interface Route {
  readonly kind: 'buy' | 'craft'
  readonly fuel: Fuel
  /** Fuel items gained. */
  readonly count: number
  readonly cost: number
  readonly estimated: boolean
  /** Still to buy: the fuel itself, or the ingredients of a craft (none left = craft now). */
  readonly lines: ReadonlyArray<BuyLine>
}

export type RouteRefusal =
  | PriceRefusal
  | { readonly reason: 'no-offer'; readonly itemId: number }
  | { readonly reason: 'above-max-purchase'; readonly itemId: number; readonly price: number }
  /** Fair offers exist, but only in lots far bigger than the need. */
  | { readonly reason: 'lots-too-big'; readonly itemId: number; readonly count: number }
  | { readonly reason: 'craft-off' }
  | {
      readonly reason: 'job-level'
      readonly needs: number
      readonly has: number | undefined
    }

export interface BarRestock extends BarNeed {
  /** null = nothing acceptable: `refused` says why, for every size. */
  readonly route: Route | null
  readonly refused: ReadonlyArray<{
    readonly kind: Route['kind']
    readonly fuelId: number
    readonly why: RouteRefusal
  }>
}

export interface RestockPlan {
  readonly bars: ReadonlyArray<BarRestock>
  /** The one purchase to do now. null = nothing to buy, or offers to read first. */
  readonly next: Purchase | null
  /** Items the chosen routes only estimate: read their offers, then plan again. */
  readonly toRead: ReadonlyArray<number>
}

/** A lot, and what the next ones of its size will likely cost. */
interface Shelf {
  readonly first: Purchase
  readonly next: number
}

/**
 * The game shows the cheapest lot of each size only. Far under what the bigger lots and the average
 * say, it is likely alone at that price: 1 egg at 1399, the 47 after the third at 4400 to 4700
 * (2026-12-25), when a craft was chosen for 50 at 1399.
 */
const shelfOf = (
  first: Purchase,
  read: ReadonlyArray<Offer>,
  average: number | undefined,
  rules: RestockRules
): Shelf => {
  const usual = Math.min(
    average ?? Infinity,
    ...read.flatMap(({ lot, price }) =>
      lot > first.lot && isLot(lot) && isPrice(price) ? price / lot : []
    )
  )
  const alone = Number.isFinite(usual) && first.price * rules.maxOverAverage < usual * first.lot
  return { first, next: alone ? usual * first.lot : first.price }
}

/** Cheapest lots giving `count` to `max` items, biggest lots first, and what they should cost. */
function composeLots(
  count: number,
  max: number,
  shelves: ReadonlyArray<Shelf>,
  perPurchase: number
): { readonly purchases: Purchase[]; readonly cost: number } | undefined {
  interface Pile {
    /** With `perPurchase`, to compare. */
    readonly weight: number
    readonly cost: number
    readonly last?: Purchase
    readonly under?: Pile
  }
  const none: Pile = { weight: Infinity, cost: Infinity }
  const add = (under: Pile, last: Purchase, price: number): Pile => ({
    weight: under.weight + price + perPurchase,
    cost: under.cost + price,
    last,
    under
  })
  const best: Pile[] = [{ weight: 0, cost: 0 }]
  for (let n = 1; n <= max; n++) {
    let cheapest = none
    for (const { first, next } of shelves) {
      const pile = add(best[n - first.lot] ?? none, first, next)
      if (pile.weight < cheapest.weight) cheapest = pile
    }
    best.push(cheapest)
  }
  // The lots alone at their price, once each.
  for (const { first, next } of shelves)
    if (next > first.price)
      for (let n = max; n >= first.lot; n--) {
        const pile = add(best[n - first.lot]!, first, first.price)
        if (pile.weight < best[n]!.weight) best[n] = pile
      }
  let end = none
  for (let n = count; n <= max; n++) if (best[n]!.weight < end.weight) end = best[n]!
  if (end === none) return undefined
  const purchases: Purchase[] = []
  for (let pile: Pile | undefined = end; pile?.last; pile = pile.under) purchases.push(pile.last)
  return { purchases: purchases.sort((a, b) => b.lot - a.lot), cost: end.cost }
}

const sum = (ns: ReadonlyArray<number>) => ns.reduce((a, b) => a + b, 0)

function priceLine(
  itemId: number,
  count: number,
  max: number,
  { averages, offers }: Pick<RestockInput, 'averages' | 'offers'>,
  rules: RestockRules,
  slack = 0
): BuyLine | RouteRefusal {
  const read = offers.get(itemId)
  if (!read) {
    const average = averageOf(averages, itemId)
    if (average === undefined) return { reason: 'no-reference', itemId, missing: 'average' }
    const verdict = judgePrice(itemId, average, averages, rules)
    return verdict.ok ? { estimated: true, itemId, count, cost: count * average } : verdict.refusal
  }
  const fair: Purchase[] = []
  let refusal: RouteRefusal = { reason: 'no-offer', itemId }
  for (const { lot, price } of read) {
    if (!isLot(lot) || !isPrice(price)) continue
    const verdict = judgePrice(itemId, price / lot, averages, rules, slack)
    if (!verdict.ok) refusal = verdict.refusal
    else if (!(price <= rules.maxPurchase))
      refusal = { reason: 'above-max-purchase', itemId, price }
    else fair.push({ itemId, lot, price })
  }
  if (fair.length === 0) return refusal
  const average = averageOf(averages, itemId)
  const shelves = fair.map((first) => shelfOf(first, read, average, rules))
  const lots = composeLots(count, Math.max(count, max), shelves, rules.perPurchase)
  if (!lots) return { reason: 'lots-too-big', itemId, count }
  return {
    estimated: false,
    itemId,
    count: sum(lots.purchases.map((p) => p.lot)),
    ...lots
  }
}

function buyRoute(
  fuel: Fuel,
  points: number,
  input: Omit<RestockInput, 'needs'>,
  rules: RestockRules
): Route | RouteRefusal {
  const max = Math.floor((points * rules.maxOverbuy) / fuel.add)
  const line = priceLine(fuel.id, Math.ceil(points / fuel.add), max, input, rules)
  if ('reason' in line) return line
  const { count, cost, estimated } = line
  return { kind: 'buy', fuel, count, cost, estimated, lines: [line] }
}

const INGREDIENT_LOT = 10

const worthOf = (itemId: number, average: number, offers: RestockInput['offers']): number =>
  Math.min(
    average,
    ...(offers.get(itemId) ?? []).flatMap(({ lot, price }) =>
      isLot(lot) && isPrice(price) ? price / lot : []
    )
  )

function craftRoute(
  fuel: Fuel,
  points: number,
  input: Omit<RestockInput, 'needs'>,
  rules: RestockRules
): Route | RouteRefusal {
  if (!input.craft) return { reason: 'craft-off' }
  const has = input.craft.jobLevel
  if (has === undefined || !(has >= fuel.level))
    return { reason: 'job-level', needs: fuel.level, has }
  const count = Math.ceil(points / fuel.add)
  // The sister sizes keep a pumped average from loosening the check on the ingredients.
  const worth = Math.min(
    averageOf(input.averages, fuel.id) ?? 0,
    (sistersPerPoint(fuel, input.averages) ?? 0) * fuel.add
  )
  const slack = worth * rules.ingredientSlack
  const lines: BuyLine[] = []
  let cost = 0
  for (const [itemId, each] of fuel.recipe) {
    const average = averageOf(input.averages, itemId)
    if (average === undefined) return { reason: 'no-reference', itemId, missing: 'average' }
    const own = Math.min(input.carried.get(itemId) ?? 0, count * each)
    const missing = count * each - own
    // Carried ingredients could be sold instead: using them up costs what they are worth.
    if (input.begun?.id !== fuel.id) cost += own * worthOf(itemId, average, input.offers)
    if (missing === 0) continue
    // A lot of 10 is often the only fair one. All of it counts in the cost, unlike a fuel's surplus.
    const max = Math.max(INGREDIENT_LOT, Math.floor(missing * rules.maxOverbuy))
    const line = priceLine(itemId, missing, max, input, rules, slack)
    if ('reason' in line) return line
    cost += line.cost
    lines.push(line)
  }
  // Nothing left to pay is no price to judge.
  const paid = cost === 0 && lines.length === 0
  const verdict = judgePrice(fuel.id, cost / count, input.averages, rules)
  if (!paid && !verdict.ok) return verdict.refusal
  return { kind: 'craft', fuel, count, cost, estimated: lines.some((l) => l.estimated), lines }
}

const cheapestOf = (routes: ReadonlyArray<Route>): Route | undefined =>
  routes.reduce<Route | undefined>((a, b) => (a && a.cost <= b.cost ? a : b), undefined)

/** Every way to cover one bar's need, and why each of the others is out. */
export function compareRoutes(
  { bar, points }: BarNeed,
  input: Omit<RestockInput, 'needs'>
): { readonly routes: Route[]; readonly refused: Array<BarRestock['refused'][number]> } {
  const rules = { ...DEFAULT_RESTOCK_RULES, ...input.rules }
  const routes: Route[] = []
  const refused: Array<BarRestock['refused'][number]> = []
  for (const fuel of FUELS.filter((f) => f.bar === bar && isUsedAt(input.steps)(f)))
    for (const kind of ['buy', 'craft'] as const) {
      const route = (kind === 'buy' ? buyRoute : craftRoute)(fuel, points, input, rules)
      if ('reason' in route) refused.push({ kind, fuelId: fuel.id, why: route })
      else routes.push(route)
    }
  return { routes, refused }
}

/** Every route covers its bar's whole need, so the lowest cost is the lowest cost per useful point. */
export function planRestock(input: RestockInput): RestockPlan {
  const rules = { ...DEFAULT_RESTOCK_RULES, ...input.rules }
  const carried = new Map(input.carried)
  const bars = input.needs
    .filter((need) => need.points > 0)
    .map(({ bar, points }): BarRestock => {
      const { routes, refused } = compareRoutes({ bar, points }, { ...input, carried })
      const buy = cheapestOf(routes.filter(({ kind }) => kind === 'buy'))
      const craft = cheapestOf(routes.filter(({ kind }) => kind === 'craft'))
      const worthCrafting =
        craft !== undefined && (!buy || craft.cost <= buy.cost * (1 - rules.minCraftSaving))
      const route = (worthCrafting ? craft : buy) ?? null
      // Two bars must not count on the same carried ingredient.
      if (route?.kind === 'craft')
        for (const [itemId, each] of route.fuel.recipe)
          carried.set(itemId, Math.max(0, (carried.get(itemId) ?? 0) - route.count * each))
      return { bar, points, route, refused }
    })
  // A craft with one unread ingredient buys nothing yet: that ingredient may turn out too dear.
  const routes = bars.flatMap(({ route }) => route ?? [])
  const purchases = routes
    .filter((route) => !route.estimated)
    .flatMap((route) => route.lines)
    .flatMap((line) => (line.estimated ? [] : line.purchases))
  const unread = routes.flatMap((route) => route.lines).filter((line) => line.estimated)
  return {
    bars,
    next: purchases[0] ?? null,
    toRead: [...new Set(unread.map((line) => line.itemId))]
  }
}

/** What a supply trip would do, as the companion tells the page. */
export interface TripPreview {
  readonly steps: FuelSteps
  /** Kamas the budget and the reserve still allow. */
  readonly budgetLeft: number
  readonly bars: ReadonlyArray<{
    readonly bar: number
    readonly points: number
    /** null = nothing acceptable. */
    readonly route: {
      readonly kind: Route['kind']
      readonly fuelId: number
      readonly count: number
      readonly cost: number
      /** Still to buy. */
      readonly lines: ReadonlyArray<{
        readonly itemId: number
        readonly count: number
        readonly cost: number
      }>
    } | null
  }>
}

/** Every item a fuel's cost depends on. */
export const PRICED_ITEMS: ReadonlySet<number> = new Set(
  FUELS.flatMap((f) => [f.id, ...f.recipe.map(([id]) => id)])
)

export interface FuelPrices {
  /** Ready made. Here and below, undefined = no average known. */
  readonly bought: number | undefined
  /** The sum of its ingredients. */
  readonly crafted: number | undefined
  readonly parts: ReadonlyArray<{
    readonly itemId: number
    readonly each: number
    /** Of one. */
    readonly price: number | undefined
  }>
}
/** Average prices of one fuel item, whether or not it can be crafted. */
export function priceFuel(fuel: Fuel, averages: Averages): FuelPrices {
  const parts = fuel.recipe.map(([itemId, each]) => ({
    itemId,
    each,
    price: averageOf(averages, itemId)
  }))
  const costs = parts.flatMap(({ each, price }) => (price === undefined ? [] : [each * price]))
  return {
    bought: averageOf(averages, fuel.id),
    crafted: costs.length === parts.length ? sum(costs) : undefined,
    parts
  }
}
export const canCraft = (fuel: Fuel, craft: RestockInput['craft']): boolean =>
  craft !== false && craft.jobLevel !== undefined && craft.jobLevel >= fuel.level

export interface FuelCost {
  readonly kind: Route['kind']
  readonly fuel: Fuel
  /** Average price of one: bought, or the sum of its ingredients. */
  readonly unit: number
  /** Whole items a day. */
  readonly count: number
  readonly cost: number
}
export interface DailyFuel {
  readonly bar: number
  readonly enclos: number
  /** Drained in 24 h by all these enclos. */
  readonly points: number
  /** The cheapest per point; null = no average known. */
  readonly best: FuelCost | null
}

/**
 * What a day at these steps costs, from the average prices alone: an order of size to choose by.
 * `planRestock` is what decides a purchase, from the real offers.
 */
export function estimateFuel({
  steps,
  active,
  averages,
  craft
}: Pick<RestockInput, 'steps' | 'averages' | 'craft'> & {
  /** Bar kind → number of enclos where it is active; half the day in one enclos = 0.5. */
  readonly active: Readonly<Record<number, number>>
}): DailyFuel[] {
  const unitsOf = (fuel: Fuel) => {
    const { bought, crafted } = priceFuel(fuel, averages)
    return [
      ...(bought === undefined ? [] : [{ kind: 'buy' as const, fuel, unit: bought }]),
      ...(crafted === undefined || !canCraft(fuel, craft)
        ? []
        : [{ kind: 'craft' as const, fuel, unit: crafted }])
    ]
  }
  return Object.entries(active)
    .filter(([, enclos]) => enclos > 0)
    .map(([key, enclos]) => {
      const bar = Number(key)
      const points = stepOf(steps, bar).rate * TICKS_PER_HOUR * 24 * enclos
      const cheapest = FUELS.filter((f) => f.bar === bar && isUsedAt(steps)(f))
        .flatMap(unitsOf)
        .sort((a, b) => a.unit / a.fuel.add - b.unit / b.fuel.add)[0]
      if (!cheapest) return { bar, enclos, points, best: null }
      const count = Math.ceil(points / cheapest.fuel.add)
      return { bar, enclos, points, best: { ...cheapest, count, cost: count * cheapest.unit } }
    })
    .sort((a, b) => a.bar - b.bar)
}
