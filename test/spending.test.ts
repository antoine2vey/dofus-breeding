import {
  authorise,
  DEFAULT_SPENDING_LIMITS,
  EMPTY_LEDGER,
  type Ledger,
  type Pending,
  resume,
  type SpendingLimits,
  settle,
  spendable
} from '@dd/core'
import { describe, expect, it } from 'vitest'

const HOUR = 3600 * 1000
const NOW = Date.UTC(2026, 11, 22, 12)
const KAMAS = 50_000_000
const limits = DEFAULT_SPENDING_LIMITS
const lot100 = { itemId: 33403, lot: 100, price: 799785 }

const accept = (ledger: Ledger, order = lot100, kamas = KAMAS, now = NOW) => {
  const auth = authorise(ledger, limits, order, kamas, now)
  if (!auth.ok) throw new Error(auth.refusal.reason)
  return auth
}
const refusal = (
  ledger: Ledger,
  order: { itemId: number; lot: number; price: number } = lot100,
  kamas = KAMAS,
  now = NOW,
  within: SpendingLimits = limits
) => {
  const auth = authorise(ledger, within, order, kamas, now)
  return auth.ok ? undefined : auth.refusal.reason
}
const buy = (ledger: Ledger, price: number, now: number): Ledger => {
  const auth = accept(ledger, { ...lot100, price }, KAMAS, now)
  return settle(auth.ledger, auth.pending.id, KAMAS - price, now).ledger
}
/** What a restart reads back from disk. */
const reload = (ledger: Ledger): Ledger => JSON.parse(JSON.stringify(ledger))

describe('authorise', () => {
  it('refuses a purchase above the limit of one purchase', () => {
    expect(refusal(EMPTY_LEDGER, { ...lot100, price: 1_000_000 })).toBeUndefined()
    expect(refusal(EMPTY_LEDGER, { ...lot100, price: 1_000_001 })).toBe('per-purchase')
  })

  it('never goes below the reserve', () => {
    expect(refusal(EMPTY_LEDGER, lot100, 5_799_785)).toBeUndefined()
    expect(refusal(EMPTY_LEDGER, lot100, 5_799_784)).toBe('reserve')
  })

  it('adds up the purchases of the last 24 h, and forgets each one 24 h later', () => {
    let ledger = buy(EMPTY_LEDGER, 1_000_000, NOW)
    ledger = buy(ledger, 1_000_000, NOW + HOUR)
    ledger = buy(ledger, 900_000, NOW + 2 * HOUR)
    const order = { ...lot100, price: 100_001 }
    expect(refusal(ledger, order, KAMAS, NOW + 3 * HOUR)).toBe('per-day')
    expect(refusal(ledger, order, KAMAS, NOW + 24 * HOUR - 1)).toBe('per-day')
    expect(refusal(ledger, order, KAMAS, NOW + 24 * HOUR)).toBeUndefined()
    expect(refusal(ledger, { ...lot100, price: 1_000_000 }, KAMAS, NOW + 24 * HOUR)).toBeUndefined()
    ledger = buy(ledger, 1_000_000, NOW + 24 * HOUR)
    expect(refusal(ledger, order, KAMAS, NOW + 24 * HOUR)).toBe('per-day')
  })

  it('refuses prices, lots and kamas that make no sense', () => {
    for (const price of [0, -1, 1.5, Number.NaN, Infinity])
      expect(refusal(EMPTY_LEDGER, { ...lot100, price })).toBe('invalid-price')
    for (const lot of [0, 2, -1, 10000, Number.NaN])
      expect(refusal(EMPTY_LEDGER, { ...lot100, lot })).toBe('invalid-lot')
    expect(refusal(EMPTY_LEDGER, lot100, Number.NaN)).toBe('invalid-kamas')
  })

  it('refuses everything under limits that are not numbers', () => {
    for (const key of ['perPurchase', 'perDay', 'reserve'] as const)
      expect(
        refusal(EMPTY_LEDGER, lot100, KAMAS, NOW, { ...limits, [key]: Number.NaN })
      ).toBeTruthy()
  })
})

it('still knows all that was spent on the calendar day before, after a purchase', () => {
  const midnight = new Date(2026, 11, 22).getTime()
  let ledger = buy(EMPTY_LEDGER, 1000, midnight)
  ledger = buy(ledger, 200, midnight + 47 * HOUR)
  expect(ledger.spent.map((s) => s.kamas)).toEqual([1000, 200])
  ledger = buy(ledger, 30, midnight + 100 * HOUR)
  expect(ledger.spent.map((s) => s.kamas)).toEqual([200, 30])
})

describe('spendable', () => {
  it('is the dearest purchase authorise accepts', () => {
    const spent = buy(buy(EMPTY_LEDGER, 1_000_000, NOW), 1_000_000, NOW)
    for (const [ledger, kamas] of [
      [EMPTY_LEDGER, KAMAS],
      [EMPTY_LEDGER, 5_300_000],
      [buy(spent, 600_000, NOW), KAMAS]
    ] as const) {
      const price = spendable(ledger, limits, kamas, NOW)
      expect(refusal(ledger, { ...lot100, price }, kamas)).toBeUndefined()
      expect(refusal(ledger, { ...lot100, price: price + 1 }, kamas)).toBeTruthy()
    }
  })

  it('is nothing below the reserve or while a purchase is pending', () => {
    expect(spendable(EMPTY_LEDGER, limits, 4_000_000, NOW)).toBe(0)
    expect(spendable(accept(EMPTY_LEDGER).ledger, limits, KAMAS, NOW)).toBe(0)
  })
})

describe('settle', () => {
  const { ledger, pending } = accept(EMPTY_LEDGER)

  it('counts a purchase whose price left the purse', () => {
    const done = settle(ledger, pending.id, KAMAS - 799785, NOW)
    expect(done.outcome).toBe('bought')
    expect(spendable(done.ledger, { ...limits, perPurchase: Infinity }, KAMAS, NOW)).toBe(2_200_215)
  })

  it('gives the budget back when the kamas did not move', () => {
    const done = settle(ledger, pending.id, KAMAS, NOW)
    expect(done.outcome).toBe('released')
    expect(spendable(done.ledger, { ...limits, perPurchase: Infinity }, KAMAS, NOW)).toBe(3_000_000)
  })

  it('halts on any other amount until resumed, and still counts the money', () => {
    for (const [after, left] of [
      [KAMAS - 799784, 2_200_215],
      [KAMAS + 10, 2_200_215],
      [KAMAS - 2_000_000, 1_000_000],
      [Number.NaN, 2_200_215]
    ] as const) {
      const done = settle(ledger, pending.id, after, NOW)
      expect(done.outcome).toBe('halted')
      expect(refusal(done.ledger, { ...lot100, price: 1 })).toBe('halted')
      expect(refusal(done.ledger, { ...lot100, price: 1 }, KAMAS, NOW + 48 * HOUR)).toBe('halted')
      const resumed = resume(done.ledger)
      expect(refusal(resumed, { ...lot100, price: 1 })).toBeUndefined()
      expect(spendable(resumed, { ...limits, perPurchase: Infinity }, KAMAS, NOW)).toBe(left)
    }
  })

  it('does nothing the second time, or for another purchase', () => {
    const done = settle(ledger, pending.id, KAMAS - 799785, NOW).ledger
    expect(settle(done, pending.id, KAMAS - 799785, NOW)).toEqual({
      ledger: done,
      outcome: 'not-pending'
    })
    const next = accept(done, lot100, KAMAS - 799785)
    expect(settle(next.ledger, pending.id, 0, NOW).outcome).toBe('not-pending')
  })
})

describe('a crash with a purchase pending', () => {
  const crashed = reload(accept(EMPTY_LEDGER).ledger)
  const pendingOf = (ledger: Ledger): Pending => {
    if (ledger.state.kind !== 'pending') throw new Error('nothing pending')
    return ledger.state.purchase
  }

  it('blocks every purchase, however old it is and even after a resume', () => {
    expect(refusal(crashed)).toBe('pending')
    expect(refusal(crashed, lot100, KAMAS, NOW + 72 * HOUR)).toBe('pending')
    expect(refusal(resume(crashed))).toBe('pending')
  })

  it('is settled at the next start from the kamas held then', () => {
    const later = NOW + 5 * HOUR
    const { id } = pendingOf(crashed)
    expect(settle(crashed, id, KAMAS - 799785, later).outcome).toBe('bought')
    expect(settle(crashed, id, KAMAS, later).outcome).toBe('released')
    expect(settle(crashed, id, KAMAS - 12, later).outcome).toBe('halted')
  })
})
