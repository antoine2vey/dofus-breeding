import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { parsePrices, pricesNow, pricesWanted, rememberPrices } from '../src/Prices.js'
import { ASK_VALID_MS, askRestock, takeRestock } from '../src/Restock.js'
import { withUser } from '../src/tenant.js'

const averages = [
  [593, 31],
  [33403, 8005]
]

describe('average prices posted by the companion', () => {
  it('takes pairs of item and price, and an unknown job level', () => {
    expect(parsePrices({ averages, jobLevel: 172 }, 5)).toEqual({ at: 5, averages, jobLevel: 172 })
    expect(parsePrices({ averages, jobLevel: null }, 5)?.jobLevel).toBeNull()
  })

  it('refuses anything else', () => {
    for (const bad of [null, {}, { averages: [] }, { averages: [[593, 0]] }, { averages: ['x'] }])
      expect(parsePrices(bad, 5)).toBeUndefined()
  })

  it('asks for them until it has recent ones, each user their own', async () => {
    const as = <A>(user: string, run: Effect.Effect<A>) => Effect.runPromise(withUser(user, run))
    const [fresh, old] = [Date.now(), Date.now() - 2 * 3600_000].map(
      (at) => parsePrices({ averages }, at)!
    )
    expect(await as('prices-a', pricesWanted)).toBe(true)
    await as('prices-a', rememberPrices(fresh!))
    expect(await as('prices-a', pricesWanted)).toBe(false)
    expect(await as('prices-b', pricesNow)).toBeNull()
    await as('prices-a', rememberPrices(old!))
    expect(await as('prices-a', pricesWanted)).toBe(true)
  })
})

describe('a supply trip asked by the player', () => {
  const as = <A>(user: string, run: Effect.Effect<A>) => Effect.runPromise(withUser(user, run))

  it('is handed over once, to that player only', async () => {
    await as('trip-a', askRestock(1000))
    expect(await as('trip-b', takeRestock(2000))).toBe(false)
    expect(await as('trip-a', takeRestock(2000))).toBe(true)
    expect(await as('trip-a', takeRestock(3000))).toBe(false)
  })

  it('is forgotten when nobody heard it in time', async () => {
    await as('trip-c', askRestock(1000))
    expect(await as('trip-c', takeRestock(1000 + ASK_VALID_MS))).toBe(false)
  })
})
