// Autopilot: chains the engine's steps so the herd goes round without anyone starting them.
//
//   raise wave (calm → build → warm → love → done, every member withdrawn)
//     → breeding run (the planner's crosses, one at a time, until none is left)
//       → cloning run (the planner's stérile pairs, one at a time, until none is left)
//         → raise wave for what is left to ripen (the newborns, the clones, the fertile)
//           → … until the planner has nothing to cross, clone or raise.
//
// The enclos do not wait for the breeding and cloning runs: when mounts are ready to raise while
// crosses are left to make, the wave starts first, open (pipeline.ts): it stays in calm and takes in
// the newborns and clones as they come, then closes. 2026-12-22: the enclos stood empty 31 and 35 min
// between waves while 45 crosses and clonings went one by one. Not when a step is held (`overlap`
// false): then the steps go one after the other, so the held one can be checked.
//
// Breeding comes first whenever the planner has a cross the game can make: right after a wave the
// raised mounts are féconde. Cloning comes next: the parents a breeding run leaves stérile are
// what it clones back to fertile, so the following wave raises them with the newborns. A step that just did nothing (a breeding run that bred no child, a
// wave with no member) is not started again straight away, so the cycle cannot spin on it. Pure.

import { PHASE_FR, type Wave } from './pipeline.js'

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
  /** A wave may start while crosses and clonings are left to make. */
  readonly overlap?: boolean
  /** The open wave has been open too long (WAVE_OPEN_MAX_MS). */
  readonly openTooLong?: boolean
  /** What the cycle started last, and whether it achieved anything. */
  readonly last?: { readonly step: CycleStep; readonly productive: boolean }
}

export type CycleDecision =
  | { readonly kind: 'wait'; readonly why: string }
  /** `open`: a wave that goes on taking members while breeding and cloning run. */
  | { readonly kind: 'start'; readonly step: CycleStep; readonly open?: true }
  /** The open wave has all its members. */
  | { readonly kind: 'close'; readonly why: string }
  | { readonly kind: 'complete'; readonly why: string }

export function cycleNext(i: CycleInput): CycleDecision {
  const open = !!i.wave?.open && i.wave.phase === 'calm'
  if (i.wave && i.wave.phase !== 'done' && !open)
    return { kind: 'wait', why: `vague en cours : ${PHASE_FR[i.wave.phase]}` }
  if (open && i.openTooLong) return { kind: 'close', why: 'ouverte depuis trop longtemps' }
  if (i.wave && !open && !i.waveMembersOut)
    return { kind: 'wait', why: 'la vague terminée retire encore ses montures' }
  if (i.breedingOn) return { kind: 'wait', why: 'accouplements en cours' }
  if (i.cloningOn) return { kind: 'wait', why: 'clonages en cours' }
  // An open wave always has moves under way; the runs check for themselves what they must wait for.
  if (i.openCommands && !open)
    return { kind: 'wait', why: `${i.openCommands} action(s) encore en cours dans le jeu` }
  const idle = (step: CycleStep) => i.last?.step === step && !i.last.productive
  const breed = i.canBreed && !idle('breed')
  const clone = i.canClone && !idle('clone')
  if (!open && i.overlap && (breed || clone) && i.toRaise > 0 && !idle('raise'))
    return { kind: 'start', step: 'raise', open: true }
  if (breed) return { kind: 'start', step: 'breed' }
  if (clone) return { kind: 'start', step: 'clone' }
  if (open) return { kind: 'close', why: 'plus rien à accoupler ni à cloner' }
  if (i.toRaise > 0 && !idle('raise')) return { kind: 'start', step: 'raise' }
  return {
    kind: 'complete',
    why:
      i.canBreed || i.canClone || i.toRaise > 0
        ? "la dernière étape n'a rien donné : arrêt"
        : 'plus rien à accoupler, cloner ou élever'
  }
}
