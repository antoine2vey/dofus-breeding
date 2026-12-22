// Refuelling a paddock's bars with extracts — pure planning, no IO.
//
// Facts read from the client (2026-12-15):
// - Bars hold 0..200000; extracts are items of type 326 whose one effect (EffectInstancePaddockGauge)
//   names the bar (actionId 3810 + 2 × bridge bar kind: 3810 Slapper … 3820 Feeder), adds
//   `gaugeValue` per item and never fills past its `cap` (80000, 140000 or 180000; 0 = uncapped).
// - The server consumes only what a bar can take: a last item that overshoots is spent partly
//   (ConsumptionResult.partialUsed), an item already at or over its cap is not spent at all.
// So: fill each bar tier by tier, cheapest cap first — an item capped at 140000 brings a bar to
// 140000, only then do the scarcer 180000 ones take it further. Items of one pass share a cap per
// bar, which is why each pass is applied on its own.

export const BAR_MAX = 200000

export type FuelStep = 1 | 2 | 3 | 4

/**
 * The game's four fuel steps (PaddockGaugesData): a bar holding `to` or less drains `rate` per 10 s
 * tick, and gives the mounts as many points. To run at a step, a bar is topped up to `to` once it
 * has drained to `at` or below. Fuel per point is the same at every step; the lower ones are slower
 * and take the extracts with a lower cap. Step 1 refills at 40000: a bar at 0 stops.
 */
export const FUEL_STEPS: Readonly<
  Record<
    FuelStep,
    { readonly step: FuelStep; readonly at: number; readonly to: number; readonly rate: number }
  >
> = {
  1: { step: 1, at: 40000, to: 80000, rate: 10 },
  2: { step: 2, at: 80000, to: 140000, rate: 20 },
  3: { step: 3, at: 140000, to: 180000, rate: 30 },
  4: { step: 4, at: 180000, to: BAR_MAX, rate: 40 }
}
export const DEFAULT_FUEL_STEP: FuelStep = 3

/** A step from outside (command line, form field): the number or its digit, nothing else. */
export const parseFuelStep = (x: unknown): FuelStep | undefined =>
  Object.values(FUEL_STEPS).find((s) => s.step === x || String(s.step) === x)?.step

/** Bridge bar kind (PaddockGauge enum − 1) an extract's action fills; undefined if not a bar. */
export const barOfAction = (action: number): number | undefined =>
  action >= 3810 && action <= 3820 && action % 2 === 0 ? (action - 3810) / 2 : undefined

export interface Extract {
  /** Item template id (what the fill request names through the stack's uid). */
  readonly id: number
  readonly bar: number
  /** Added per item. */
  readonly add: number
  /** Fills no further than this (0 = up to BAR_MAX). */
  readonly cap: number
  /** In the inventory. */
  readonly qty: number
}

export interface RefuelPlan {
  /** One fill per pass, cheapest cap first; each lists item id → quantity. */
  readonly passes: ReadonlyArray<ReadonlyArray<{ readonly id: number; readonly qty: number }>>
  /** Expected value of each planned bar once every pass has landed. */
  readonly expect: Readonly<Record<number, number>>
  /** Bars that will fall short of the step's `to` for want of extracts, by how much. */
  readonly short: Readonly<Record<number, number>>
}

const capOf = (e: Extract) => (e.cap > 0 ? e.cap : BAR_MAX)

/**
 * Plan the fills that bring every bar at or below the step's `at` back to its `to`. Within a tier,
 * the biggest items go first and the rest is covered by the smallest item that still covers it, so
 * the overshoot (spent partly) stays small. When a tier runs out, the next one covers for it, above
 * the step too. Stock is shared across bars and passes and never overspent.
 */
export function planRefuel(
  bars: ReadonlyArray<{ readonly kind: number; readonly value: number }>,
  stock: ReadonlyArray<Extract>,
  step: FuelStep = DEFAULT_FUEL_STEP
): RefuelPlan {
  const { at, to } = FUEL_STEPS[step]
  const left = new Map(stock.map((e) => [e, e.qty]))
  const caps = [...new Set(stock.map(capOf))].sort((a, b) => a - b)
  const passes = caps.map(() => new Map<number, number>())
  const expect: Record<number, number> = {}
  const short: Record<number, number> = {}
  const take = (pass: Map<number, number>, e: Extract, n: number) => {
    left.set(e, (left.get(e) ?? 0) - n)
    pass.set(e.id, (pass.get(e.id) ?? 0) + n)
  }
  for (const { kind, value } of bars) {
    if (value > at) continue
    let v = value
    caps.forEach((cap, i) => {
      const goal = Math.min(cap, to)
      if (v >= goal) return
      const tier = stock
        .filter((e) => e.bar === kind && capOf(e) === cap && e.add > 0)
        .sort((a, b) => b.add - a.add)
      let need = goal - v
      for (const e of tier) {
        const n = Math.min(left.get(e) ?? 0, Math.floor(need / e.add))
        if (n > 0) {
          take(passes[i]!, e, n)
          need -= n * e.add
        }
      }
      if (need > 0) {
        const cover =
          [...tier].reverse().find((e) => (left.get(e) ?? 0) > 0 && e.add >= need) ??
          tier.find((e) => (left.get(e) ?? 0) > 0)
        if (cover) {
          take(passes[i]!, cover, 1)
          need -= cover.add
        }
      }
      v = goal - Math.max(0, need)
    })
    expect[kind] = v
    if (v < to) short[kind] = to - v
  }
  return {
    passes: passes.map((p) => [...p].map(([id, qty]) => ({ id, qty }))).filter((p) => p.length > 0),
    expect,
    short
  }
}
