// Typed decoding. Pure: bytes in, event or null out. Anything structurally unexpected yields null so
// the agent can report "protocol changed" instead of writing a half-true state.

import { asMountPair, classify, type EventKind, isBar, maskToPositions } from './fingerprints.js'
import { type Field, first, int, message, readFields, text, uint } from './wire.js'

export interface ObservedMount {
  readonly uuid: string
  readonly level?: number | undefined
  readonly serenity?: number | undefined
  readonly xp?: number | undefined
  readonly name: string
  readonly sex: 'M' | 'F'
  readonly gauges: ReadonlyArray<{ kind: number; value: number }>
  readonly effects: ReadonlyArray<{ id: number; value: number }>
  readonly colourId?: number | undefined
  readonly parentColourIds?: ReadonlyArray<number> | undefined
  /** Empty message on field `2`. Present on a subset of full-gauge mounts (stérile or féconde). */
  readonly statusFlag: boolean
}

export interface ObservedBar {
  /** Bar kind 0..5. 0 and 5 are the serenity bars (verified by the tick rate). */
  readonly kind: number
  readonly value: number
  /** Position in the server's array — the checked mask indexes THIS, not `kind`. */
  readonly position: number
}

export type GameEvent =
  | {
      readonly kind: 'herd-snapshot'
      readonly mounts: ReadonlyArray<ObservedMount>
      readonly enclos: ReadonlyArray<{ index: number; count: number }>
    }
  | {
      readonly kind: 'mount-tick'
      readonly mount: ObservedMount
      readonly bars: ReadonlyArray<ObservedBar>
      readonly checked: ReadonlyArray<number>
    }
  | {
      readonly kind: 'enclos-fuel'
      readonly bars: ReadonlyArray<ObservedBar>
      readonly checked: ReadonlyArray<number>
    }
  | {
      readonly kind: 'enclos-set'
      readonly enclos: ReadonlyArray<{ index: number; enabled: boolean }>
    }
  | { readonly kind: 'mount-moved'; readonly uuid: string; readonly destination: number }
  | { readonly kind: 'mount-record'; readonly mount: ObservedMount }

const gaugesOf = (f: ReadonlyArray<Field>): ObservedMount['gauges'] =>
  f
    .filter((x) => x.no === 8 && x.kind === 2)
    .map((x) => message(x))
    .filter((m): m is Field[] => !!m)
    .map((m) => ({ kind: int(first(m, 2)) ?? 0, value: int(first(m, 3)) ?? 0 }))

const effectsOf = (f: ReadonlyArray<Field>): ObservedMount['effects'] =>
  f
    .filter((x) => x.no === 10 && x.kind === 2)
    .map((x) => message(x))
    .filter((m): m is Field[] => !!m)
    .map((m) => ({ id: int(first(m, 8)) ?? 0, value: int(first(m, 2)) ?? 0 }))

const parentsOf = (f: ReadonlyArray<Field>): ReadonlyArray<number> | undefined => {
  const m = message(first(f, 12))
  if (!m) return undefined
  const ids = [1, 2].map((no) => uint(first(m, no))).filter((n): n is number => n !== undefined)
  return ids.length ? ids : undefined
}

export function decodeMount(record: Field[], uuid: string): ObservedMount {
  return {
    uuid,
    level: int(first(record, 1)),
    serenity: int(first(record, 4)),
    xp: int(first(record, 5)),
    name: text(first(record, 6)) ?? '',
    sex: first(record, 7) ? 'M' : 'F',
    gauges: gaugesOf(record),
    effects: effectsOf(record),
    colourId: uint(first(record, 11)),
    parentColourIds: parentsOf(record),
    statusFlag: first(record, 2) !== undefined
  }
}

const barsAt = (fields: ReadonlyArray<Field>, no: number): ObservedBar[] =>
  fields
    .filter((f) => f.no === no && f.kind === 2)
    .map((f, position) => ({ m: message(f), position }))
    .filter((x): x is { m: Field[]; position: number } => !!x.m && isBar(x.m))
    .map(({ m, position }) => ({
      kind: int(first(m, 1)) ?? 0,
      value: int(first(m, 3)) ?? 0,
      position
    }))

/** Decode one message body. Null when the shape is unknown. */
export function decode(body: Uint8Array): GameEvent | null {
  const kind: EventKind | null = classify(body)
  if (!kind) return null
  const fields = readFields(body)
  if (!fields) return null

  switch (kind) {
    case 'herd-snapshot': {
      const inner = message(fields[0])
      if (!inner) return null
      const mounts: ObservedMount[] = []
      for (const e of inner.filter((f) => f.no === 1)) {
        const pair = asMountPair(message(e))
        if (!pair) return null
        mounts.push(decodeMount(pair.record, pair.uuid))
      }
      const enclos = inner
        .filter((f) => f.no === 2)
        .map((f) => message(f))
        .filter((m): m is Field[] => !!m)
        .map((m) => ({ index: uint(first(m, 1)) ?? 0, count: uint(first(m, 2)) ?? 0 }))
      return { kind, mounts, enclos }
    }
    case 'mount-tick': {
      const inner = message(fields[0])
      const pair = inner ? asMountPair(message(first(inner, 2))) : null
      if (!inner || !pair) return null
      return {
        kind,
        mount: decodeMount(pair.record, pair.uuid),
        bars: barsAt(inner, 3),
        checked: maskToPositions(first(inner, 4)?.bytes)
      }
    }
    case 'enclos-fuel': {
      const inner = message(fields[0])
      const container = inner && message(first(inner, 2))
      if (!inner || !container) return null
      return {
        kind,
        bars: barsAt(container, 3),
        checked: maskToPositions(first(container, 4)?.bytes)
      }
    }
    case 'mount-moved': {
      const inner = message(fields[0])
      const uuid = text(first(inner ?? [], 1))
      const destination = int(first(inner ?? [], 2))
      if (!uuid || destination === undefined) return null
      return { kind, uuid, destination }
    }
    case 'enclos-set': {
      const enclos = fields
        .map((f) => message(f))
        .filter((m): m is Field[] => !!m)
        .map((m) => ({ index: uint(first(m, 1)) ?? 0, enabled: uint(first(m, 2)) === 1 }))
      return { kind, enclos }
    }
    case 'mount-record': {
      const pair = asMountPair(fields)
      return pair ? { kind, mount: decodeMount(pair.record, pair.uuid) } : null
    }
  }
}
