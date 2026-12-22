// Autopilot: chains the engine's steps so the herd goes round without anyone starting them.
//
//   raise (each enclos: calm → build → warm → love → done, its mounts withdrawn)
//     → breeding run (the planner's crosses, until none is left)
//       → cloning run (the planner's stérile pairs, until none is left)
//         → raise what is left to ripen (the newborns, the clones, the fertile)
//           → … until the planner has nothing to cross, clone or raise.
//
// With `overlap` the enclos never wait for the runs, nor the runs for the enclos: an enclos that
// finishes takes the next mounts to raise at once (pipeline.ts, waveFill) while its féconde mounts
// are crossed. 2026-12-22: the enclos stood empty 31 and 35 min between waves while 45 crosses and
// clonings went one by one. Not when a step is held: then a wave takes no new mounts, ends when all
// its enclos are done, and the steps go one after the other, so the held one can be checked.
//
// Breeding comes first whenever the planner has a cross the game can make: the mounts just raised
// are féconde. Cloning comes next: the parents a breeding run leaves stérile are what it clones back
// to fertile. A step that just did nothing (a breeding run that bred no child, a wave with no
// member) is not started again straight away, so the cycle cannot spin on it. Pure.

import { ENCLOS_SLOTS, PHASE_FR, type Wave } from './pipeline.js'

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
  /** The enclos go on beside the breeding and cloning runs. */
  readonly overlap?: boolean
  /** What the cycle started last, and whether it achieved anything. */
  readonly last?: { readonly step: CycleStep; readonly productive: boolean }
}

export type CycleDecision =
  | { readonly kind: 'wait'; readonly why: string }
  | { readonly kind: 'start'; readonly step: CycleStep }
  | { readonly kind: 'complete'; readonly why: string }

export function cycleNext(i: CycleInput): CycleDecision {
  const raising = !!i.wave && i.wave.phase !== 'done'
  const inPhase = () => `vague en cours : ${PHASE_FR[i.wave!.phase]}`
  if (raising && !i.overlap) return { kind: 'wait', why: inPhase() }
  if (i.wave && !raising && !i.waveMembersOut)
    return { kind: 'wait', why: 'la vague terminée retire encore ses montures' }
  const idle = (step: CycleStep) => i.last?.step === step && !i.last.productive
  const raise = !raising && i.toRaise > 0 && !idle('raise')
  // Fewer than an enclos full: the runs first, they bring more.
  if (i.overlap && raise && i.toRaise >= ENCLOS_SLOTS) return { kind: 'start', step: 'raise' }
  if (i.breedingOn) return { kind: 'wait', why: 'accouplements en cours' }
  if (i.cloningOn) return { kind: 'wait', why: 'clonages en cours' }
  // Beside the enclos there are always moves under way: the runs check for themselves what they must
  // wait for.
  if (i.openCommands && !raising)
    return { kind: 'wait', why: `${i.openCommands} action(s) encore en cours dans le jeu` }
  if (i.canBreed && !idle('breed')) return { kind: 'start', step: 'breed' }
  if (i.canClone && !idle('clone')) return { kind: 'start', step: 'clone' }
  if (raising) return { kind: 'wait', why: inPhase() }
  if (raise) return { kind: 'start', step: 'raise' }
  return {
    kind: 'complete',
    why:
      i.canBreed || i.canClone || i.toRaise > 0
        ? "la dernière étape n'a rien donné : arrêt"
        : 'plus rien à accoupler, cloner ou élever'
  }
}
