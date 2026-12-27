import {
  type BreedAction,
  optimakinaAsk,
  optimakinaServes,
  optimakinaStacks,
  parseOptimakinaAsk,
  worthOptimakina
} from '@dd/core'
import { describe, expect, it } from 'vitest'

let n = 0
/** A cross aimed at `intended` (generation `gen`), which tops the odds unless `top` says otherwise. */
const cross = (gen: number, over: Partial<BreedAction> = {}): BreedAction => {
  const id = ++n
  return {
    aId: id * 2,
    bId: id * 2 + 1,
    aLabel: 'a',
    bLabel: 'b',
    targetGen: gen,
    top: [
      { race: `aim${id}`, prob: 0.42, gen },
      { race: 'parent', prob: 0.3, gen: gen - 1 }
    ],
    intended: `aim${id}`,
    score: 1,
    rationale: '',
    ...over
  }
}

describe('optimakina — which cross asks for one', () => {
  it('a cross aimed at its best target-generation outcome is worth one', () => {
    expect(worthOptimakina(cross(8))).toBe(true)
  })

  it('a fallback cross is not: its aim is below the top outcome, or of another generation', () => {
    const longshot = cross(8, {
      top: [
        { race: 'other', prob: 0.5, gen: 8 },
        { race: 'aim', prob: 0.12, gen: 8 }
      ],
      intended: 'aim'
    })
    const below = cross(8, { top: [{ race: 'aim', prob: 0.4, gen: 6 }], intended: 'aim' })
    const unlisted = cross(8, { intended: 'not in the table' })
    for (const br of [longshot, below, unlisted]) {
      expect(worthOptimakina(br)).toBe(false)
      expect(optimakinaAsk([br], br, {})).toBe(false)
    }
  })

  it('two colours tied at the top are both worth one', () => {
    const tie = cross(4, {
      top: [
        { race: 'x', prob: 0.35, gen: 4 },
        { race: 'y', prob: 0.35, gen: 4 }
      ],
      intended: 'y'
    })
    expect(worthOptimakina(tie)).toBe(true)
  })

  it('what is served first: higher crosses of the run, then the same generation ranked before', () => {
    const g3a = cross(3)
    const g7 = cross(7)
    const g3b = cross(3)
    const g5 = cross(5)
    const run = [g3a, g7, g3b, g5]
    expect(optimakinaAsk(run, g7, {})).toEqual({ targetGen: 7, ahead: [] })
    expect(optimakinaAsk(run, g5, {})).toEqual({ targetGen: 5, ahead: [7] })
    expect(optimakinaAsk(run, g3a, {})).toEqual({ targetGen: 3, ahead: [7, 5] })
    expect(optimakinaAsk(run, g3b, {})).toEqual({ targetGen: 3, ahead: [7, 5, 3] })
  })

  it('the roadmap needs of higher generations are served first too, not twice with the run', () => {
    const g5 = cross(5)
    const g7 = cross(7)
    // Generation 7: two mounts to produce, one cross planned in this run → two served first.
    // Generation 8: 1.2 mounts at two tries each → three. Generation 5 (its own) and below do not
    // count.
    expect(optimakinaAsk([g5, g7], g5, { 3: 4, 5: 3, 7: 2, 8: 1.2 })).toEqual({
      targetGen: 5,
      ahead: [8, 8, 8, 7, 7]
    })
  })

  it('each mount still owed at generation 8 or higher reserves two', () => {
    // 2026-12-20: 9 gen-10 colours left → 18 gen-10 Optimakinas owed before a gen-9 cross.
    const g9 = cross(9)
    expect(optimakinaAsk([g9], g9, { 10: 9 })).toEqual({
      targetGen: 9,
      ahead: Array<number>(18).fill(10)
    })
  })

  it('a fallback cross of the run is not served before the others', () => {
    const g5 = cross(5)
    const fallback = cross(7, { intended: 'not in the table' })
    expect(optimakinaAsk([fallback, g5], g5, {})).toEqual({ targetGen: 5, ahead: [] })
  })

  it('a pick that is not in the list gets none', () => {
    expect(optimakinaAsk([cross(5)], { aId: 998, bId: 999 }, {})).toBe(false)
  })
})

describe('optimakina — which stack the stock leaves', () => {
  const stock = (...s: Array<[number | null, number]>) =>
    s.map(([gen, qty], id) => ({ id, gen, qty }))

  it('only a stack of the target generation or higher serves, lowest first', () => {
    const s = stock([8, 2], [6, 1], [7, 3])
    expect(optimakinaStacks(s, { targetGen: 7, ahead: [] }).use.map((x) => x.gen)).toEqual([7, 8])
    expect(optimakinaStacks(s, { targetGen: 2, ahead: [] }).use.map((x) => x.gen)).toEqual([
      6, 7, 8
    ])
    expect(optimakinaStacks(stock([7, 5]), { targetGen: 8, ahead: [] })).toEqual({
      use: [],
      why: 'none of this generation'
    })
  })

  it('what is owed to higher crosses is kept', () => {
    // Five generation-7 Optimakinas: two owed to generation 7, three to generation 5.
    const s = stock([7, 5])
    expect(optimakinaStacks(s, { targetGen: 5, ahead: [7, 7] }).use).toHaveLength(1)
    expect(optimakinaStacks(s, { targetGen: 5, ahead: [7, 7, 5, 5] }).use).toHaveLength(1)
    expect(optimakinaStacks(s, { targetGen: 3, ahead: [7, 7, 5, 5, 5] })).toEqual({
      use: [],
      why: 'kept for higher generations'
    })
  })

  it('a need no stack can serve takes nothing from the stock', () => {
    // The generation-10 needs cannot use generation-7 Optimakinas: a generation-6 cross gets one.
    const s = stock([7, 2])
    expect(optimakinaStacks(s, { targetGen: 6, ahead: [10, 10, 10, 9] }).use).toHaveLength(1)
  })

  it('each need ahead takes the lowest stack that serves it', () => {
    // One generation-8 and one generation-7: the generation-7 need takes the 7, so a generation-5
    // cross still finds the 8.
    const s = stock([8, 1], [7, 1])
    expect(optimakinaStacks(s, { targetGen: 5, ahead: [7] }).use.map((x) => x.gen)).toEqual([8])
    expect(optimakinaStacks(s, { targetGen: 5, ahead: [8, 7] })).toEqual({
      use: [],
      why: 'kept for higher generations'
    })
  })

  it('a stack of unknown generation is tried last and empty stacks never', () => {
    const s = stock([null, 1], [7, 0], [8, 1])
    expect(optimakinaStacks(s, { targetGen: 8, ahead: [] }).use.map((x) => x.gen)).toEqual([
      8,
      null
    ])
  })
})

describe('optimakina — gen 9 and 10 stacks next to gen 7 and 8', () => {
  // The stock after the 2026-12-19 14:23 run plus bought gen 9 and gen 10 Optimakinas, and the
  // asks that run sent (gen 10: nothing ahead; gen 9: the 18 gen-10 mounts still owed; gen 8: 28).
  const stock = () => [
    { id: 33438, gen: 7, qty: 4 },
    { id: 33459, gen: 8, qty: 41 },
    { id: 9, gen: 9, qty: 10 },
    { id: 10, gen: 10, qty: 20 }
  ]
  const gen10 = Array<number>(18).fill(10)

  it('a gen-10 cross takes a gen-10 one', () => {
    expect(optimakinaStacks(stock(), { targetGen: 10, ahead: [] }).use.map((s) => s.gen)).toEqual([
      10
    ])
  })

  it('a gen-9 cross takes a gen-9 one, the gen-10 ones staying for gen 10', () => {
    expect(optimakinaStacks(stock(), { targetGen: 9, ahead: gen10 }).use.map((s) => s.gen)).toEqual(
      [9, 10]
    )
  })

  it('gen 8 and lower crosses keep to the gen 7 and 8 stacks', () => {
    const g8 = optimakinaStacks(stock(), {
      targetGen: 8,
      ahead: [...gen10, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9]
    })
    expect(g8.use[0]!.gen).toBe(8)
    const g5 = optimakinaStacks(stock(), {
      targetGen: 5,
      ahead: [...gen10, 9, 9, 9, 9, 9, 8, 8, 8, 7, 7]
    })
    expect(g5.use[0]!.gen).toBe(7)
  })

  it('a gen-9 cross gets none once the gen-9 stack is gone and gen 10 is all owed', () => {
    const s = stock().map((x) =>
      x.gen === 9 ? { ...x, qty: 0 } : x.gen === 10 ? { ...x, qty: 18 } : x
    )
    expect(optimakinaStacks(s, { targetGen: 9, ahead: gen10 })).toEqual({
      use: [],
      why: 'kept for higher generations'
    })
  })
})

describe('optimakina — gen 9 and 10 stay at the top of the tree', () => {
  // The stock at the 2026-12-20 10:43 run, which put a gen-9 on a gen-5 cross and a gen-10 on a
  // gen-4 cross.
  const stock = () => [
    { id: 33459, gen: 8, qty: 15 },
    { id: 33478, gen: 9, qty: 10 },
    { id: 33496, gen: 10, qty: 13 }
  ]

  it('a stack of generation 9 or 10 serves its own generation and the one below only', () => {
    expect(optimakinaServes(10, 10)).toBe(true)
    expect(optimakinaServes(10, 9)).toBe(true)
    expect(optimakinaServes(10, 8)).toBe(false)
    expect(optimakinaServes(9, 8)).toBe(true)
    expect(optimakinaServes(9, 5)).toBe(false)
    expect(optimakinaServes(8, 2)).toBe(true)
    expect(optimakinaServes(7, 8)).toBe(false)
    expect(optimakinaServes(null, 2)).toBe(true)
  })

  it('a gen-4 or gen-5 cross takes a gen-8 one, never a gen 9 or 10', () => {
    for (const targetGen of [4, 5])
      expect(optimakinaStacks(stock(), { targetGen, ahead: [] }).use.map((s) => s.gen)).toEqual([8])
  })

  it('with the gen-8 stack gone, a low cross gets none: the top tiers are kept', () => {
    const s = stock().filter((x) => x.gen !== 8)
    expect(optimakinaStacks(s, { targetGen: 5, ahead: [] })).toEqual({
      use: [],
      why: 'kept for higher generations'
    })
  })

  it('a gen-8 cross may take a gen-9 one once gen 10 is served, never a gen-10 one', () => {
    const s = stock().filter((x) => x.gen !== 8)
    const ask = { targetGen: 8, ahead: Array<number>(18).fill(10) }
    expect(optimakinaStacks(s, ask).use.map((x) => x.gen)).toEqual([9])
    expect(
      optimakinaStacks(
        s.filter((x) => x.gen !== 9),
        { targetGen: 8, ahead: [] }
      )
    ).toEqual({
      use: [],
      why: 'kept for higher generations'
    })
  })
})

describe('optimakina — the ask in a command payload', () => {
  it('round-trips through JSON', () => {
    const ask = { targetGen: 8, ahead: [10, 9] }
    expect(parseOptimakinaAsk(JSON.parse(JSON.stringify(ask)))).toEqual(ask)
    expect(parseOptimakinaAsk(false)).toBe(false)
  })

  it('anything else is no ask (an older backend)', () => {
    for (const raw of [
      undefined,
      null,
      true,
      'yes',
      { targetGen: '8', ahead: [] },
      { targetGen: 8 },
      { targetGen: 8, ahead: ['x'] }
    ])
      expect(parseOptimakinaAsk(raw)).toBeUndefined()
  })
})
