// Optimakina allocation: which crosses get one. Pure.
//
// An Optimakina adds 20% to a cross's target generation, and one of generation N only works on a
// target of generation N or lower. They are scarce, and a miss costs the most at the top of the
// tree (two parents that each took several waves to breed), so the stock goes to the highest
// target generation first:
//   - the backend, which knows the plan, says what is served before a cross (`optimakinaAsk`):
//     this run's crosses aimed higher, the colours of higher generations the roadmap still has to
//     produce, and the crosses of the same generation ranked before it;
//   - the companion, which reads the stock when the cross is made, serves those first on paper and
//     equips one only if a stack is left for this cross (`optimakinaStacks`).
// A cross whose aimed colour is not its best outcome of the target generation (the stalled-herd
// fallback) never gets one: the bonus would go to the other colours.
//
// The top-tier stacks are kept for the top of the tree. One of generation 9 or 10 (above
// OPTIMAKINA_WIDE_GEN) serves only a cross at most one generation below it: 2026-12-19/20 runs
// spent them on generation 2-5 crosses, where a miss costs one cheap cross, while the
// generation-10 colours still to breed need one each try. And each mount the roadmap still owes at
// generation 8 or higher reserves OPTIMAKINA_RESERVE_PER_MOUNT of them, the expected tries for one
// hit there (about 0.5 a cross with the bonus), not just one.

import type { BreedAction } from './recommend.js'

/** Stacks up to this generation serve any lower cross; higher ones only the generation below. */
export const OPTIMAKINA_WIDE_GEN = 8
/** From this generation, each mount still owed reserves several Optimakinas. */
export const OPTIMAKINA_RESERVE_FROM_GEN = 8
export const OPTIMAKINA_RESERVE_PER_MOUNT = 2

/** Whether a stack of generation `stackGen` (null = unknown) may go on a cross aimed at `target`. */
export const optimakinaServes = (stackGen: number | null, target: number): boolean =>
  stackGen === null ||
  (stackGen >= target && (stackGen <= OPTIMAKINA_WIDE_GEN || target >= stackGen - 1))

export interface OptimakinaAsk {
  /** The cross's target generation: a stack must be of this generation or higher. */
  readonly targetGen: number
  /** The target generations served before this cross, highest first. */
  readonly ahead: ReadonlyArray<number>
}

/** A cross worth an Optimakina: its aimed colour is of the target generation and tops the odds. */
export const worthOptimakina = (br: BreedAction): boolean => {
  const aim = br.top.find((o) => o.race === br.intended)
  const best = br.top.reduce((p, o) => Math.max(p, o.prob), 0)
  return !!aim && aim.gen === br.targetGen && aim.prob >= best - 1e-9
}

/**
 * What the picked cross asks of the Optimakina stock, or false when it gets none whatever the
 * stock. `breeds`: the run's crosses still to make, best first, the pick among them. `needByGen`:
 * how many mounts of each generation the roadmap still has to produce (each takes at least one
 * cross of that target generation, OPTIMAKINA_RESERVE_PER_MOUNT from OPTIMAKINA_RESERVE_FROM_GEN).
 */
export function optimakinaAsk(
  breeds: ReadonlyArray<BreedAction>,
  pick: { readonly aId: number; readonly bId: number },
  needByGen: Readonly<Record<number, number>>
): OptimakinaAsk | false {
  const at = breeds.findIndex((b) => b.aId === pick.aId && b.bId === pick.bId)
  const mine = breeds[at]
  if (!mine || !worthOptimakina(mine)) return false
  const planned: Record<number, number> = {}
  let sameBefore = 0
  for (const [i, b] of breeds.entries()) {
    if (i === at || !worthOptimakina(b)) continue
    if (b.targetGen > mine.targetGen) planned[b.targetGen] = (planned[b.targetGen] ?? 0) + 1
    else if (b.targetGen === mine.targetGen && i < at) sameBefore++
  }
  const gens = new Set([...Object.keys(planned), ...Object.keys(needByGen)].map(Number))
  const ahead: number[] = []
  for (const g of [...gens].filter((x) => x > mine.targetGen).sort((x, y) => y - x)) {
    const per = g >= OPTIMAKINA_RESERVE_FROM_GEN ? OPTIMAKINA_RESERVE_PER_MOUNT : 1
    const n = Math.max(planned[g] ?? 0, Math.ceil((needByGen[g] ?? 0) * per))
    for (let k = 0; k < n; k++) ahead.push(g)
  }
  for (let k = 0; k < sameBefore; k++) ahead.push(mine.targetGen)
  return { targetGen: mine.targetGen, ahead }
}

/** The ask as it comes back from a command payload (JSON), or undefined when it is not one. */
export const parseOptimakinaAsk = (raw: unknown): OptimakinaAsk | false | undefined => {
  if (raw === false) return false
  if (typeof raw !== 'object' || raw === null) return undefined
  const { targetGen, ahead } = raw as { targetGen?: unknown; ahead?: unknown }
  if (
    typeof targetGen !== 'number' ||
    !Array.isArray(ahead) ||
    ahead.some((g) => typeof g !== 'number')
  )
    return undefined
  return { targetGen, ahead: ahead as number[] }
}

export interface OptimakinaStock {
  /** The generation the stack carries (it serves targets up to it); null = unknown, tried last. */
  readonly gen: number | null
  readonly qty: number
}

/**
 * The stacks to try for a cross, lowest generation first, once everything ahead of it has been
 * served from the stock (each from the lowest stack that can serve it, `optimakinaServes`). Empty with `why` when the
 * cross gets none.
 */
export function optimakinaStacks<T extends OptimakinaStock>(
  stacks: ReadonlyArray<T>,
  ask: OptimakinaAsk
): {
  readonly use: ReadonlyArray<T>
  readonly why?: 'none of this generation' | 'kept for higher generations'
} {
  const genOf = (s: T) => s.gen ?? Number.POSITIVE_INFINITY
  const sorted = [...stacks].filter((s) => s.qty > 0).sort((a, b) => genOf(a) - genOf(b))
  const serves = sorted.filter((s) => optimakinaServes(s.gen, ask.targetGen))
  if (!serves.length)
    return {
      use: [],
      why: sorted.some((s) => genOf(s) >= ask.targetGen)
        ? 'kept for higher generations'
        : 'none of this generation'
    }
  const left = new Map(sorted.map((s) => [s, s.qty]))
  for (const g of [...ask.ahead].sort((a, b) => b - a)) {
    const s = sorted.find((x) => optimakinaServes(x.gen, g) && left.get(x)! > 0)
    if (s) left.set(s, left.get(s)! - 1)
  }
  const use = serves.filter((s) => left.get(s)! > 0)
  return use.length ? { use } : { use, why: 'kept for higher generations' }
}
