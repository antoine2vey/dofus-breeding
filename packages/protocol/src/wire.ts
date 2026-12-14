// Schemaless protobuf reader. No descriptors exist for this protocol (obfuscated Ankama types), so
// every decoder reads fields by number and never by generated class.
//
// Invariant: a returned Field always carries the wire kind that was actually on the wire, so a
// "did this parse" check is honest — an empty varint field is not the same as an absent one.

import { readVarint, signed } from './varint.js'

export type WireKind = 0 | 1 | 2 | 5

export interface Field {
  readonly no: number
  readonly kind: WireKind
  /** Varint payload (kind 0) and fixed32/64 bit patterns are numbers, len-delimited payloads bytes. */
  readonly num?: bigint
  readonly bytes?: Buffer
}

const MAX_DEPTH_FIELDS = 4096

/** Parse a message into its fields. Returns null as soon as the bytes are not valid protobuf. */
export function readFields(buf: Uint8Array): Field[] | null {
  const out: Field[] = []
  let o = 0
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  while (o < view.length) {
    const key = readVarint(view, o)
    if (!key) return null
    o = key.offset
    const no = Number(key.value >> 3n)
    const kind = Number(key.value & 7n)
    if (no === 0) return null
    if (kind === 0) {
      const v = readVarint(view, o)
      if (!v) return null
      o = v.offset
      out.push({ no, kind: 0, num: v.value })
      continue
    }
    if (kind === 1) {
      if (o + 8 > view.length) return null
      out.push({ no, kind: 1, bytes: view.subarray(o, o + 8) })
      o += 8
      continue
    }
    if (kind === 5) {
      if (o + 4 > view.length) return null
      out.push({ no, kind: 5, bytes: view.subarray(o, o + 4) })
      o += 4
      continue
    }
    if (kind === 2) {
      const len = readVarint(view, o)
      if (!len) return null
      o = len.offset
      const n = Number(len.value)
      if (n < 0 || o + n > view.length) return null
      out.push({ no, kind: 2, bytes: view.subarray(o, o + n) })
      o += n
      continue
    }
    return null // kinds 3/4 (groups) are unused in this protocol
  }
  if (out.length > MAX_DEPTH_FIELDS) return null
  return out
}

export const all = (fields: ReadonlyArray<Field>, no: number): Field[] =>
  fields.filter((f) => f.no === no)
export const first = (fields: ReadonlyArray<Field>, no: number): Field | undefined =>
  fields.find((f) => f.no === no)

/** Varint as a signed number (serenity and other int64 fields are signed). */
export const int = (f: Field | undefined): number | undefined =>
  f?.kind === 0 && f.num !== undefined ? signed(f.num) : undefined

export const uint = (f: Field | undefined): number | undefined =>
  f?.kind === 0 && f.num !== undefined ? Number(f.num) : undefined

export const text = (f: Field | undefined): string | undefined =>
  f?.kind === 2 && f.bytes ? f.bytes.toString('utf8') : undefined

/** Inner fields of a len-delimited field, or null. */
export const message = (f: Field | undefined): Field[] | null =>
  f?.kind === 2 && f.bytes ? readFields(f.bytes) : null

/** True when `fields` only contains numbers from `allowed` (structural rejection of lookalikes). */
export const onlyFields = (fields: ReadonlyArray<Field>, allowed: ReadonlyArray<number>): boolean =>
  fields.every((f) => allowed.includes(f.no))

export const firstInt = (fields: ReadonlyArray<Field>, no: number): number | undefined =>
  int(first(fields, no))

export const firstText = (fields: ReadonlyArray<Field>, no: number): string | undefined =>
  text(first(fields, no))
