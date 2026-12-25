import {
  authorise,
  DEFAULT_SPENDING_LIMITS,
  everyBarAt,
  FUELS,
  type Purchase,
  resume,
  type SpendingLimits
} from '@dd/core'
import { describe, expect, it } from 'vitest'
import {
  ANSWER_LOST_MS,
  EMPTY_SUPPLY,
  FUEL_SHOP,
  MAX_PURCHASES,
  NOTICE_MAX,
  type Place,
  RESOURCE_SHOP,
  recover,
  type SupplyDeps,
  type SupplyOrder,
  type SupplyOutcome,
  type SupplyState,
  supply,
  supplyText,
  TRIP_MS,
  WORKSHOP,
  type World
} from '../packages/live/src/supply.js'

// Prices read in the game on 2026-12-22 (see market.test.ts). Bar 3 = Maturité at step 2 (Philtre).
const [MINUSCULE, PETIT, MOYEN, GRAND, GIGA] = [33361, 33372, 33382, 33393, 33403]
/** Ingredients of the Grand Philtre: 3490 a piece, against 5499 bought. */
const [HERB, STONE, POWDER] = [593, 8083, 16220]
const averages = new Map([
  [MINUSCULE, 2170],
  [PETIT, 3207],
  [MOYEN, 4086],
  [GRAND, 5434],
  [GIGA, 8005],
  [HERB, 31],
  [STONE, 2947],
  [POWDER, 512]
])
/** Lot → its price, for ever or for each successive buyer (then nobody sells). */
type Shelf = Partial<Record<number, number | number[]>>
const FUEL_SHELVES: Record<number, Shelf> = {
  [MINUSCULE]: { 1: 5400, 10: 54800 },
  [PETIT]: { 1: 3599, 10: 36997 },
  [MOYEN]: { 1: 8999, 10: 79998 },
  [GRAND]: { 1: 5499, 10: 54993 },
  [GIGA]: { 1: 7992, 10: 79993 }
}
const INGREDIENT_SHELVES: Record<number, Shelf> = {
  [HERB]: { 1: 31, 10: 310 },
  [STONE]: { 1: 2947, 10: 29470 },
  [POWDER]: { 1: 512, 10: 5120 }
}
const shelves = (over: Record<number, Shelf> = {}) => ({
  ...FUEL_SHELVES,
  ...INGREDIENT_SHELVES,
  ...over
})
const abnormal = (shelf: Shelf): Shelf =>
  Object.fromEntries(Object.entries(shelf).map(([lot, price]) => [lot, Number(price) * 10]))

const HOME: Place = { x: 5, y: 7 }
/** Every price first, then back for the ingredients. */
const ROUTE_CRAFT = [RESOURCE_SHOP, FUEL_SHOP, RESOURCE_SHOP, WORKSHOP, HOME]
const START_KAMAS = 10_000_000
const HOUR = 3600 * 1000
const same = (a: Place, b: Place) => a.x === b.x && a.y === b.y

interface Game {
  shelves?: Record<number, Shelf>
  averages?: ReadonlyMap<number, number>
  kamas?: number
  bag?: ReadonlyArray<readonly [number, number]>
  limits?: Partial<SpendingLimits>
  needs?: Readonly<Record<number, number>>
  craft?: boolean
  saved?: SupplyState
  world?: (game: ReturnType<typeof fakeGame>) => Partial<World>
  save?: (state: SupplyState, game: ReturnType<typeof fakeGame>) => void
  /** How the server answers the nth purchase (from 1): ms before, or what it does instead. */
  answer?: (n: number) => { after: number; kamas?: number; items?: number } | 'nothing'
  log?: (line: string) => void
}

function fakeGame(setup: Game) {
  let clock = 1_800_000_000_000
  const timers: Array<{ at: number; run: () => void }> = []
  const bag = new Map(setup.bag)
  const stock = structuredClone(setup.shelves ?? shelves())
  const game = {
    place: HOME as Place | undefined,
    window: 'paddocks' as string | null,
    kamas: setup.kamas ?? START_KAMAS,
    bag,
    saved: setup.saved ?? EMPTY_SUPPLY,
    stop: false,
    visited: [] as Place[],
    paid: [] as Purchase[],
    asked: [] as Purchase[],
    /** Purchases that reached the server without being on record as pending. */
    unrecorded: 0,
    travels: 0,
    reads: 0,
    now: () => clock,
    later: (ms: number, run: () => void) => timers.push({ at: clock + ms, run }),
    pass: (ms: number) => {
      const until = clock + ms
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        timers.splice(timers.indexOf(due), 1)
        clock = Math.max(clock, due.at)
        due.run()
      }
      clock = until
    }
  }
  const gain = (id: number, n: number) => bag.set(id, (bag.get(id) ?? 0) + n)
  const priceOf = (id: number, lot: number) => {
    const price = stock[id]?.[lot]
    return (Array.isArray(price) ? price[0] : price) ?? 0
  }
  const at = (place: Place, what: string) => {
    if (!game.place || !same(game.place, place)) throw new Error(`${what}: wrong map`)
  }
  const world: World = {
    place: async () => game.place,
    busy: async () => undefined,
    travel: async (to) => {
      if (game.window) throw new Error('a window is open')
      game.travels++
      game.later(8000, () => {
        game.place = undefined
      })
      game.later(20_000, () => {
        game.place = to
        game.visited.push(to)
      })
    },
    openShop: async (shop) => {
      at(shop === 'fuel' ? FUEL_SHOP : RESOURCE_SHOP, 'shop')
      game.window = shop
    },
    openWorkshop: async () => {
      at(WORKSHOP, 'workshop')
      game.window = 'workshop'
    },
    closeWindow: async () => {
      game.window = null
    },
    openPaddocks: async () => {
      at(HOME, 'paddocks')
      game.window = 'paddocks'
    },
    paddocksOpen: async () => game.window === 'paddocks',
    averages: async () => setup.averages ?? averages,
    carried: async () => new Map(bag),
    kamas: async () => game.kamas,
    jobLevel: async () => 200,
    offers: async (itemId) => {
      const isFuel = FUELS.some((f) => f.id === itemId)
      if (game.window !== (isFuel ? 'fuel' : 'resource')) throw new Error('not sold here')
      game.reads++
      return [1, 10, 100, 1000].map((lot) => ({ lot, price: priceOf(itemId, lot) }))
    },
    buy: async (purchase) => {
      const { itemId, lot, price } = purchase
      const { state } = game.saved.ledger
      if (state.kind !== 'pending' || state.purchase.itemId !== itemId) game.unrecorded++
      game.asked.push(purchase)
      if (priceOf(itemId, lot) !== price) return
      const how = setup.answer?.(game.asked.length) ?? { after: 300 }
      if (how === 'nothing') return
      const queue = stock[itemId]?.[lot]
      if (Array.isArray(queue)) queue.shift()
      game.later(how.after, () => {
        game.paid.push(purchase)
        game.kamas -= how.kamas ?? price
      })
      game.later(how.after + 200, () => gain(itemId, how.items ?? lot))
    },
    craft: async (fuelId, count) => {
      if (game.window !== 'workshop') throw new Error('not at the workshop')
      const recipe = FUELS.find((f) => f.id === fuelId)!.recipe
      if (recipe.some(([id, each]) => (bag.get(id) ?? 0) < each * count)) return
      game.later(5000, () => {
        for (const [id, each] of recipe) gain(id, -each * count)
        gain(fuelId, count)
      })
    }
  }
  return Object.assign(game, { world })
}

function start(setup: Game = {}) {
  const game = fakeGame(setup)
  const deps: SupplyDeps = {
    world: { ...game.world, ...setup.world?.(game) },
    store: {
      load: async () => structuredClone(game.saved),
      save: async (state) => {
        setup.save?.(state, game)
        game.saved = structuredClone(state)
      }
    },
    limits: { ...DEFAULT_SPENDING_LIMITS, ...setup.limits },
    sleep: async (ms) => game.pass(ms),
    now: game.now,
    log: setup.log ?? (() => {}),
    stopped: () => game.stop
  }
  const wanted = Object.entries(setup.needs ?? { 3: 64000 })
  const order: SupplyOrder = {
    steps: everyBarAt(2),
    craft: setup.craft ?? false,
    needs: (carried) =>
      wanted.map(([bar, points]) => ({
        bar: Number(bar),
        points: FUELS.filter((f) => f.bar === Number(bar) && f.step === 2).reduce(
          (left, f) => left - f.add * (carried.get(f.id) ?? 0),
          points
        )
      }))
  }
  return { game, deps, order }
}
async function trip(setup: Game = {}) {
  const { game, deps, order } = start(setup)
  return { game, deps, order, out: await supply(deps, order) }
}
type Trip = Awaited<ReturnType<typeof trip>>

const expectHome = ({ game }: Pick<Trip, 'game'>) => {
  expect(game.place).toEqual(HOME)
  expect(game.window).toBe('paddocks')
  expect(game.saved.away).toBeNull()
  expect(game.unrecorded).toBe(0)
}
const total = (purchases: ReadonlyArray<Purchase>) => purchases.reduce((n, p) => n + p.price, 0)
const count = (items: SupplyOutcome['bought'], id: number) =>
  items.find((i) => i.itemId === id)?.count ?? 0

describe('a trip that goes well', () => {
  it('buys the cheapest fuel and comes back', async () => {
    const run = await trip()
    expect(run.out).toMatchObject({ kind: 'back', cut: null, missing: [], spent: 8 * 5499 })
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 8 }])
    expect(run.game.kamas).toBe(START_KAMAS - 8 * 5499)
    expect(run.game.visited).toEqual([FUEL_SHOP, HOME])
    expectHome(run)
    expect(supplyText(run.out)).toBe(
      'Ravitaillement : acheté 8 × Grand Philtre de Maturité ; 43 992 kamas dépensés.'
    )
  })

  it('crafts when it is much cheaper', async () => {
    const run = await trip({ craft: true, needs: { 3: 80000 } })
    expect(run.game.visited).toEqual(ROUTE_CRAFT)
    expect(run.out).toMatchObject({ kind: 'back', cut: null, missing: [], spent: 34900 })
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 10 }])
    expect(run.game.bag.get(GRAND)).toBe(10)
    expectHome(run)
    expect(supplyText(run.out)).toBe(
      'Ravitaillement : fabriqué 10 × Grand Philtre de Maturité ; 34 900 kamas dépensés.'
    )
  })

  const bar1 = FUELS.filter((f) => f.bar === 1 && f.step === 2)
  const withBar1 = new Map([...averages, ...bar1.map((f) => [f.id, f.add] as const)])
  const bar1Shelves = Object.fromEntries(bar1.map((f) => [f.id, { 1: f.add }]))

  it('buys for one bar and crafts for the other', async () => {
    const run = await trip({
      craft: true,
      needs: { 1: 20000, 3: 80000 },
      averages: withBar1,
      shelves: shelves(bar1Shelves)
    })
    expect(run.out).toMatchObject({ cut: null, missing: [], spent: 34900 + 20000 })
    expect(count(run.out.crafted, GRAND)).toBe(10)
    expect(bar1.reduce((n, f) => n + f.add * count(run.out.bought, f.id), 0)).toBe(20000)
    expect(run.game.visited).toEqual(ROUTE_CRAFT)
    expectHome(run)
  })

  it('crafts from the bag without buying an ingredient', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      bag: [
        [HERB, 10],
        [STONE, 10],
        [POWDER, 10]
      ]
    })
    expect(run.game.visited).toEqual([RESOURCE_SHOP, FUEL_SHOP, WORKSHOP, HOME])
    expect(run.out).toMatchObject({ spent: 0, crafted: [{ itemId: GRAND, count: 10 }] })
    expectHome(run)
  })

  it('keeps to a craft it has bought ingredients for', async () => {
    // With the stones bought at 1000 but worth 4100, the planner alone would now rather buy Grands.
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      averages: new Map(averages).set(STONE, 4100),
      shelves: shelves({ [STONE]: { 1: 1000, 10: 10000 }, [POWDER]: { 1: 600, 10: 6000 } })
    })
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 10 }])
    expect(count(run.out.bought, GRAND)).toBe(0)
    expectHome(run)
  })
})

describe('a big trip', () => {
  /** Singles only, the nth stone or later at ten times its price. */
  const climbing = (n: number) => ({
    [HERB]: { 1: 31 },
    [STONE]: { 1: Array.from({ length: 60 }, (_, i) => (i < n ? 2947 : 29470)) },
    [POWDER]: { 1: 512 }
  })

  it('grows the ingredients together: a price that climbs leaves none unused', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 160000 },
      shelves: shelves(climbing(12))
    })
    // 12 of the 20 sets were fair: they are crafted, the rest is bought ready made.
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 12 }])
    expect(run.game.bag.get(STONE)).toBe(0)
    expect(run.game.bag.get(HERB)! + run.game.bag.get(POWDER)!).toBeLessThanOrEqual(2)
    expect(run.out.missing).toEqual([])
    expectHome(run)
  })

  it('goes over to another craft when a price climbs on the way', async () => {
    const [LEAF, SCALE] = [8055, 14512]
    const run = await trip({
      craft: true,
      needs: { 3: 160000 },
      averages: new Map(averages).set(LEAF, 1447).set(SCALE, 2900),
      shelves: shelves({
        [STONE]: { 1: Array.from({ length: 60 }, (_, i) => (i < 1 ? 2947 : 4400)) },
        [LEAF]: { 1: 1447, 10: 14470 },
        [SCALE]: { 1: 2900, 10: 29000 }
      })
    })
    expect(count(run.out.crafted, GIGA)).toBeGreaterThan(0)
    expect(count(run.out.bought, STONE)).toBe(1)
    expect(run.out.missing).toEqual([])
    expectHome(run)
  })

  it('crafts what it bought when it reaches its number of purchases', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 150 * 8000 },
      shelves: shelves({
        [HERB]: { 1: 31 },
        [STONE]: { 1: 2947 },
        [POWDER]: { 1: 512 }
      })
    })
    expect(run.out.cut).toEqual({ reason: 'bound', bound: 'purchases' })
    expect(count(run.out.crafted, GRAND)).toBe(Math.floor(MAX_PURCHASES / 3))
    expectHome(run)
  })
})

describe('the workshop', () => {
  it('does not count the fuel in the bank, listed with the bag while the workshop is open', async () => {
    const dear = Object.fromEntries(
      FUELS.filter((f) => f.bar === 1 && f.step === 2).map((f) => [f.id, f])
    )
    const run = await trip({
      craft: true,
      needs: { 1: 20000, 3: 80000 },
      averages: new Map([...averages, ...Object.values(dear).map((f) => [f.id, f.add] as const)]),
      shelves: shelves(
        Object.fromEntries(Object.values(dear).map((f) => [f.id, { 1: f.add * 10 }]))
      ),
      world: (game) => ({
        carried: async () => {
          const bag = new Map(await game.world.carried())
          if (game.window === 'workshop') for (const { id } of Object.values(dear)) bag.set(id, 100)
          return bag
        }
      })
    })
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 10 }])
    expect(run.out.missing.map(({ bar }) => bar)).toEqual([1])
    expectHome(run)
  })

  /** Opening the workshop empties the bag as the client shows it, for `ms`. */
  const blindFor = (ms: number) => (game: ReturnType<typeof fakeGame>) => {
    let blindUntil = 0
    return {
      openWorkshop: async () => {
        await game.world.openWorkshop()
        blindUntil = game.now() + ms
      },
      carried: async () =>
        game.now() < blindUntil ? new Map<number, number>() : game.world.carried()
    }
  }

  it('waits for the bag to show the ingredients it bought, then crafts', async () => {
    const run = await trip({ craft: true, needs: { 3: 80000 }, world: blindFor(3000) })
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 10 }])
    expect(count(run.out.bought, GRAND)).toBe(0)
    expect(run.game.visited).toEqual(ROUTE_CRAFT)
    expectHome(run)
  })

  it('never buys ready made what it holds the ingredients for', async () => {
    const run = await trip({ craft: true, needs: { 3: 80000 }, world: blindFor(60_000) })
    expect(run.out.cut).toMatchObject({ reason: 'craft-unconfirmed', count: 10 })
    expect(count(run.out.bought, GRAND)).toBe(0)
    expectHome(run)
  })

  it('crafts what is already paid for with no budget left, and buys nothing', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      limits: { perDay: 0 },
      bag: [
        [HERB, 10],
        [STONE, 10],
        [POWDER, 10]
      ]
    })
    expect(run.out).toMatchObject({ spent: 0, crafted: [{ itemId: GRAND, count: 10 }] })
    expect(run.game.asked).toEqual([])
    expectHome(run)
  })

  it('stays when there is no paddock to come back to', async () => {
    const run = await trip({
      world: () => ({ openPaddocks: async () => Promise.reject(new Error('no paddock here')) })
    })
    expect(run.out).toMatchObject({ kind: 'stayed', cut: { reason: 'window', window: 'paddocks' } })
    expect(run.game.travels).toBe(0)
  })
})

describe('prices', () => {
  it('does without an ingredient the server says nothing about', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      world: (game) => ({
        offers: async (id) => {
          if (id === POWDER) throw new Error('no fresh lots')
          return game.world.offers(id)
        }
      })
    })
    expect(run.out).toMatchObject({ cut: null, missing: [], crafted: [] })
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 10 }])
    expectHome(run)
  })

  it('buys no ingredient when one became abnormal while it read the fuels', async () => {
    const dear = abnormal(INGREDIENT_SHELVES[POWDER]!)
    let resourceVisits = 0
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      world: (game) => ({
        openShop: async (shop) => {
          if (shop === 'resource') resourceVisits++
          await game.world.openShop(shop)
        },
        offers: async (id) =>
          id === POWDER && resourceVisits > 1
            ? [1, 10].map((lot) => ({ lot, price: Number(dear[lot]) }))
            : game.world.offers(id)
      })
    })
    expect(resourceVisits).toBe(2)
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 10 }])
    expect(run.out).toMatchObject({ cut: null, missing: [], crafted: [] })
    expectHome(run)
  })

  const dearStone = new Map(averages).set(STONE, 9000)

  it('finds an ingredient on sale far below an average that made the craft look dear', async () => {
    const run = await trip({ craft: true, needs: { 3: 80000 }, averages: dearStone })
    expect(run.out.crafted).toEqual([{ itemId: GRAND, count: 10 }])
    expect(run.out.spent).toBe(34900)
    expect(count(run.out.bought, GRAND)).toBe(0)
    expectHome(run)
  })

  it('goes to the ingredients only when a size can be crafted', async () => {
    const run = await trip({ craft: true, world: () => ({ jobLevel: async () => 1 }) })
    expect(run.game.visited).toEqual([FUEL_SHOP, HOME])
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 8 }])
  })

  it('buys the fuel when an ingredient turns out abnormal, having bought no ingredient', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      shelves: shelves({ [POWDER]: abnormal(INGREDIENT_SHELVES[POWDER]!) })
    })
    expect(run.game.visited).toEqual([RESOURCE_SHOP, FUEL_SHOP, HOME])
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 10 }])
    expect(run.out).toMatchObject({ cut: null, missing: [], crafted: [] })
    expectHome(run)
  })

  it('makes what it can, then buys the rest, when an ingredient runs out half way', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      shelves: shelves({ [POWDER]: { 1: [512, 512, 512, 5120, 5120] } })
    })
    expect(count(run.out.crafted, GRAND)).toBe(3)
    expect(run.game.bag.get(GRAND)).toBe(10)
    expect(run.game.visited).toEqual([...ROUTE_CRAFT.slice(0, -1), FUEL_SHOP, HOME])
    expectHome(run)
  })

  it('buys nothing when everything is abnormal, says why, and rests longer', async () => {
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      shelves: Object.fromEntries(
        Object.entries(shelves()).map(([id, shelf]) => [id, abnormal(shelf)])
      )
    })
    expect(run.game.asked).toEqual([])
    expect(run.out).toMatchObject({ kind: 'back', spent: 0, cut: null })
    expect(run.out.restMs).toBeGreaterThanOrEqual(2 * HOUR)
    expect((await trip()).out.restMs).toBeLessThan(HOUR)
    expectHome(run)
    const text = supplyText(run.out)!
    expect(text).toContain('Grand Philtre de Maturité, 54 993 kamas pièce (limite 8 151 kamas)')
    expect(text.length).toBeLessThanOrEqual(NOTICE_MAX)
  })

  it('never pays a price it has not just read', async () => {
    const run = await trip({
      shelves: shelves({ [GRAND]: { 1: [5499, 5600, 5700, 9999, 9999] } })
    })
    const grands = run.game.paid.filter((p) => p.itemId === GRAND)
    expect(grands.map((p) => p.price)).toEqual([5499, 5600, 5700])
    expect(run.game.asked).toEqual(run.game.paid)
    expect(run.out.missing).toEqual([])
    expectHome(run)
  })

  it('stays home when no bar has a route', async () => {
    const run = await trip({ averages: new Map() })
    expect(run.out).toMatchObject({ kind: 'stayed', cut: null })
    expect(run.game.travels).toBe(0)
    expect(supplyText(run.out)).toContain('prix moyen inconnu pour')
    expectHome(run)
  })
})

describe('the budget', () => {
  it('stops when it runs out, and rests until the ledger frees some', async () => {
    const run = await trip({ limits: { perDay: 20_000 } })
    expect(run.out).toMatchObject({ kind: 'back', cut: { reason: 'limit', limit: 'per-day' } })
    expect(run.out.spent).toBeGreaterThan(0)
    expect(total(run.game.paid)).toBeLessThanOrEqual(20_000)
    expect(run.out.restMs).toBeLessThanOrEqual(24 * HOUR)
    expect(run.out.restMs).toBeGreaterThan(23 * HOUR)
    expect(supplyText(run.out)).toContain('budget du jour')
    expectHome(run)

    run.game.pass(run.out.restMs)
    const next = await supply(run.deps, run.order)
    expect(next.spent).toBeGreaterThan(0)
  })

  it('does not start a craft it cannot pay in full', async () => {
    const run = await trip({ craft: true, needs: { 3: 80000 }, limits: { perDay: 30_000 } })
    expect(run.out.bought.map((b) => b.itemId)).not.toContain(STONE)
    expect(count(run.out.bought, GRAND)).toBeGreaterThan(0)
    expect(run.out.spent).toBeLessThanOrEqual(30_000)
    expectHome(run)
  })

  it('stays home when the reserve is reached', async () => {
    const run = await trip({ kamas: DEFAULT_SPENDING_LIMITS.reserve })
    expect(run.out).toMatchObject({ kind: 'stayed', cut: { reason: 'limit', limit: 'reserve' } })
    expect(run.game.travels).toBe(0)
    expect(supplyText(run.out)).toContain('réserve')
  })
})

describe('a purchase that goes wrong', () => {
  it('halts for good when the kamas do not match, until the user resumes', async () => {
    const run = await trip({ answer: () => ({ after: 300, kamas: 9999 }) })
    expect(run.out.cut).toMatchObject({ reason: 'halted' })
    expect(run.out.spent).toBe(9999)
    expect(run.game.asked).toHaveLength(1)
    expect(run.game.saved.ledger.state.kind).toBe('halted')
    expect(supplyText(run.out)).toMatch(/^Achats bloqués.*9 999 kamas partis/)
    expectHome(run)

    expect(await supply(run.deps, run.order)).toMatchObject({
      kind: 'stayed',
      cut: { reason: 'halted' }
    })
    expect(run.game.asked).toHaveLength(1)
    run.game.saved = { ...run.game.saved, ledger: resume(run.game.saved.ledger) }
    await supply(run.deps, run.order)
    expect(run.game.asked).toHaveLength(2)
  })

  it('halts when the lot is paid but never received', async () => {
    const run = await trip({ answer: () => ({ after: 300, items: 0 }) })
    expect(run.game.asked).toHaveLength(1)
    expect(run.game.saved.ledger).toMatchObject({
      state: { kind: 'halted' },
      spent: [{ kamas: 5499 }]
    })
    expect(supplyText(run.out)).toContain('mais pas reçu')
    expectHome(run)
  })

  it('waits for a slow answer, then goes on', async () => {
    const run = await trip({ answer: () => ({ after: 40_000 }) })
    expect(run.out).toMatchObject({ cut: null, spent: 8 * 5499 })
    expect(run.game.asked).toHaveLength(8)
    expectHome(run)
  })

  it('does not take another change of the kamas for the answer', async () => {
    const run = await trip({
      world: (game) => ({
        buy: async (p) => {
          await game.world.buy(p)
          game.later(100, () => (game.kamas -= 700))
          game.later(2000, () => (game.kamas += 700))
        }
      })
    })
    expect(run.out).toMatchObject({ cut: null, spent: 8 * 5499 })
    expectHome(run)
  })

  it('buys nothing more when the answer is later than the wait, and still counts it', async () => {
    const run = await trip({ answer: () => ({ after: 100_000 }) })
    expect(run.game.asked).toHaveLength(1)
    expect(run.out).toMatchObject({ spent: 5499, cut: { reason: 'unanswered', since: 'bought' } })
    expect(run.game.saved.ledger).toMatchObject({
      state: { kind: 'open' },
      spent: [{ kamas: 5499 }]
    })
    expectHome(run)
  })

  it('calls off a purchase never answered, only once no answer can come', async () => {
    const run = await trip({ answer: () => 'nothing' })
    const sentAt = run.game.saved.ledger
    expect(sentAt).toMatchObject({ state: { kind: 'open' }, spent: [] })
    expect(run.game.asked).toHaveLength(1)
    expect(run.out).toMatchObject({ spent: 0, cut: { reason: 'unanswered', since: 'released' } })
    expect(run.out.restMs).toBeGreaterThanOrEqual(HOUR)
    expect(supplyText(run.out)).toBe('Achat jamais passé : 1 × Grand Philtre de Maturité.')
    expectHome(run)
  })

  it('keeps it pending while the kamas cannot be read', async () => {
    let blind = false
    const run = await trip({
      world: (game) => ({
        buy: async (p) => {
          blind = true
          await game.world.buy(p)
        },
        kamas: async () => {
          if (blind) throw new Error('no answer')
          return game.kamas
        }
      })
    })
    expect(run.game.asked).toHaveLength(1)
    expect(run.game.saved.ledger.state.kind).toBe('pending')
    expect(run.out.cut).toMatchObject({ reason: 'unanswered', since: 'unanswered' })
    expectHome(run)
    blind = false
    expect(await supply(run.deps, run.order)).toMatchObject({ spent: 5499, cut: null })
    expect(run.game.asked).toHaveLength(1)
  })

  it('sends nothing that could not be saved', async () => {
    const run = await trip({
      save: (state) => {
        if (state.ledger.state.kind === 'pending') throw new Error('disk full')
      }
    })
    expect(run.game.asked).toEqual([])
    expect(run.out.cut).toEqual({ reason: 'save-failed' })
    expectHome(run)
  })

  it('stops after a purchase whose settling could not be saved', async () => {
    const run = await trip({
      save: (state) => {
        if (state.ledger.spent.length > 0 && state.away) throw new Error('disk full')
      }
    })
    expect(run.game.asked).toHaveLength(1)
    expect(run.out).toMatchObject({ spent: 5499, cut: { reason: 'save-failed' } })
    expectHome(run)
  })
})

describe('coming back after a crash', () => {
  const crashAt = async (when: 'before buying' | 'after buying', setup: Game = {}) => {
    let crash = () => {}
    const crashed = new Promise<void>((resolve) => {
      crash = resolve
    })
    let alive = true
    const run = start({
      ...setup,
      world: (game) => ({
        buy: async (p) => {
          if (!alive) return game.world.buy(p)
          alive = false
          if (when === 'after buying') await game.world.buy(p)
          crash()
          return new Promise(() => {})
        }
      })
    })
    void supply(run.deps, run.order)
    await crashed
    return run
  }

  it('calls off a purchase that was saved but never sent, and goes home', async () => {
    const run = await crashAt('before buying')
    expect(run.game.saved.ledger.state.kind).toBe('pending')
    expect(run.game.saved.away).toMatchObject({ home: HOME })
    const out = await recover(run.deps)
    expect(out).toMatchObject({ kind: 'back', spent: 0, bought: [] })
    expect(run.game.saved.ledger).toMatchObject({ state: { kind: 'open' }, spent: [] })
    expectHome(run)
  })

  it('counts a purchase the server made while nobody looked', async () => {
    const run = await crashAt('after buying')
    run.game.pass(30_000)
    const out = await recover(run.deps)
    expect(out).toMatchObject({ kind: 'back', cut: null, spent: 5499 })
    expect(out.bought).toEqual([{ itemId: GRAND, count: 1 }])
    expect(run.game.saved.ledger).toMatchObject({
      state: { kind: 'open' },
      spent: [{ kamas: 5499 }]
    })
    expectHome(run)
  })

  it('settles before travelling when the purchase is old', async () => {
    const run = await crashAt('before buying')
    run.game.pass(ANSWER_LOST_MS)
    let pendingWhenLeaving: boolean | undefined
    const { travel } = run.deps.world
    const world: World = {
      ...run.deps.world,
      travel: (to) => {
        pendingWhenLeaving = run.game.saved.ledger.state.kind === 'pending'
        return travel(to)
      }
    }
    await recover({ ...run.deps, world })
    expect(pendingWhenLeaving).toBe(false)
    expectHome(run)
  })

  it('is what a new trip does first, and touches nothing when all is well', async () => {
    const run = await crashAt('after buying')
    expect(await supply(run.deps, run.order)).toMatchObject({ kind: 'back', spent: 5499 })
    expectHome(run)
    const { travels, saved } = run.game
    expect(await recover(run.deps)).toMatchObject({ kind: 'stayed', cut: null, restMs: 0 })
    expect(run.game).toMatchObject({ travels, saved })
  })
})

describe('the way there and back', () => {
  it('finishes the purchase under way when stopped, then goes home', async () => {
    const run = await trip({
      world: (game) => ({
        buy: async (p) => {
          await game.world.buy(p)
          if (game.asked.length === 2) game.stop = true
        }
      })
    })
    expect(run.out).toMatchObject({ kind: 'back', cut: { reason: 'stopped' }, restMs: 0 })
    expect(run.out.bought).toEqual([{ itemId: GRAND, count: 2 }])
    expect(run.game.saved.ledger.state.kind).toBe('open')
    expectHome(run)
  })

  it('turns back when stopped on the way there', async () => {
    const run = await trip({
      world: (game) => ({
        travel: async (to) => {
          await game.world.travel(to)
          if (same(to, FUEL_SHOP)) game.later(10_000, () => (game.stop = true))
        }
      })
    })
    expect(run.game.asked).toEqual([])
    expect(run.out.cut).toEqual({ reason: 'stopped' })
    expectHome(run)
  })

  it('sends a lost journey once more, then gives up', async () => {
    let sent = 0
    const run = await trip({
      world: () => ({
        travel: async () => {
          sent++
        }
      })
    })
    expect(sent).toBe(2)
    expect(run.out).toMatchObject({ kind: 'back', cut: { reason: 'no-arrival', to: FUEL_SHOP } })
    expectHome(run)
  })

  it('arrives when only the first journey was lost', async () => {
    let sent = 0
    const run = await trip({
      world: (game) => ({
        travel: async (to) => {
          if (++sent > 1) await game.world.travel(to)
        }
      })
    })
    expect(run.out).toMatchObject({ kind: 'back', cut: null, missing: [] })
    expectHome(run)
  })

  it('says it is stranded when the way home fails, and the next call brings it back', async () => {
    let blocked = true
    const run = await trip({
      world: (game) => ({
        travel: async (to) => {
          if (!blocked || !same(to, HOME)) await game.world.travel(to)
        }
      })
    })
    expect(run.out).toMatchObject({ kind: 'stranded', stuck: { reason: 'no-arrival', to: HOME } })
    expect(run.game.saved.away).toMatchObject({ home: HOME })
    expect(supplyText(run.out)).toMatch(/^Personnage resté en route/)
    blocked = false
    expect(await recover(run.deps)).toMatchObject({ kind: 'back' })
    expectHome(run)
  })

  it('waits for a fight on the way to end', async () => {
    let fighting = false
    const run = await trip({
      world: (game) => ({
        busy: async () => (fighting ? 'combat en cours' : undefined),
        travel: async (to) => {
          if (game.travels > 0 || !same(to, FUEL_SHOP)) return game.world.travel(to)
          game.travels++
          game.later(5000, () => (fighting = true))
          game.later(65_000, () => (fighting = false))
        }
      })
    })
    expect(run.out).toMatchObject({ kind: 'back', cut: null, missing: [] })
    expectHome(run)
  })

  it('reports a fight that does not end, without travelling through it', async () => {
    let fighting = false
    const run = await trip({
      world: (game) => ({
        busy: async () => (fighting ? 'combat en cours' : undefined),
        travel: async () => {
          game.travels++
          game.place = { x: 0, y: 0 }
          game.later(5000, () => (fighting = true))
        }
      })
    })
    expect(run.game.travels).toBe(1)
    expect(run.out).toMatchObject({ kind: 'stranded', stuck: { reason: 'busy' } })
    expect(supplyText(run.out)).toContain('combat en cours')
  })

  it('does not leave while busy', async () => {
    const run = await trip({ world: () => ({ busy: async () => 'échange ouvert' }) })
    expect(run.out).toMatchObject({ kind: 'stayed', cut: { reason: 'busy' } })
    expect(run.game.travels).toBe(0)
  })

  it.each([
    ['resource', { openShop: async () => Promise.reject(new Error('no window')) }],
    ['workshop', { openWorkshop: async () => Promise.reject(new Error('no window')) }]
  ] as const)('goes home when the window does not open (%s)', async (window, broken) => {
    const run = await trip({ craft: true, needs: { 3: 80000 }, world: () => broken })
    expect(run.out.cut).toEqual({ reason: 'window', window })
    expectHome(run)
  })

  it('goes home when a craft is not confirmed, without trying it again', async () => {
    let crafts = 0
    const run = await trip({
      craft: true,
      needs: { 3: 80000 },
      world: () => ({
        craft: async () => {
          crafts++
        }
      })
    })
    expect(crafts).toBe(1)
    expect(run.out.cut).toEqual({ reason: 'craft-unconfirmed', fuelId: GRAND, count: 10 })
    expect(supplyText(run.out)).toContain('ingrédients achetés, pas encore fabriqués')
    expectHome(run)
  })

  it('goes home when the prices cannot be read', async () => {
    const run = await trip({
      world: () => ({ offers: async () => Promise.reject(new Error('bridge lost')) })
    })
    expect(run.out.cut).toEqual({ reason: 'failed', error: 'bridge lost' })
    expectHome(run)
  })

  it('does not leave when the way back cannot be saved', async () => {
    const run = await trip({
      save: () => {
        throw new Error('disk full')
      }
    })
    expect(run.out).toMatchObject({ kind: 'stayed', cut: { reason: 'save-failed' } })
    expect(run.game.travels).toBe(0)
  })
})

describe('bounds', () => {
  const endless = (run: ReturnType<typeof start>): SupplyOrder => ({
    ...run.order,
    needs: () => [{ bar: 3, points: 4000 }]
  })

  it('buys no more lots than allowed in one trip', async () => {
    const run = start()
    const out = await supply(run.deps, endless(run))
    expect(out.cut).toEqual({ reason: 'bound', bound: 'purchases' })
    expect(run.game.asked).toHaveLength(MAX_PURCHASES)
    expectHome(run)
  })

  it('turns back when the trip lasts too long', async () => {
    const run = start({ answer: () => ({ after: 50_000 }) })
    const begun = run.game.now()
    const out = await supply(run.deps, endless(run))
    expect(out.cut).toEqual({ reason: 'bound', bound: 'duration' })
    expect(run.game.now() - begun).toBeLessThan(TRIP_MS + 2 * 60_000)
    expectHome(run)
  })

  it('stops reading prices that never stay the same', async () => {
    let reads = 0
    const run = await trip({
      world: () => ({
        offers: async (id) => {
          reads++
          // Each size read just now is the dearest: the plan always prefers another one.
          const add = FUELS.find((f) => f.id === id)!.add
          return [{ lot: 1, price: Math.round((add * (4000 + reads)) / 10000) }]
        }
      }),
      averages: new Map(FUELS.map((f) => [f.id, (f.add * 4000) / 10000])),
      needs: { 3: 120_000 }
    })
    expect(run.out.cut).toEqual({ reason: 'bound', bound: 'reads' })
    expect(run.game.asked).toEqual([])
    expectHome(run)
  })
})

/** mulberry32: a failing case is reproduced by its seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe('whatever fails', () => {
  it('never buys before the last purchase is known, counts every kama, and ends at home', async () => {
    const seen = { bought: 0, crafted: 0, stranded: 0, late: 0, lost: 0 }
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = random(seed)
      const faults = rnd() ** 3 * 0.05
      let failing = true
      let owed = 0
      let boughtTooSoon = 0
      const unreliable =
        <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
          if (failing && rnd() < faults) throw new Error('bridge')
          return call(...args)
        }
      const run = start({
        craft: rnd() < 0.5,
        needs: { 3: 8000 * Math.ceil(rnd() * 15) },
        limits: { perDay: 60_000 },
        answer: () => {
          const luck = rnd()
          if (luck < 0.03) {
            seen.lost++
            return 'nothing'
          }
          const after = luck < 0.06 ? 61_000 + rnd() * 200_000 : rnd() * 3000
          if (after > 60_000) seen.late++
          owed++
          return { after }
        },
        save: () => {
          if (failing && rnd() < faults) throw new Error('disk full')
        },
        world: ({ world, paid }) => ({
          ...Object.fromEntries(
            Object.entries(world).map(([name, call]) => [name, unreliable(call as never)])
          ),
          buy: async (p) => {
            if (paid.length < owed) boughtTooSoon++
            await world.buy(p)
          }
        })
      })
      let out = await supply(run.deps, run.order)
      seen.bought += out.bought.length
      seen.crafted += out.crafted.length
      failing = false
      if (out.kind === 'stranded') seen.stranded++
      out = await recover(run.deps)
      const { ledger } = run.game.saved
      const why = `seed ${seed}`
      expect(boughtTooSoon, why).toBe(0)
      expect(ledger.state, why).toEqual({ kind: 'open' })
      expect(
        ledger.spent.reduce((n, s) => n + s.kamas, 0),
        why
      ).toBe(START_KAMAS - run.game.kamas)
      expect(START_KAMAS - run.game.kamas, why).toBeLessThanOrEqual(60_000)
      expectHome(run)
    }
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0)
  })
})

describe('supplyText', () => {
  const outcome: SupplyOutcome = {
    kind: 'back',
    bought: [],
    crafted: [],
    spent: 0,
    cut: null,
    missing: [],
    restMs: 0
  }

  it('has nothing to say about nothing', () => {
    expect(supplyText(outcome)).toBeNull()
    expect(supplyText({ ...outcome, cut: { reason: 'stopped' } })).toBeNull()
  })

  it('fits in a notice whatever there is to tell, the halt first', () => {
    const everyFuel = FUELS.map((f) => ({ itemId: f.id, count: 1000 }))
    const asked = authorise(
      EMPTY_SUPPLY.ledger,
      DEFAULT_SPENDING_LIMITS,
      { itemId: GRAND, lot: 10, price: 54993 },
      START_KAMAS,
      0
    )
    if (!asked.ok) throw new Error('refused')
    const text = supplyText({
      ...outcome,
      bought: everyFuel,
      crafted: everyFuel,
      spent: 123_456_789,
      cut: {
        reason: 'halted',
        halt: { reason: 'kamas-mismatch', purchase: asked.pending, kamasAfter: 1, at: 0 }
      }
    })!
    expect(text.length).toBe(NOTICE_MAX)
    expect(text).toMatch(/^Achats bloqués/)
  })
})

describe('the journal', () => {
  const journal = async (setup: Game) => {
    const lines: string[] = []
    const run = await trip({ ...setup, log: (line) => lines.push(line) })
    /** The lines holding these words are there, in this order. */
    const tells = (...words: string[]) => {
      let from = 0
      for (const word of words) {
        const at = lines.findIndex((line, i) => i >= from && line.includes(word))
        expect(at, `"${word}" after line ${from} of\n${lines.join('\n')}`).toBeGreaterThanOrEqual(0)
        from = at + 1
      }
    }
    return { run, lines, tells }
  }

  it('tells a whole trip: prices, choice, purchases, craft, way home', async () => {
    const { tells } = await journal({ craft: true, needs: { 3: 80000 } })
    tells(
      'trip (steps 2,2,2,2,2,2, craft on) begins',
      'from the average prices',
      'accounts saved: purchases open, away from',
      'travelling to -16,3',
      'arrived in -16,3',
      'open the resource shop: ok',
      '(593), average 31: 1 at 31, 10 at 310 (31 each)',
      'arrived in -19,1',
      'every price read: craft 10 × Grand Philtre de Maturité for 34900',
      'option: craft 10 × Grand Philtre',
      'option: buy 10 × Grand Philtre de Maturité for 54993',
      'back for the ingredients of Grand Philtre',
      'ingredients read again: craft 10 × Grand Philtre',
      'purchase #1 allowed',
      'send the purchase of',
      'bought (paid-and-received)',
      'to craft: 10 × Grand Philtre',
      'arrived in -20,1',
      '10 of 10 × Grand Philtre de Maturité made',
      'going home to 5,7',
      'open the paddocks: ok',
      'accounts saved: purchases open, at the paddocks',
      'ends after'
    )
  })

  it('says why a price is refused', async () => {
    const all = Object.entries(FUEL_SHELVES).map(([id, shelf]) => [id, abnormal(shelf)])
    const { tells } = await journal({ shelves: shelves(Object.fromEntries(all)) })
    tells(
      '[above-average]',
      'nothing acceptable',
      'ruled out: buy Petit',
      'over the limit of',
      'going home'
    )
  })

  it('says which step failed, after how long, and what stopped the trip', async () => {
    const { tells } = await journal({
      world: () => ({
        openShop: async () => {
          throw new Error('no window')
        }
      })
    })
    tells(
      'open the fuel shop …',
      'open the fuel shop: FAILED after 0 ms: no window',
      'trying again',
      'going home to 5,7, trip cut: {"reason":"window","window":"fuel"}'
    )
  })
})
