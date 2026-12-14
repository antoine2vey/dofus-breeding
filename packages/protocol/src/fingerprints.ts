// Structural recognisers. Obfuscated type names (`hti`, `hsp`, …) reshuffle every patch, so a message
// is classified by its SHAPE. Shapes below are mutually exclusive by construction; when none matches,
// the caller gets `null` and the agent reports "protocol changed" instead of guessing.
//
// Verified shapes (2026-12-14 capture). The single len-delimited wrapper number is NOT pinned — it is
// 2 for the snapshot and 1 for the others, i.e. already inconsistent within one build.
//   snapshot   {W: {1: [{1: {1: uuid, 2: record}}], 2: [{1: idx, 2: count}]}}
//   tick       {W: {2: {1: uuid, 2: record}, 3: [bar], 4: mask}}
//   fuel       {W: {2: {3: [bar]}, 4: mask}}
//   moved      {W: {1: uuid, 2: destination}}
//   enclos set [{1: 1..6, 2: 0|1}]

import { type Field, first, int, message, onlyFields, readFields, uint } from './wire.js'

export type EventKind =
  | 'herd-snapshot'
  | 'mount-record'
  | 'mount-tick'
  | 'enclos-fuel'
  | 'enclos-set'
  | 'mount-moved'

export interface MountEntry {
  readonly uuid: string
  readonly record: Field[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (s: string | null | undefined): boolean => !!s && UUID_RE.test(s)

const MOUNT_FIELDS = [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
const BAR_FIELDS = [1, 3]

/** A mount record: a name (string 6) and a colour (varint 11), only ever on known field numbers. */
export function isMountRecord(fields: Field[] | null): boolean {
  if (!fields || fields.length < 2) return false
  if (!onlyFields(fields, MOUNT_FIELDS)) return false
  return first(fields, 6)?.kind === 2 && first(fields, 11)?.kind === 0
}

export function isBar(fields: Field[] | null): boolean {
  if (!fields) return false
  if (fields.length === 0) return true // `{}` = kind 0, value 0
  return onlyFields(fields, BAR_FIELDS) && first(fields, 3)?.kind === 0
}

/** `{1: uuid, 2: record}`. */
export function asMountPair(fields: Field[] | null): MountEntry | null {
  if (!fields) return null
  const uuid = first(fields, 1)?.bytes?.toString('utf8')
  const record = message(first(fields, 2))
  if (!isUuid(uuid) || !isMountRecord(record)) return null
  return { uuid: uuid!, record: record! }
}

/** `{1: {1: uuid, 2: record}}` — a wrapper around the pair, if a future type adds one. */
export function asMountEntry(fields: Field[] | null): MountEntry | null {
  return asMountPair(message(first(fields ?? [], 1)))
}

/** Checked-bars bitfield: one bit per bar ARRAY POSITION (not per kind). `05 00` = positions 0 and 2. */
export function maskToPositions(bytes: Uint8Array | undefined): number[] {
  if (!bytes) return []
  const out: number[] = []
  for (let i = 0; i < bytes.length * 8; i++) if (bytes[i >> 3] & (1 << (i & 7))) out.push(i)
  return out
}

/** Inverse of `maskToPositions`. `size` fixes the byte width (the game sends 2; keep it explicit). */
export function positionsToMask(positions: ReadonlyArray<number>, size?: number): Buffer {
  const width = size ?? (positions.length ? (Math.max(...positions) >> 3) + 1 : 1)
  const buf = Buffer.alloc(width)
  for (const p of positions) if (p >> 3 < width) buf[p >> 3] |= 1 << (p & 7)
  return buf
}

/** The message's single len-delimited wrapper, if that is all it is. */
const wrapperOf = (fields: ReadonlyArray<Field>): Field[] | null =>
  fields.length === 1 && fields[0].kind === 2 ? message(fields[0]) : null

const barsIn = (fields: ReadonlyArray<Field>, no: number): Field[] =>
  fields.filter((f) => f.no === no && f.kind === 2)

/** `{W: {2: {3: [bar×6], 4: mask}}}` — enclos fuel/focus alone. */
function isEnclosFuel(fields: Field[]): boolean {
  const inner = wrapperOf(fields)
  if (!inner || !onlyFields(inner, [2, 4])) return false
  const container = message(first(inner, 2))
  if (!container || !onlyFields(container, [3, 4])) return false
  const bars = barsIn(container, 3)
  return bars.length >= 1 && bars.every((b) => isBar(message(b))) && first(container, 4)?.kind === 2
}

/** `{W: {2: {1: uuid, 2: record}, 3: [bar×6], 4: mask}}` — one mount's tick plus the enclos state. */
function isMountTick(fields: Field[]): boolean {
  const inner = wrapperOf(fields)
  if (!inner || !onlyFields(inner, [2, 3, 4])) return false
  if (!asMountPair(message(first(inner, 2)))) return false
  const bars = barsIn(inner, 3)
  return bars.length >= 1 && bars.every((b) => isBar(message(b))) && first(inner, 4)?.kind === 2
}

/** `{W: {1: [{1: uuid, 2: record}], 2: [{1: enclosIdx, 2: count}]}}` — the full herd snapshot. */
function isHerdSnapshot(fields: Field[]): boolean {
  const inner = wrapperOf(fields)
  if (!inner || !onlyFields(inner, [1, 2])) return false
  const entries = barsIn(inner, 1)
  if (entries.length === 0) return false
  if (!entries.every((e) => asMountPair(message(e)))) return false
  return barsIn(inner, 2).every((e) => {
    const m = message(e)
    return !!m && onlyFields(m, [1, 2]) && uint(first(m, 2)) !== undefined
  })
}

/** `{W: {1: uuid, 2: destination}}` — a mount moved. */
function isMountMoved(fields: Field[]): boolean {
  const inner = wrapperOf(fields)
  if (!inner || !onlyFields(inner, [1, 2])) return false
  return isUuid(first(inner, 1)?.bytes?.toString('utf8')) && int(first(inner, 2)) !== undefined
}

/** `[{1: 1..6, 2: 0|1}]` — enclos identity / enabled flags (repeated at top level, no wrapper). */
function isEnclosSet(fields: Field[]): boolean {
  if (fields.length < 1 || fields.length > 12) return false
  return fields.every((f) => {
    if (f.no !== 1 || f.kind !== 2) return false
    const m = message(f)
    if (!m || !onlyFields(m, [1, 2])) return false
    const idx = uint(first(m, 1))
    const flag = uint(first(m, 2))
    return idx !== undefined && idx >= 1 && idx <= 6 && (flag === 0 || flag === 1)
  })
}

/** A lone mount pair without the snapshot wrapper (details response). */
const isLonePair = (fields: Field[]): boolean => !!asMountPair(fields)

/** Classify a decoded body. Null = unrecognised (reported, never guessed at). */
export function classify(body: Uint8Array): EventKind | null {
  const fields = readFields(body)
  if (!fields || fields.length === 0) return null
  if (isHerdSnapshot(fields)) return 'herd-snapshot'
  if (isMountTick(fields)) return 'mount-tick'
  if (isEnclosFuel(fields)) return 'enclos-fuel'
  if (isMountMoved(fields)) return 'mount-moved'
  if (isEnclosSet(fields)) return 'enclos-set'
  if (isLonePair(fields)) return 'mount-record'
  return null
}

/** Diagnostics for the "protocol changed" report: field numbers + wire kinds, names never used. */
export const shapeOf = (body: Uint8Array): string => {
  const fields = readFields(body)
  if (!fields) return 'not-protobuf'
  return fields.map((f) => `${f.no}:${f.kind}`).join(',')
}
