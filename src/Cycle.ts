// Backend side of the autopilot (packages/core/src/cycle.ts): on every bridge read, after the wave
// and the breeding and cloning runs have taken their step, decide whether the next step starts — a
// breeding run once raised mounts are out (amour and XP full), a cloning run once no cross is left, a
// raising wave — and start it. Stored in the database, so a backend restart resumes it.

import { type CycleStep, cycleNext, refusedAfter, type Species, type StepOutcome } from '@dd/core'
import { Effect } from 'effect'
import { breedingStatus, planNow, startBreeding } from './Breeding.js'
import { cloningStatus, startCloning } from './Cloning.js'
import { startWave } from './Pipeline.js'
import { Repo } from './Repo.js'

export interface CycleState {
  readonly on: boolean
  readonly startedAt: number
  readonly message: string
  readonly last?: StepOutcome & { readonly at: number }
  /** The steps refused since one last achieved something. */
  readonly refused?: ReadonlyArray<CycleStep>
  /** Every step it could start is one of those: it waits for an enclos to give more to do. */
  readonly blocked?: boolean
  /** Steps started so far, for the app. */
  readonly rounds: number
  /** Nothing left to cross, clone or raise: it starts again by itself once the herd offers a step. */
  readonly dry?: boolean
  /** The steps not to start until released: what runs keeps running (a wave, a breeding run), but a
   *  held step is not started (a breeding's parents are not withdrawn either), so it can be checked. */
  readonly holdSteps?: ReadonlyArray<CycleStep>
  /** It stopped on a problem, not because it was asked to (Alerts.ts). */
  readonly halted?: boolean
  /** Older form of holdSteps: breeding and cloning. */
  readonly hold?: boolean
}

const heldSteps = (s: CycleState): ReadonlyArray<CycleStep> =>
  s.holdSteps ?? (s.hold ? ['breed', 'clone'] : [])
const STEP_NAME: Record<CycleStep, string> = {
  breed: 'les accouplements',
  clone: 'les clonages',
  raise: 'la vague'
}

export const startCycle = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const state: CycleState = { on: true, startedAt: Date.now(), message: 'démarré', rounds: 0 }
    yield* repo.setCycle(species, state)
    return state
  })

export const stopCycle = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const prev = (yield* repo.getCycle(species)) as CycleState | null
    if (!prev) return
    const { dry: _dry, halted: _halted, blocked: _blocked, ...rest } = prev
    yield* repo.setCycle(species, { ...rest, on: false, message: 'arrêté' })
  })

/** Hold the autopilot before the given steps (none: release it). */
export const holdCycle = (species: Species, steps: ReadonlyArray<CycleStep>) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const prev = (yield* repo.getCycle(species)) as CycleState | null
    if (!prev) return null
    const { hold: _old, ...rest } = prev
    const next: CycleState = {
      ...rest,
      holdSteps: steps,
      message: steps.length
        ? `en pause avant : ${steps.map((s) => STEP_NAME[s]).join(', ')}`
        : 'reprise'
    }
    yield* repo.setCycle(species, next)
    return next
  })

export const cycleStatus = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    return (yield* repo.getCycle(species)) as CycleState | null
  })

/** Do the enclos take new mounts as they finish, beside the crosses and clonings? Only under the
 *  autopilot, and never while a step is held: then the wave ends, so that step can be checked. */
export const overlaps = (state: CycleState | null): boolean =>
  !!state?.on && heldSteps(state).length === 0

/** One autopilot decision; `openCommands`: game commands not yet confirmed. */
export const runCycle = (species: Species, openCommands: number) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const state = (yield* repo.getCycle(species)) as CycleState | null
    if (!state?.on) return null
    const wave = yield* repo.getWave(species)
    const herd = (yield* repo.herd).filter((m) => m.species === species)
    const where = new Map(herd.map((m) => [m.id, m.enclosId]))
    const waveMembersOut = !wave || wave.mountIds.every((id) => (where.get(id) ?? null) === null)
    const breeding = yield* breedingStatus(species)
    const cloning = yield* cloningStatus(species)
    // A breeding run that halted on something only a code fix can solve stops the autopilot too
    // (starting the next run at once would repeat the same mistake on every cross).
    if (
      breeding &&
      !breeding.on &&
      breeding.halted &&
      breeding.startedAt >= (state.last?.at ?? state.startedAt)
    ) {
      yield* repo.setCycle(species, {
        ...state,
        on: false,
        message: `arrêté : ${breeding.halted}`,
        halted: true
      })
      yield* Effect.logError(`cycle ${species}: stopped — ${breeding.halted}`)
      return null
    }

    // How the step started last turned out: a breeding run that bred, a wave that had members.
    let last = state.last
    if (last && last.productive === undefined) {
      if (last.step === 'breed' && breeding && !breeding.on && breeding.startedAt >= last.at)
        last = { ...last, productive: breeding.bred > 0, refused: breeding.skip.length > 0 }
      if (last.step === 'clone' && cloning && !cloning.on && cloning.startedAt >= last.at)
        last = { ...last, productive: cloning.cloned > 0, refused: cloning.skip.length > 0 }
      if (last.step === 'raise' && wave && wave.startedAt >= last.at)
        last = { ...last, productive: wave.mountIds.length > 0 }
    }
    // An enclos finished since: its féconde mounts are new crosses to make.
    const over = last && (wave?.releasedAt ?? 0) > last.at
    const refused = over ? [] : refusedAfter(state.refused ?? [], last)
    const known: CycleState = { ...state, ...(last ? { last } : {}), refused }

    const { choice, clone, toRaise } = yield* planNow(species, herd)
    const decision = cycleNext({
      wave,
      waveMembersOut,
      breedingOn: !!breeding?.on,
      cloningOn: !!cloning?.on,
      openCommands,
      canBreed: !!(choice.pick || choice.withdraw),
      canClone: !!(clone.pick || clone.withdraw),
      toRaise,
      overlap: overlaps(state),
      refused,
      ...(last && last.productive !== undefined && !over
        ? { last: { step: last.step, productive: last.productive } }
        : {})
    })

    const save = (s: CycleState) => repo.setCycle(species, s)
    if (decision.kind === 'wait') {
      // Still the same dry spell until a step can start.
      if (state.dry) return null
      const { blocked: _blocked, ...going } = known
      if (state.message !== decision.why || last !== state.last)
        yield* save({ ...going, message: decision.why })
      return null
    }
    if (decision.kind === 'dry') {
      if (state.dry) return decision
      // What the steps gave is forgotten: whatever is offered next, the herd has changed since.
      const { last: _last, refused: _refused, blocked: _blocked, ...rest } = state
      yield* save({ ...rest, dry: true, message: 'plus rien à accoupler, cloner ou élever' })
      yield* Effect.logInfo(`cycle ${species}: dry after ${state.rounds} step(s)`)
      return decision
    }
    if (decision.kind === 'stuck') {
      const why = `rien n'a abouti (${decision.steps.map((s) => STEP_NAME[s]).join(', ')})`
      if (decision.raising) {
        if (state.blocked) return null
        yield* save({
          ...known,
          blocked: true,
          message: `${why} : nouvel essai au prochain enclos`
        })
      } else {
        const { blocked: _blocked, ...rest } = known
        yield* save({ ...rest, on: false, halted: true, message: `arrêté : ${why}` })
      }
      yield* Effect.logError(`cycle ${species}: nothing came of ${decision.steps.join(', ')}`)
      return decision
    }
    const { dry: _dry, blocked: _blocked, ...awake } = known
    if (heldSteps(state).includes(decision.step)) {
      const bp = choice.pick
      const cp = clone.pick
      const withdraw = decision.step === 'breed' ? choice.withdraw : clone.withdraw
      const nameOf = new Map(herd.map((m) => [m.id, m.name]))
      const name = (id: number) => nameOf.get(id) ?? `#${id}`
      const what =
        decision.step === 'breed' && bp
          ? `${name(bp.aId)} × ${name(bp.bId)} → ${bp.intended}${bp.sex ? ` (${bp.sex === 'F' ? '♀' : '♂'})` : ''}`
          : decision.step === 'clone' && cp
            ? `${name(cp.aId)} + ${name(cp.bId)} → ${cp.color}`
            : decision.step === 'raise'
              ? `${toRaise} monture(s) à élever`
              : withdraw
                ? `ramener d'abord ${withdraw.map(name).join(', ')}`
                : '—'
      const why = `en pause avant ${STEP_NAME[decision.step]} : ${what}`
      if (state.dry || state.message !== why || last !== state.last) {
        yield* save({ ...awake, message: why })
        yield* Effect.logInfo(`cycle ${species}: ${why}`)
      }
      return null
    }
    const now = Date.now()
    if (decision.step === 'breed') {
      yield* startBreeding(species)
      yield* save({
        ...awake,
        rounds: state.rounds + 1,
        last: { step: 'breed', at: now },
        message: 'accouplements démarrés'
      })
      yield* Effect.logInfo(`cycle ${species}: starting the breeding run`)
    } else if (decision.step === 'clone') {
      yield* startCloning(species)
      yield* save({
        ...awake,
        rounds: state.rounds + 1,
        last: { step: 'clone', at: now },
        message: 'clonages démarrés'
      })
      yield* Effect.logInfo(`cycle ${species}: no cross left, starting the cloning run`)
    } else {
      const more =
        overlaps(state) && !!(choice.pick || choice.withdraw || clone.pick || clone.withdraw)
      const started = yield* startWave(species, { more })
      if (started.picked === 0) yield* repo.setWave(species, null)
      yield* save({
        ...awake,
        rounds: state.rounds + 1,
        last: { step: 'raise', at: now, ...(started.picked === 0 ? { productive: false } : {}) },
        message: `vague démarrée avec ${started.picked} monture(s)`
      })
      yield* Effect.logInfo(
        `cycle ${species}: starting a raising wave with ${started.picked} mount(s)`
      )
    }
    return decision
  })
