import {
  authorise,
  DEFAULT_SPENDING_LIMITS,
  EMPTY_LEDGER,
  estimateFuel,
  everyBarAt,
  FUELS,
  type FuelStep,
  judgePrice,
  type Offer,
  planRestock,
  type RestockInput,
  refillNeed,
  settle,
  spendable
} from '@dd/core'
import { describe, expect, it } from 'vitest'

// Prices read in the game on 2026-12-22. Bar 3 = Maturité at step 2 (Philtre) and its two cheapest
// crafts; bar 1 = gain de Sérénité at step 3 (Potion).
const [MINUSCULE, PETIT, MOYEN, GRAND, GIGA] = [33361, 33372, 33382, 33393, 33403]
const GIGA_POTION = 33453
const averages = new Map([
  [33351, 87], // Gigantesque Extrait: far cheaper per point, but step 1
  [MINUSCULE, 2170],
  [PETIT, 3207],
  [MOYEN, 4086],
  [GRAND, 5434],
  [GIGA, 8005],
  [33456, 100], // Gigantesque Potion de Maturité, made absurdly cheap: step 3
  [33411, 3073],
  [33421, 5988],
  [33432, 6184],
  [33442, 6862],
  [GIGA_POTION, 6981],
  // Ingredients of the Grand and the Gigantesque Philtre
  [593, 31],
  [8083, 2947],
  [16220, 512],
  [8055, 1447],
  [14512, 3294]
])
const lots = (...prices: number[]): Offer[] =>
  prices.map((price, i) => ({ lot: [1, 10, 100, 1000][i]!, price }))
const offers = new Map([
  [MINUSCULE, lots(5400, 54800, 549000)],
  [PETIT, lots(3599, 36997, 358999)],
  [MOYEN, lots(8999, 79998, 0)],
  [GRAND, lots(5499, 54993, 539998)],
  [GIGA, lots(7992, 79993, 799785)]
])
const plan = (over: Partial<RestockInput> = {}) =>
  planRestock({
    steps: everyBarAt(2),
    needs: [{ bar: 3, points: 60000 }],
    averages,
    offers,
    carried: new Map(),
    craft: false,
    ...over
  })
const need = (points: number, bar = 3) => [{ bar, points }]
const whyNot = (p: ReturnType<typeof plan>, kind: 'buy' | 'craft', fuelId: number) =>
  p.bars[0]!.refused.find((r) => r.kind === kind && r.fuelId === fuelId)?.why

describe('refillNeed', () => {
  const paddock = (...values: number[]) => ({
    bars: values.map((value, kind) => ({ kind, value }))
  })

  it('wants one refill of every bar of every enclos, more for a bar already lower', () => {
    // 80000 → 140000 at step 2, whatever the bar still holds above 80000.
    expect(
      refillNeed(everyBarAt(2), [paddock(200000, 80000), paddock(90000, 30000)], new Map())
    ).toEqual([
      { bar: 0, points: 120000 },
      { bar: 1, points: 60000 + 110000 }
    ])
  })

  it('goes by the step of each bar', () => {
    const steps = [2, 2, 2, 2, 2, 3] as const
    expect(refillNeed(steps, [paddock(0, 0, 0, 200000, 0, 200000)], new Map()).slice(-3)).toEqual([
      { bar: 3, points: 60000 },
      { bar: 4, points: 140000 },
      { bar: 5, points: 40000 }
    ])
  })

  it('counts what is carried of this step only, and is met once it is bought', () => {
    const one = [{ bars: [{ kind: 3, value: 80000 }] }]
    const need = (...stock: Array<[number, number]>) =>
      refillNeed(everyBarAt(2), one, new Map(stock))
    expect(need([GIGA, 2], [33456, 100])).toEqual([{ bar: 3, points: 40000 }])
    expect(need([GIGA, 6], [33456, 100])).toEqual([])
    expect(need([GIGA, 50])).toEqual([])
  })
})

describe('judgePrice', () => {
  it('accepts up to 1.5 times the average', () => {
    expect(judgePrice(MINUSCULE, 3255, averages)).toEqual({ ok: true })
    expect(judgePrice(MINUSCULE, 5400, averages)).toEqual({
      ok: false,
      refusal: { reason: 'above-average', itemId: MINUSCULE, unitPrice: 5400, limit: 3255 }
    })
  })

  it('refuses an item without an average', () => {
    for (const average of [undefined, 0, Number.NaN]) {
      const known = new Map(averages)
      if (average === undefined) known.delete(GIGA)
      else known.set(GIGA, average)
      expect(judgePrice(GIGA, 1, known)).toMatchObject({ refusal: { reason: 'no-reference' } })
    }
  })

  it('refuses a fuel whose average itself was pumped, whichever size it is', () => {
    for (const id of [MINUSCULE, PETIT, MOYEN, GRAND, GIGA]) {
      const pumped = averages.get(id)! * 20
      expect(judgePrice(id, pumped, new Map(averages).set(id, pumped))).toMatchObject({
        refusal: { reason: 'above-sisters' }
      })
    }
  })

  it('refuses a pumped fuel with one sister size known, and any fuel with none', () => {
    const two = new Map([
      [GRAND, 5434],
      [GIGA, 160000]
    ])
    expect(judgePrice(GIGA, 160000, two)).toMatchObject({ refusal: { reason: 'above-sisters' } })
    expect(judgePrice(GIGA, 8005, new Map([[GIGA, 8005]]))).toMatchObject({
      refusal: { reason: 'no-reference', missing: 'sisters' }
    })
  })

  it('refuses a price that is no price', () => {
    for (const price of [0, -5, Number.NaN])
      expect(judgePrice(GIGA, price, averages)).toMatchObject({
        refusal: { reason: 'invalid-price' }
      })
  })
})

describe('planRestock, buying', () => {
  it('takes the size with the cheapest point', () => {
    // 60000 points: 8 Grands at 5499 = 43992, 6 Gigantesques = 47952, 15 Petits = 53985.
    const p = plan()
    expect(p.bars[0]!.route).toMatchObject({ kind: 'buy', count: 8, cost: 43992, estimated: false })
    expect(p.next).toEqual({ itemId: GRAND, lot: 1, price: 5499 })
  })

  it('takes a small size for a small need', () => {
    expect(plan({ needs: need(3000) }).next).toEqual({ itemId: PETIT, lot: 1, price: 3599 })
  })

  it('refuses the only offer when its price is abnormal', () => {
    const only = new Map([MINUSCULE, PETIT, MOYEN, GRAND, GIGA].map((id) => [id, lots()] as const))
    const p = plan({ needs: need(2000), offers: only.set(MINUSCULE, lots(5400, 54800, 549000)) })
    expect(p.next).toBeNull()
    expect(p.bars[0]!.route).toBeNull()
    expect(whyNot(p, 'buy', MINUSCULE)).toMatchObject({ reason: 'above-average' })
    expect(whyNot(p, 'buy', GIGA)).toEqual({ reason: 'no-offer', itemId: GIGA })
  })

  const potions = new Map([33411, 33421, 33432, 33442].map((id) => [id, lots()] as const)).set(
    GIGA_POTION,
    lots(12883, 68999, 0)
  )

  it('takes the lot of 10 over the dear singles', () => {
    const p = plan({ steps: everyBarAt(3), needs: need(80000, 1), offers: potions })
    expect(p.next).toEqual({ itemId: GIGA_POTION, lot: 10, price: 68999 })
    expect(p.bars[0]!.route).toMatchObject({ count: 10, cost: 68999 })
  })

  it('does not buy 10 when 3 are needed, and says so', () => {
    const p = plan({ steps: everyBarAt(3), needs: need(30000, 1), offers: potions })
    expect(p.next).toBeNull()
    expect(whyNot(p, 'buy', GIGA_POTION)).toMatchObject({ reason: 'lots-too-big', count: 3 })
  })

  it('takes the cheapest mix of lots, up to twice the need', () => {
    const giga = (points: number, ...prices: number[]) =>
      plan({
        needs: need(points),
        offers: new Map([MINUSCULE, PETIT, MOYEN, GRAND].map((id) => [id, lots()] as const)).set(
          GIGA,
          lots(...prices)
        )
      }).bars[0]!.route
    expect(giga(120000, 8000, 60000)).toMatchObject({ count: 12, cost: 76000 })
    expect(giga(80000, 8000, 60000)).toMatchObject({ count: 10, cost: 60000 })
    expect(giga(40000, 8000, 20000)).toMatchObject({ count: 4, cost: 32000 })
    expect(giga(1000, 8000, 20000)).toMatchObject({ count: 1, cost: 8000 })
  })

  it('leaves out lots dearer than what may be spent', () => {
    const p = plan({ needs: need(1_000_000), rules: { maxPurchase: 100_000 } })
    expect(p.next!.price).toBeLessThanOrEqual(100_000)
    const poor = plan({ rules: { maxPurchase: 1000 } })
    expect(poor.next).toBeNull()
    expect(whyNot(poor, 'buy', GRAND)).toMatchObject({ reason: 'above-max-purchase' })
  })

  it('stays within the step however cheap the others are', () => {
    const cheap = new Map(offers).set(33351, lots(1, 10, 100)).set(33456, lots(1, 10, 100))
    for (const read of [cheap, new Map()]) {
      const p = plan({ offers: read })
      expect(p.bars[0]!.route!.fuel.step).toBe(2)
    }
  })

  it('ignores offers that make no sense', () => {
    const broken = [
      { lot: 1, price: -5 },
      { lot: 7, price: 1 },
      { lot: 10, price: Number.NaN }
    ]
    const p = plan({ offers: new Map(offers).set(GRAND, broken) })
    expect(whyNot(p, 'buy', GRAND)).toEqual({ reason: 'no-offer', itemId: GRAND })
  })
})

describe('planRestock without offers', () => {
  it('estimates from the averages, buys nothing and asks for the offers', () => {
    const p = plan({ offers: new Map() })
    expect(p.bars[0]!.route).toMatchObject({ cost: 10 * 4086, estimated: true })
    expect(p.next).toBeNull()
    expect(p.toRead).toEqual([MOYEN])
  })

  it('reaches the real cheapest route by reading what it asks for', () => {
    // The Philtre looks cheapest on average, but its offers are abnormal.
    const read = new Map<number, Offer[]>()
    const asked: number[] = []
    let p = plan({ offers: read })
    while (p.toRead.length > 0 && asked.length < 10) {
      for (const id of p.toRead) read.set(id, offers.get(id)!)
      asked.push(...p.toRead)
      p = plan({ offers: read })
    }
    expect(asked).toEqual([MOYEN, GRAND])
    expect(p.next).toEqual({ itemId: GRAND, lot: 1, price: 5499 })
  })

  it('serves the other bars, and reports the one it cannot', () => {
    const p = plan({ needs: [...need(5000, 0), ...need(60000)] })
    expect(p.bars.map((b) => [b.bar, b.route?.fuel.id])).toEqual([
      [0, undefined],
      [3, GRAND]
    ])
    expect(p.bars[0]!.refused).toHaveLength(10)
    expect(p.next?.itemId).toBe(GRAND)
  })
})

describe('planRestock, crafting', () => {
  // 80000 points: 10 Grands at 31 + 2947 + 512 = 34900, 8 Gigantesques at 31 + 1447 + 3294 = 38176.
  const ingredients = new Map(offers)
    .set(593, lots(31, 310))
    .set(8083, lots(2947, 29470))
    .set(16220, lots(512, 5120))
    .set(8055, lots(1447, 14470))
    .set(14512, lots(3294, 32940))
  const craft = (over: Partial<RestockInput> = {}) =>
    plan({ needs: need(80000), offers: ingredients, craft: { jobLevel: 200 }, ...over })

  it('crafts when it is cheaper, starting with an ingredient', () => {
    const p = craft()
    expect(p.bars[0]!.route).toMatchObject({ kind: 'craft', fuel: { id: GRAND }, count: 10 })
    expect(p.bars[0]!.route!.cost).toBe(34900)
    expect([593, 8083, 16220]).toContain(p.next!.itemId)
  })

  it('buys when the job level is short or unknown, or crafting is off', () => {
    for (const [setting, reason] of [
      [{ jobLevel: 74 }, 'job-level'],
      [{ jobLevel: undefined }, 'job-level'],
      [false, 'craft-off']
    ] as const) {
      const p = craft({ craft: setting })
      expect(p.bars[0]!.route!.kind).toBe('buy')
      expect(whyNot(p, 'craft', GRAND)).toMatchObject({ reason })
    }
  })

  it('buys when the craft saves too little', () => {
    // Buying 10 Grands costs 54990: the craft saves 36.5 %.
    expect(craft({ rules: { minCraftSaving: 0.36 } }).bars[0]!.route!.kind).toBe('craft')
    expect(craft({ rules: { minCraftSaving: 0.37 } }).bars[0]!.route!.kind).toBe('buy')
  })

  it('keeps a craft that saves thousands when a herb costs 47 instead of 31', () => {
    // Read in the game on 2026-12-23: the app bought the two Gigantesques for 15984.
    const read = new Map(offers)
      .set(593, lots(47, 381, 2850, 28365))
      .set(8055, lots(1699, 21990, 216485))
      .set(14512, lots(3497, 36665, 365555))
    const { route } = craft({ needs: need(20000), offers: read }).bars[0]!
    expect(route).toMatchObject({ kind: 'craft', fuel: { id: GIGA }, count: 2, cost: 10486 })
  })

  it('does not count a lone bargain for the whole need', () => {
    // As the eggs of 2026-12-25: one at 1399, the next ones near their average.
    const read = new Map(ingredients).set(8083, [
      { lot: 1, price: 1000 },
      { lot: 10, price: 36000 }
    ])
    const { route } = craft({ offers: read }).bars[0]!
    // Grands: 1000 + 9 at the average, no longer 10 at 1000. Still the cheapest here.
    expect(route).toMatchObject({ kind: 'craft', fuel: { id: GRAND } })
    expect(route!.cost).toBe(1000 + 9 * 2947 + 10 * (31 + 512))
    const stones = route!.lines.find((l) => l.itemId === 8083)!
    // What is bought is still at the price listed now.
    expect('purchases' in stones && stones.purchases[0]).toEqual({
      itemId: 8083,
      lot: 1,
      price: 1000
    })
  })

  it('takes the other craft when the cheap one is so for its first item only', () => {
    const read = new Map(ingredients)
      .set(8083, lots(1000, 41000))
      .set(8055, lots(1000, 10000))
      .set(14512, lots(2900, 29000))
    expect(craft({ offers: read }).bars[0]!.route).toMatchObject({ fuel: { id: GIGA }, count: 8 })
  })

  it('trusts a price somewhat under the average, and a bigger lot as cheap', () => {
    const near = craft({ offers: new Map(ingredients).set(8083, lots(2100, 41000)) })
    expect(near.bars[0]!.route!.cost).toBe(10 * (31 + 2100 + 512))
    const deep = craft({ offers: new Map(ingredients).set(8083, lots(1000, 11000)) })
    expect(deep.bars[0]!.route!.cost).toBe(10 * (31 + 1000 + 512))
  })

  it('takes a lot of 10 of an ingredient whose singles are abnormal, and counts all of it', () => {
    const read = new Map(ingredients).set(593, lots(9000, 310))
    const { route } = craft({ needs: need(16000), offers: read }).bars[0]!
    expect(route).toMatchObject({ kind: 'craft', fuel: { id: GRAND }, count: 2 })
    expect(route!.cost).toBe(310 + 2 * (2947 + 512))
  })

  it('does not let a pumped average of the fuel excuse a dear ingredient', () => {
    const pumped = new Map(averages).set(GRAND, 500_000)
    const read = new Map(ingredients).set(16220, lots(5120, 51200))
    const p = craft({ averages: pumped, offers: read })
    expect(whyNot(p, 'craft', GRAND)).toMatchObject({ reason: 'above-average', itemId: 16220 })
  })

  it('drops the craft when an ingredient costs 10 times its price, or is not sold', () => {
    const dear = craft({ offers: new Map(ingredients).set(16220, lots(5120, 51200)) })
    expect(whyNot(dear, 'craft', GRAND)).toMatchObject({ reason: 'above-average', itemId: 16220 })
    const unsold = craft({ offers: new Map(ingredients).set(16220, lots(0, 0)) })
    expect(whyNot(unsold, 'craft', GRAND)).toEqual({ reason: 'no-offer', itemId: 16220 })
    for (const p of [dear, unsold]) expect(p.bars[0]!.route!.fuel.id).not.toBe(GRAND)
  })

  it('drops the craft when an ingredient has no average, even carried', () => {
    const unknown = new Map(averages)
    unknown.delete(16220)
    const p = craft({ averages: unknown, carried: new Map([[16220, 50]]) })
    expect(whyNot(p, 'craft', GRAND)).toMatchObject({ reason: 'no-reference', itemId: 16220 })
  })

  it('drops the craft of a fuel dearer than the fuel, though its ingredients look normal', () => {
    const pumped = new Map(averages).set(16220, 10240)
    const unsold = [MINUSCULE, PETIT, MOYEN, GRAND, GIGA].map((id) => [id, lots()] as const)
    const p = craft({
      averages: pumped,
      offers: new Map([...ingredients, ...unsold]).set(16220, lots(10240, 102400))
    })
    expect(whyNot(p, 'craft', GRAND)).toMatchObject({ reason: 'above-average', itemId: GRAND })
  })

  it('does not buy the ingredients carried, but still counts what they are worth', () => {
    const p = craft({ carried: new Map([[8083, 10]]) })
    expect(p.bars[0]!.route!.cost).toBe(34900)
    expect(p.bars[0]!.route!.lines.map((l) => l.itemId).sort()).toEqual([16220, 593])
  })

  it('has nothing left to buy once every ingredient is carried', () => {
    const p = craft({
      carried: new Map([
        [593, 10],
        [8083, 10],
        [16220, 10]
      ])
    })
    expect(p.bars[0]!.route).toMatchObject({ kind: 'craft', count: 10, lines: [] })
    expect([p.next, p.toRead]).toEqual([null, []])
  })

  it('still crafts once every ingredient of a craft begun is paid', () => {
    const carried = new Map([
      [593, 2],
      [8055, 2],
      [14512, 2]
    ])
    const begun = FUELS.find((f) => f.id === GIGA)!
    const { route } = craft({ needs: need(20000), carried, begun }).bars[0]!
    expect(route).toMatchObject({ kind: 'craft', fuel: { id: GIGA }, count: 2, cost: 0, lines: [] })
  })

  it('does not give the same carried ingredient to two needs', () => {
    const p = craft({
      needs: [...need(80000), ...need(80000)],
      carried: new Map([[8083, 10]])
    })
    const bought = p.bars.map((b) => b.route!.lines.some((l) => l.itemId === 8083))
    expect(bought).toEqual([false, true])
  })

  it('buys no ingredient while another one is unread', () => {
    const partly = new Map(ingredients)
    partly.delete(16220)
    const p = craft({ offers: partly })
    expect(p.bars[0]!.route).toMatchObject({ kind: 'craft', estimated: true })
    expect(p.next).toBeNull()
    expect(p.toRead).toEqual([16220])
  })
})

/** mulberry32: a failing case is reproduced by its seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe('whatever the offers', () => {
  it('never pays an abnormal price nor more than the day allows', () => {
    const HOUR = 3600 * 1000
    const limits = { ...DEFAULT_SPENDING_LIMITS, perPurchase: 400_000, perDay: 600_000 }
    const seen = { bought: 0, crafted: 0, nothing: 0, budgetBound: 0 }
    for (let seed = 1; seed <= 40; seed++) {
      const rnd = random(seed)
      const pick = <T>(xs: ReadonlyArray<T>) => xs[Math.floor(rnd() * xs.length)]!
      let ledger = EMPTY_LEDGER
      let kamas = 5_000_000 + Math.floor(rnd() * 5_000_000)
      let now = 0
      const paid: Array<{ at: number; price: number }> = []
      for (let i = 0; i < 15; i++) {
        now += Math.floor(rnd() * 4 * HOUR)
        const step = pick([1, 2, 3, 4] as FuelStep[])
        const bar = pick([0, 1, 2, 3, 4, 5])
        const perPoint = 0.05 + rnd() * 2
        const known = new Map<number, number>()
        const read = new Map<number, Offer[]>()
        const sell = (id: number, usual: number) => {
          const average = Math.round(usual * pick([0, 0.5, 1, 1, 1, 1, 1.5, 20]))
          known.set(id, average)
          if (rnd() < 0.1) return
          read.set(
            id,
            [1, 10, 100, 1000].map((lot) => ({
              lot,
              price: Math.round(lot * usual * pick([0, 0.8, 1, 1.2, 2, 10, 50]) * (1 + rnd() / 5))
            }))
          )
        }
        for (const fuel of FUELS.filter((f) => f.bar === bar && f.step === step)) {
          sell(fuel.id, perPoint * fuel.add)
          for (const [id] of fuel.recipe)
            sell(id, (perPoint * fuel.add * 1.2 * rnd()) / fuel.recipe.length)
        }
        const max = spendable(ledger, limits, kamas, now)
        const { next, bars } = planRestock({
          steps: everyBarAt(step),
          needs: need(1 + Math.floor(rnd() * 600_000), bar),
          averages: known,
          offers: read,
          carried: new Map(),
          craft: rnd() < 0.7 && { jobLevel: 200 },
          rules: { maxPurchase: max }
        })
        const { route, refused } = bars[0]!
        if (!route) expect(refused).toHaveLength(10)
        if (!next) {
          seen.nothing++
          if (max < limits.perPurchase) seen.budgetBound++
          continue
        }
        const where = `seed ${seed}, purchase ${i}`
        const unit = next.price / next.lot
        expect(read.get(next.itemId), where).toContainEqual({ lot: next.lot, price: next.price })
        const average = known.get(next.itemId)!
        const slack = route!.kind === 'craft' ? 0.05 * known.get(route!.fuel.id)! : 0
        expect(unit, where).toBeLessThanOrEqual(Math.max(1.5 * average, average + slack))
        const fuel = FUELS.find((f) => f.id === next.itemId)
        if (fuel) {
          expect([fuel.bar, fuel.step], where).toEqual([bar, step])
          const sisters = FUELS.filter(
            (f) => f.bar === bar && f.step === step && f !== fuel && known.get(f.id)! > 0
          )
          const vouching = sisters.filter((f) => (3 * known.get(f.id)!) / f.add >= unit / fuel.add)
          expect(vouching.length, where).toBeGreaterThan(sisters.length / 2)
        }
        const auth = authorise(ledger, limits, next, kamas, now)
        if (!auth.ok) throw new Error(`${where}: ${auth.refusal.reason}`)
        const goesThrough = rnd() < 0.9
        if (goesThrough) {
          kamas -= next.price
          paid.push({ at: now, price: next.price })
          seen[route!.kind === 'buy' ? 'bought' : 'crafted']++
        }
        const settled = settle(auth.ledger, auth.pending.id, kamas, now)
        expect(settled.outcome, where).toBe(goesThrough ? 'bought' : 'released')
        ledger = settled.ledger
        expect(kamas, where).toBeGreaterThanOrEqual(limits.reserve)
        const day = paid.filter((p) => p.at > now - 24 * HOUR).reduce((n, p) => n + p.price, 0)
        expect(day, where).toBeLessThanOrEqual(limits.perDay)
      }
    }
    // The invariant holds for nothing if nothing is ever bought, or the limit never bites.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(5)
  })
})

describe('how many purchases', () => {
  const bought = (one: number, ten: number) => {
    const line = plan({
      needs: need(80000),
      offers: new Map([[GRAND, lots(one, ten)]]),
      averages: new Map([...averages].filter(([id]) => id === GRAND || id === GIGA))
    }).bars[0]!.route!.lines[0]!
    return line.estimated ? [] : line.purchases.map((p) => p.lot)
  }
  it('takes a bigger lot unless the small ones save 100 kamas a purchase', () => {
    expect(bought(5434, 55_200)).toEqual([10])
    expect(bought(5434, 55_300)).toEqual(Array(10).fill(1))
  })
})

describe('estimateFuel', () => {
  const craft = { jobLevel: 200 }

  it('counts a day of every active bar at the pace of the step', () => {
    const [low, high] = ([1, 2] as const).map(
      (step) =>
        estimateFuel({ steps: everyBarAt(step), active: { 3: 2 }, averages, craft: false })[0]!
    )
    // 10 then 20 points per 10 s, in 2 enclos.
    expect([low!.points, high!.points]).toEqual([172_800, 345_600])
  })

  it('takes the cheapest per point: the ingredients when they cost less than the fuel', () => {
    const [bar] = estimateFuel({ steps: everyBarAt(2), active: { 3: 1 }, averages, craft })
    // 31 + 2947 + 512 for 8000 points, against 5434 ready made or a Gigantesque crafted for 4772.
    expect(bar!.best).toMatchObject({ kind: 'craft', unit: 3490, count: 22, cost: 22 * 3490 })
    expect(bar!.best!.fuel.id).toBe(GRAND)
  })

  it('counts only ready made fuel without craft, a known job level or a high enough one', () => {
    for (const no of [false, { jobLevel: undefined }, { jobLevel: 1 }] as const)
      expect(
        estimateFuel({ steps: everyBarAt(2), active: { 3: 1 }, averages, craft: no })[0]!.best
      ).toMatchObject({ kind: 'buy', unit: 5434, count: 22 })
  })

  it('never crafts from an ingredient without a price, and says when nothing has one', () => {
    const noFeather = new Map([...averages].filter(([id]) => id !== 14512 && id !== 8083))
    const best = estimateFuel({
      steps: everyBarAt(2),
      active: { 3: 1 },
      averages: noFeather,
      craft
    })[0]!.best
    expect(best?.kind).toBe('buy')
    expect(estimateFuel({ steps: everyBarAt(2), active: { 4: 1 }, averages, craft })).toMatchObject(
      [{ bar: 4, enclos: 1, best: null }]
    )
  })

  it('goes by the step of each bar', () => {
    const steps = [2, 2, 2, 3, 2, 2] as const
    const rows = estimateFuel({ steps, active: { 3: 1, 4: 1 }, averages, craft: false })
    expect(rows.map(({ points }) => points)).toEqual([259_200, 172_800])
    expect(rows[0]!.best!.fuel.step).toBe(3)
  })

  it('leaves out the bars active nowhere', () => {
    expect(estimateFuel({ steps: everyBarAt(2), active: { 3: 0 }, averages, craft })).toEqual([])
  })
})
