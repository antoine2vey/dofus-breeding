import {
  barOfAction,
  type Extract,
  everyBarAt,
  parseFuelStep,
  parseFuelSteps,
  planRefuel
} from '@dd/core'
import { describe, expect, it } from 'vitest'

// A slice of the real inventory read on 2026-12-15 (bar 0 = Slapper, 4 = DragoButt, 5 = Feeder).
const stock: Extract[] = [
  { id: 33336, bar: 0, add: 8000, cap: 80000, qty: 112 },
  { id: 33378, bar: 0, add: 6000, cap: 140000, qty: 63 },
  { id: 33399, bar: 0, add: 10000, cap: 140000, qty: 5 },
  { id: 33420, bar: 0, add: 4000, cap: 180000, qty: 94 },
  { id: 33431, bar: 0, add: 6000, cap: 180000, qty: 26 },
  { id: 33412, bar: 4, add: 2000, cap: 180000, qty: 3 },
  { id: 33503, bar: 5, add: 10000, cap: 0, qty: 16 }
]

describe('planRefuel', () => {
  it('maps extract actions to bars', () => {
    expect(barOfAction(3810)).toBe(0)
    expect(barOfAction(3820)).toBe(5)
    expect(barOfAction(982)).toBeUndefined()
  })

  it('leaves bars above the refill threshold alone', () => {
    expect(planRefuel([{ kind: 0, value: 150000 }], stock).passes).toEqual([])
  })

  it('fills tier by tier, cheapest cap first, one pass per cap', () => {
    const plan = planRefuel([{ kind: 0, value: 87440 }], stock)
    // 87440 → 140000 with the 140k-capped items (biggest first), then → 180000 with the 180k ones.
    expect(plan.passes).toEqual([
      [
        { id: 33399, qty: 5 },
        { id: 33378, qty: 1 }
      ],
      [
        { id: 33431, qty: 6 },
        { id: 33420, qty: 1 }
      ]
    ])
    expect(plan.expect[0]).toBe(180000)
    expect(plan.short).toEqual({})
  })

  it('a refill from exactly 140000 uses only the 180k-capped items', () => {
    const plan = planRefuel([{ kind: 0, value: 140000 }], stock)
    expect(plan.passes).toEqual([
      [
        { id: 33431, qty: 6 },
        { id: 33420, qty: 1 }
      ]
    ])
  })

  it('reports what the stock cannot cover, without overspending it', () => {
    const plan = planRefuel([{ kind: 4, value: 140000 }], stock)
    expect(plan.passes).toEqual([[{ id: 33412, qty: 3 }]])
    expect(plan.expect[4]).toBe(146000)
    expect(plan.short[4]).toBe(34000)
  })

  it('uncapped items stop at the target, not at the bar maximum', () => {
    const plan = planRefuel([{ kind: 5, value: 140000 }], stock)
    expect(plan.passes).toEqual([[{ id: 33503, qty: 4 }]])
    expect(plan.expect[5]).toBe(180000)
  })

  it('shares stock between bars', () => {
    const plan = planRefuel(
      [
        { kind: 4, value: 140000 },
        { kind: 4, value: 130000 }
      ],
      stock
    )
    const used = plan.passes.flat().reduce((n, x) => n + x.qty, 0)
    expect(used).toBe(3)
  })
})

describe('planRefuel at another fuel step', () => {
  const all: Extract[] = [...stock, { id: 33500, bar: 0, add: 5000, cap: 0, qty: 10 }]

  it('step 2 leaves a bar above 80000 alone', () => {
    for (const value of [140000, 100000, 80001])
      expect(planRefuel([{ kind: 0, value }], all, everyBarAt(2)).passes).toEqual([])
  })

  it('step 2 fills a bar at 80000 to 140000 with the 140k-capped items only', () => {
    const plan = planRefuel([{ kind: 0, value: 80000 }], all, everyBarAt(2))
    expect(plan.passes).toEqual([
      [
        { id: 33399, qty: 5 },
        { id: 33378, qty: 2 }
      ]
    ])
    expect(plan.expect[0]).toBe(140000)
    expect(plan.short).toEqual({})
  })

  it('step 1 fills a bar at 40000 to 80000 with the 80k-capped items only', () => {
    expect(planRefuel([{ kind: 0, value: 40001 }], all, everyBarAt(1)).passes).toEqual([])
    const plan = planRefuel([{ kind: 0, value: 40000 }], all, everyBarAt(1))
    expect(plan.passes).toEqual([[{ id: 33336, qty: 5 }]])
    expect(plan.expect[0]).toBe(80000)
    expect(plan.short).toEqual({})
  })

  it('step 4 fills a bar at 180000 to 200000 with uncapped items', () => {
    const plan = planRefuel([{ kind: 0, value: 180000 }], all, everyBarAt(4))
    expect(plan.passes).toEqual([[{ id: 33500, qty: 4 }]])
    expect(plan.expect[0]).toBe(200000)
    expect(plan.short).toEqual({})
  })

  it('step 4 reports the bar short when there is no uncapped item', () => {
    const plan = planRefuel([{ kind: 4, value: 176000 }], all, everyBarAt(4))
    expect(plan.passes).toEqual([[{ id: 33412, qty: 2 }]])
    expect(plan.expect[4]).toBe(180000)
    expect(plan.short[4]).toBe(20000)
  })
})

describe('planRefuel with a step for each bar', () => {
  it('refills each bar at its own level, up to its own target', () => {
    const steps = parseFuelSteps('1,2,2,2,2,3')!
    const bars = [
      { kind: 0, value: 70000 }, // above 40000: left alone, though step 2 would fill it
      { kind: 5, value: 140000 }
    ]
    const plan = planRefuel(bars, stock, steps)
    expect(plan.passes).toEqual([[{ id: 33503, qty: 4 }]])
    expect(plan.expect).toEqual({ 5: 180000 })
  })
})

describe('parseFuelSteps', () => {
  it('takes one step for every bar, or six', () => {
    expect(parseFuelSteps('2')).toEqual([2, 2, 2, 2, 2, 2])
    expect(parseFuelSteps('2,2,2,2,2,3')).toEqual([2, 2, 2, 2, 2, 3])
    expect(parseFuelSteps([1, 2, 3, 4, 1, 2])).toEqual([1, 2, 3, 4, 1, 2])
  })

  it('refuses anything else', () => {
    for (const bad of ['', '5', '2,2,2', '2,2,2,2,2,5', '2,2,2,2,2,2,2', [2], [], null, undefined])
      expect(parseFuelSteps(bad)).toBeUndefined()
  })
})

describe('parseFuelStep', () => {
  it('takes the four steps, as numbers or digits', () => {
    expect([1, 2, 3, 4].map(parseFuelStep)).toEqual([1, 2, 3, 4])
    expect(['1', '2', '3', '4'].map(parseFuelStep)).toEqual([1, 2, 3, 4])
  })

  it('refuses anything else', () => {
    for (const bad of [
      0,
      5,
      2.5,
      Number.NaN,
      '',
      '5',
      '2.5',
      ' 2',
      'abc',
      '--refuel',
      null,
      undefined,
      true,
      [2]
    ])
      expect(parseFuelStep(bad)).toBeUndefined()
  })
})
