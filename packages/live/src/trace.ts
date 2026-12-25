// The journal of a supply trip: what was done, how long it took, what changed in the game, and why
// a choice was made. Only writes lines; it never asks the game anything the trip does not.

import {
  type Averages,
  type BarRestock,
  FUELS,
  INGREDIENT_NAMES,
  judgePrice,
  type Offer,
  type Purchase,
  type Route,
  type RouteRefusal
} from '@dd/core'
import type { World } from './supply.js'

const FUEL_NAMES: ReadonlyMap<number, string> = new Map(FUELS.map((f) => [f.id, f.name]))
export const nameOf = (itemId: number) =>
  FUEL_NAMES.get(itemId) ?? INGREDIENT_NAMES.get(itemId) ?? `objet ${itemId}`
const labelOf = (itemId: number) => `${nameOf(itemId)} (${itemId})`

/** Each line with the local time to the millisecond: `01:16:12.345 …`. */
export const stamped =
  (write: (line: string) => void) =>
  (line: string): void => {
    const at = new Date()
    const ms = String(at.getMilliseconds()).padStart(3, '0')
    write(`${at.toTimeString().slice(0, 8)}.${ms} ${line}`)
  }

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
type Log = (line: string) => void

/** What the bag gained and lost between two looks. */
const bagChanges = (
  before: ReadonlyMap<number, number>,
  after: ReadonlyMap<number, number>
): string[] =>
  [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
    const change = (after.get(id) ?? 0) - (before.get(id) ?? 0)
    return change === 0 ? [] : [`${change > 0 ? '+' : ''}${change} × ${labelOf(id)}`]
  })
const MAX_CHANGES = 20

/** The same game, every step of it written down. Looks are written when what they see changes. */
export const traceWorld = (world: World, log: Log, now: () => number): World => {
  const step = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    const from = now()
    log(`step: ${what} …`)
    try {
      const out = await run()
      log(`step: ${what}: ok in ${now() - from} ms`)
      return out
    } catch (err) {
      log(`step: ${what}: FAILED after ${now() - from} ms: ${messageOf(err)}`)
      throw err
    }
  }
  const last = new Map<string, string>()
  const say = (what: string, text: string) => {
    if (last.get(what) === text) return
    last.set(what, text)
    log(`seen: ${what}: ${text}`)
  }
  const look = async <T>(what: string, run: () => Promise<T>, text: (seen: T) => string) => {
    try {
      const seen = await run()
      say(what, text(seen))
      return seen
    } catch (err) {
      say(what, `unreadable: ${messageOf(err)}`)
      throw err
    }
  }

  let bag: ReadonlyMap<number, number> | undefined
  return {
    place: () =>
      look(
        'map',
        () => world.place(),
        (p) => (p ? `${p.x},${p.y}` : 'loading')
      ),
    busy: () =>
      look(
        'character',
        () => world.busy(),
        (why) => why ?? 'free'
      ),
    kamas: () => look('kamas', () => world.kamas(), String),
    jobLevel: () =>
      look(
        'Éleveur level',
        () => world.jobLevel(),
        (level) => String(level ?? 'unknown')
      ),
    averages: () =>
      look(
        'average prices',
        () => world.averages(),
        (all) => `${all.size} items`
      ),
    carried: async () => {
      let seen: ReadonlyMap<number, number>
      try {
        seen = await world.carried()
      } catch (err) {
        say('bag', `unreadable: ${messageOf(err)}`)
        throw err
      }
      const changes = bag && bagChanges(bag, seen)
      if (!changes) log(`seen: bag: ${seen.size} kinds of items`)
      else if (changes.length > 0) {
        const more = changes.length - MAX_CHANGES
        const shown = changes.slice(0, MAX_CHANGES).join(', ')
        log(
          `seen: bag: ${shown}${more > 0 ? ` and ${more} more changes` : ''}, ${seen.size} kinds of items`
        )
      }
      last.delete('bag')
      bag = new Map(seen)
      return seen
    },
    travel: (to) => step(`ask to travel to ${to.x},${to.y}`, () => world.travel(to)),
    openShop: (shop) => step(`open the ${shop} shop`, () => world.openShop(shop)),
    openWorkshop: () => step('open the workshop', () => world.openWorkshop()),
    openPaddocks: () => step('open the paddocks', () => world.openPaddocks()),
    paddocksOpen: () => world.paddocksOpen(),
    closeWindow: () => step('close the windows', () => world.closeWindow()),
    offers: (itemId) => step(`read the price of ${labelOf(itemId)}`, () => world.offers(itemId)),
    buy: (purchase) =>
      step(
        `send the purchase of ${purchase.lot} × ${labelOf(purchase.itemId)} at ${purchase.price}`,
        () => world.buy(purchase)
      ),
    craft: (fuelId, count) =>
      step(`send the craft of ${count} × ${labelOf(fuelId)}`, () => world.craft(fuelId, count))
  }
}

/** Prices just read, next to the average they are judged by. */
export const offersText = (itemId: number, offers: ReadonlyArray<Offer>, averages: Averages) => {
  const lots = offers.flatMap(({ lot, price }) => {
    if (!(price > 0)) return []
    const each = lot > 1 ? ` (${Math.round(price / lot)} each)` : ''
    const verdict = judgePrice(itemId, price / lot, averages)
    return [`${lot} at ${price}${each}${verdict.ok ? '' : ` [${verdict.refusal.reason}]`}`]
  })
  return `${labelOf(itemId)}, average ${averages.get(itemId) ?? 'unknown'}: ${lots.join(', ') || 'none on sale'}`
}

export const refusalWhy = (why: RouteRefusal): string => {
  switch (why.reason) {
    case 'above-average':
    case 'above-sisters':
      return `${labelOf(why.itemId)} at ${Math.round(why.unitPrice)} each, over the limit of ${Math.round(why.limit)} (${why.reason})`
    case 'above-max-purchase':
      return `${labelOf(why.itemId)} at ${Math.round(why.price)}, over what may be spent now`
    case 'lots-too-big':
      return `${why.count} × ${labelOf(why.itemId)} wanted, only far bigger lots on sale`
    case 'no-offer':
      return `${labelOf(why.itemId)} not on sale`
    case 'no-reference':
      return `${labelOf(why.itemId)} has no known ${why.missing === 'average' ? 'average price' : 'price for its other sizes'}`
    case 'invalid-price':
      return `${labelOf(why.itemId)} has a price that makes no sense`
    case 'job-level':
      return `needs Éleveur ${why.needs}, has ${why.has ?? 'unknown'}`
    case 'craft-off':
      return 'crafting is off'
  }
}

const sum = (ns: ReadonlyArray<number>) => ns.reduce((a, b) => a + b, 0)

/** `40 times 1 at 47 + 1 at 49` */
const lotsText = (purchases: ReadonlyArray<Purchase>): string => {
  const times = new Map<string, number>()
  for (const { lot, price } of purchases) {
    const what = `${lot} at ${price}`
    times.set(what, (times.get(what) ?? 0) + 1)
  }
  return [...times].map(([what, n]) => (n > 1 ? `${n} times ${what}` : what)).join(' + ')
}

export const routeText = ({ kind, fuel, count, cost, lines }: Route): string => {
  const parts = lines.map((line) => {
    const lots = line.estimated
      ? `about ${Math.round(line.cost)}, not read yet`
      : lotsText(line.purchases) +
        (line.cost > sum(line.purchases.map((p) => p.price))
          ? `, about ${Math.round(line.cost)} in all: few at that price`
          : '')
    return `${line.count} × ${nameOf(line.itemId)} [${lots}]`
  })
  const toPay = parts.length > 0 ? `to buy: ${parts.join(', ')}` : 'nothing to buy, all carried'
  return `${kind} ${count} × ${fuel.name} for ${Math.round(cost)} (${toPay})`
}

/** Every option of a bar, cheapest first, then those ruled out and why. */
export const optionsText = (
  routes: ReadonlyArray<Route>,
  refused: BarRestock['refused']
): string[] => [
  ...[...routes].sort((a, b) => a.cost - b.cost).map((r) => `option: ${routeText(r)}`),
  ...refused.map(
    ({ kind, fuelId, why }) => `ruled out: ${kind} ${nameOf(fuelId)}: ${refusalWhy(why)}`
  )
]
