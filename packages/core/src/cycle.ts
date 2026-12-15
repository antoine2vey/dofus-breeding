// Autopilot: chains the engine's steps so the herd goes round without anyone starting them.
//
//   raise wave (calm → build → warm → love → done, every member withdrawn)
//     → breeding run (the planner's crosses, one at a time, until none is left)
//       → cloning run (the planner's stérile pairs, one at a time, until none is left)
//         → raise wave for what is left to ripen (the newborns, the clones, the fertile)
//           → … until the planner has nothing to cross, clone or raise.
//
// Breeding comes first whenever the planner has a cross the game can make: right after a wave the
// raised mounts are féconde. Cloning comes next: the parents a breeding run leaves stérile are
// what it clones back to fertile, so the following wave raises them with the newborns. A step that just did nothing (a breeding run that bred no child, a
// wave with no member) is not started again straight away, so the cycle cannot spin on it. Pure.

import type { Wave } from './pipeline.js'

export type CycleStep = 'breed' | 'clone' | 'raise'

export interface CycleInput {
  readonly wave: Wave | null
  /** Every member of the wave is back in the étable (or gone). */
  readonly waveMembersOut: boolean
  readonly breedingOn: boolean
  readonly cloningOn: boolean
  /** Game commands not yet confirmed, of any kind. */
  readonly openCommands: number
  /** The planner has a cross the game can make now (pickBreed found a pair, or parents to fetch). */
  readonly canBreed: boolean
  /** The planner has a cloning the game can make now (pickClone found a pair, or rides to fetch). */
  readonly canClone: boolean
  /** Mounts the planner wants raised. */
  readonly toRaise: number
  /** What the cycle started last, and whether it achieved anything. */
  readonly last?: { readonly step: CycleStep; readonly productive: boolean }
}

export type CycleDecision =
  | { readonly kind: 'wait'; readonly why: string }
  | { readonly kind: 'start'; readonly step: CycleStep }
  | { readonly kind: 'complete'; readonly why: string }

export function cycleNext(i: CycleInput): CycleDecision {
  if (i.wave && i.wave.phase !== 'done') return { kind: 'wait', why: `raising wave in ${i.wave.phase}` }
  if (i.wave && !i.waveMembersOut) return { kind: 'wait', why: 'the finished wave is still withdrawing its mounts' }
  if (i.breedingOn) return { kind: 'wait', why: 'breeding run in progress' }
  if (i.cloningOn) return { kind: 'wait', why: 'cloning run in progress' }
  if (i.openCommands) return { kind: 'wait', why: `${i.openCommands} game command(s) still running` }
  const idle = (step: CycleStep) => i.last?.step === step && !i.last.productive
  if (i.canBreed && !idle('breed')) return { kind: 'start', step: 'breed' }
  if (i.canClone && !idle('clone')) return { kind: 'start', step: 'clone' }
  if (i.toRaise > 0 && !idle('raise')) return { kind: 'start', step: 'raise' }
  return {
    kind: 'complete',
    why:
      i.canBreed || i.canClone || i.toRaise > 0
        ? 'the last step achieved nothing: stopping'
        : 'nothing left to cross, clone or raise'
  }
}
