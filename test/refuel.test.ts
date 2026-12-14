import { barOfAction, type Extract, planRefuel } from '@dd/core'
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
