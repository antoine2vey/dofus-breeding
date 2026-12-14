// Expectations: the closed loop's "done" predicates. One next-step action becomes one expectation with
// a completion check that runs against observations. Pure — the assistant planner stays the only
// source of what to do; this module only knows how to recognise that it happened.
//
// An expectation NEVER blocks: it expires, and the engine re-plans from whatever happened.

import type { NextStep } from './assistant.js'
import { type FuelKey, type LiveEvent, type LiveState } from './live.js'

export type CommandKind = 'rename' | 'move' | 'breed' | 'clone' | 'fuel' | 'focus' | 'extract'

export type Command =
  | { readonly kind: 'rename'; readonly uuid: string; readonly name: string }
  | { readonly kind: 'move'; readonly uuid: string; readonly destination: number }
  | { readonly kind: 'breed'; readonly uuidA: string; readonly uuidB: string }
  | { readonly kind: 'clone'; readonly uuidKeep: string; readonly uuidConsumed: string }
  | {
      readonly kind: 'fuel'
      readonly enclosId: number
      readonly bar: FuelKey
      readonly target: number
    }
  | { readonly kind: 'focus'; readonly enclosId: number; readonly bars: ReadonlyArray<FuelKey> }
  | { readonly kind: 'extract'; readonly uuid: string }

export interface Expectation {
  /** Stable id so the UI/agent can reference one step without re-deriving it. */
  readonly id: string
  readonly command: Command
  /** Human instruction (French, in-game vocabulary). */
  readonly label: string
  readonly expiresAt: number
  /** True the moment the observed events prove the action happened. */
  readonly check: (event: LiveEvent, state: LiveState) => boolean
  /** Commands are destructive / need a fresh look right before sending. */
  readonly precheck: boolean
}

/** Upper bounds before an expectation is considered stale (ms). Generous: the player is a human. */
export const TTL: Readonly<Record<CommandKind, number>> = {
  rename: 10 * 60_000,
  move: 10 * 60_000,
  breed: 5 * 60_000,
  clone: 5 * 60_000,
  fuel: 20 * 60_000,
  focus: 20 * 60_000,
  extract: 15 * 60_000
}

/** Commands that mutate irreversibly and therefore must re-check state immediately before sending. */
export const DESTRUCTIVE: ReadonlyArray<CommandKind> = ['breed', 'clone', 'extract']

const uuidOf = (state: LiveState, id: number): string | undefined =>
  state.mounts.find((m) => m.id === id)?.gameUuid ?? undefined

const mountByUuid = (state: LiveState, uuid: string) =>
  state.mounts.find((m) => m.gameUuid === uuid)

const observed = (event: LiveEvent): ReadonlyArray<{ uuid: string; name: string }> => {
  if (event.kind === 'snapshot') return event.mounts
  if (event.kind === 'tick') return [event.mount]
  return []
}

export interface ExpectationContext {
  readonly now: number
  /** Destination encoding for the étable. */
  readonly stableDestination: number
  /** Enclos game index for an app enclos id. */
  readonly gameIdOf: (enclosId: number) => string | undefined
}

/**
 * Turn a next step into expectations. Steps whose participants have no game UUID yet are skipped
 * (nothing to command), and returned separately so the UI can show "link this mount first".
 */
export function expectationsFor(
  plan: NextStep,
  state: LiveState,
  species: string,
  ctx: ExpectationContext
): { expectations: Expectation[]; unlinkable: number[] } {
  void species
  const out: Expectation[] = []
  const unlinkable: number[] = []
  const exp = (command: Command, label: string): Expectation => ({
    id: `${command.kind}:${JSON.stringify(command)}`,
    command,
    label,
    expiresAt: ctx.now + TTL[command.kind],
    precheck: DESTRUCTIVE.includes(command.kind),
    check: checker(command)
  })

  for (const r of plan.raise) {
    for (const id of r.mountIds) {
      const uuid = uuidOf(state, id)
      const dest = ctx.gameIdOf(r.enclosId)
      if (!uuid || !dest) {
        unlinkable.push(id)
        continue
      }
      out.push(
        exp(
          { kind: 'move', uuid, destination: Number(dest) },
          `Place la monture #${id} dans ${r.enclosName}`
        )
      )
    }
  }

  for (const b of plan.breed) {
    const a = uuidOf(state, b.aId)
    const bb = uuidOf(state, b.bId)
    if (!a || !bb) {
      unlinkable.push(b.aId, b.bId)
      continue
    }
    const aHere = state.mounts.find((m) => m.id === b.aId)?.enclosId ?? null
    const bHere = state.mounts.find((m) => m.id === b.bId)?.enclosId ?? null
    if (aHere === null || bHere === null || aHere !== bHere) {
      // Pairing is a move step: use whichever parent is already in a pen, else the first raise pen.
      const target = aHere ?? bHere ?? plan.raise[0]?.enclosId ?? null
      const dest = target === null ? undefined : ctx.gameIdOf(target)
      if (dest) {
        if (aHere !== target)
          out.push(
            exp(
              { kind: 'move', uuid: a, destination: Number(dest) },
              'Amène un parent dans l’enclos'
            )
          )
        if (bHere !== target)
          out.push(
            exp(
              { kind: 'move', uuid: bb, destination: Number(dest) },
              'Amène l’autre parent dans l’enclos'
            )
          )
      }
    }
    out.push(exp({ kind: 'breed', uuidA: a, uuidB: bb }, 'Croise les deux parents fécondes'))
  }

  for (const c of plan.clone) {
    const keep = uuidOf(state, c.aId)
    const gone = uuidOf(state, c.bId)
    if (!keep || !gone) {
      unlinkable.push(c.aId, c.bId)
      continue
    }
    out.push(
      exp(
        { kind: 'clone', uuidKeep: keep, uuidConsumed: gone },
        `Clone en gardant la monture #${c.aId}`
      )
    )
  }

  for (const need of plan.capture) {
    // Capture has no automation step (no game uuid yet) — surfaced as a note by the UI.
    void need
  }

  return { expectations: out, unlinkable }
}

function checker(command: Command): (event: LiveEvent, state: LiveState) => boolean {
  switch (command.kind) {
    case 'rename':
      return (event) =>
        observed(event).some((m) => m.uuid === command.uuid && m.name === command.name)

    case 'move':
      return (event) =>
        event.kind === 'moved' &&
        event.uuid === command.uuid &&
        event.destination === command.destination

    case 'breed':
      return (event, state) => {
        // A UUID that was unknown before appearing in a full snapshot proves a birth (or a newly
        // owned mount). Both parents going sterile is confirmed by the same reconcile pass.
        if (event.kind !== 'snapshot') return false
        const known = new Set(state.mounts.map((m) => m.gameUuid))
        return event.mounts.some((m) => !known.has(m.uuid))
      }

    case 'clone':
      return (event) => {
        if (event.kind !== 'snapshot') return false
        const uuids = new Set(event.mounts.map((m) => m.uuid))
        return !uuids.has(command.uuidConsumed) && uuids.has(command.uuidKeep)
      }

    case 'extract':
      return (event) =>
        event.kind === 'snapshot' && !event.mounts.some((m) => m.uuid === command.uuid)

    case 'fuel':
      return (event, state) => {
        if (event.kind !== 'tick' && event.kind !== 'fuel') return false
        const enclos = state.enclos.find((e) => e.id === command.enclosId)
        if (!enclos?.gameId) return false
        if (event.enclosIndex === undefined || String(event.enclosIndex) !== enclos.gameId)
          return false
        const bar = event.bars.find((b) => b.kind === KIND_OF[command.bar])
        return bar !== undefined && bar.value >= command.target
      }

    case 'focus':
      return (event, state) => {
        if (event.kind !== 'tick' && event.kind !== 'fuel') return false
        const enclos = state.enclos.find((e) => e.id === command.enclosId)
        if (!enclos?.gameId) return false
        if (event.enclosIndex === undefined || String(event.enclosIndex) !== enclos.gameId)
          return false
        const checked = new Set(
          event.checked.map((p) => event.bars.find((b) => b.position === p)?.kind)
        )
        return command.bars.every((b) => checked.has(KIND_OF[b]))
      }
  }
}

/** Verified bar kinds only (0 = Serenity−, 5 = Serenity+); the rest default to the conventional order. */
const KIND_OF: Readonly<Record<FuelKey, number>> = {
  serenityMinus: 0,
  serenityPlus: 5,
  endurance: 2,
  maturite: 1,
  amour: 3
}

/** Drop expired expectations. */
export const liveExpectations = (all: ReadonlyArray<Expectation>, now: number): Expectation[] =>
  all.filter((e) => e.expiresAt > now)

/** Which mounts would still need a game link before their step can be sent. */
export const needsLink = (unlinkable: ReadonlyArray<number>): number[] => [...new Set(unlinkable)]

export { mountByUuid }
