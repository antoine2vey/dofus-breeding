// Request encoders — the write half. Byte-verified against the 2026-12-14 batch capture, so each one
// has a fixture in test/fixtures/live and an exact-equality test. Only fields the game was observed to
// send are emitted; anything else is left out on purpose.
//
// Type names are obfuscated and per-build: the caller passes the name from the learned binding
// (`live_build`), the body builders below are name-agnostic.

import { writeVarint } from './varint.js'

const key = (no: number, kind: number): Buffer => Buffer.from(writeVarint(no * 8 + kind))

const str = (no: number, s: string): Buffer => {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([key(no, 2), Buffer.from(writeVarint(b.length)), b])
}

const uint = (no: number, v: number): Buffer =>
  Buffer.concat([key(no, 0), Buffer.from(writeVarint(v))])

// ── Mount rename ────────────────────────────────────────────────────────
// Captured: `{1: uuid, 2: name, 4: 1}` (field 4 constant `1` on the observed rename).
export interface MountRename {
  readonly uuid: string
  readonly name: string
}
export const mountRename = (r: MountRename): Buffer =>
  Buffer.concat([str(1, r.uuid), str(2, r.name), uint(4, 1)])

// ── Enclos focus (checked bars) ─────────────────────────────────────────
// Captured: `{1: position}` where position is **1-based**; the server echoes a bitfield over the
// 0-based array position. Check and uncheck are two different message types with the SAME body.
export const focusToggle = (position1Based: number): Buffer => uint(1, position1Based)

// ── Mount action (details AND moves, one message) ────────────────────────
// `hrk {2: uuid}` does two things at once: it opens the mount's details, and it moves the mount INTO
// the enclos currently open in the client. `hrk {1: 1, 2: uuid}` moves it back to the étable.
// The server answers `hux {uuid, 0}` for both. No token, no coordinates: destination is context.
export const mountMoveIn = (uuid: string): Buffer => str(2, uuid)
export const mountMoveOut = (uuid: string): Buffer => Buffer.concat([uint(1, 1), str(2, uuid)])
/** @deprecated alias kept for the details-only reader; same bytes as mountMoveIn. */
export const mountDetails = (uuid: string, fromEnclos = false): Buffer =>
  fromEnclos ? mountMoveOut(uuid) : mountMoveIn(uuid)

// ── Enclos roster ───────────────────────────────────────────────────────
// Captured: `{2: enclosIndex}` — sent when the client opens/switches to an enclos.
export const enclosRoster = (enclosIndex: number): Buffer => uint(2, enclosIndex)

// ── Mount move (in / out of an enclos) ──────────────────────────────────
// Captured: `{1: "<232-digit decimal>"}` — an OPAQUE 96-byte token, no uuid inside it. Two distinct
// message types (one per direction, seen as `ktq` in / `ktn` out). Whether the token is stable per
// mount or per drag is not established yet; the decoder keeps the padded bytes so it can be compared
// and cached either way.
export const MOVE_TOKEN_BYTES = 96

const decimalOf = (bytes: Uint8Array): string => {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  return n.toString()
}

const bytesOfDecimal = (decimal: string, size: number): Buffer => {
  let n = BigInt(decimal)
  const out = Buffer.alloc(size)
  for (let i = size - 1; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn)
    n >>= 8n
  }
  return out
}

/** Body of a move request for an opaque token. */
export const mountMove = (token: Uint8Array): Buffer => str(1, decimalOf(token))
export const decodeMoveToken = (body: Uint8Array, size = MOVE_TOKEN_BYTES): Buffer | undefined => {
  const f = readFields(body)
  const digits = f ? text(first(f, 1)) : undefined
  if (!digits || !/^[0-9]+$/.test(digits)) return undefined
  return bytesOfDecimal(digits, size)
}

// ── Decoders (for logs and for verifying our own writes) ────────────────
import { first, int, readFields, text, uint as uintOf } from './wire.js'

export const decodeFocusRequest = (body: Uint8Array): number | undefined =>
  uintOf(first(readFields(body) ?? [], 1))

export const decodeRenameRequest = (body: Uint8Array): MountRename | undefined => {
  const f = readFields(body)
  const uuid = f ? text(first(f, 1)) : undefined
  const name = f ? text(first(f, 2)) : undefined
  return uuid && name !== undefined ? { uuid, name } : undefined
}

export const decodeMountDetailsRequest = (
  body: Uint8Array
): { uuid: string; fromEnclos: boolean } | undefined => {
  const f = readFields(body)
  const uuid = f ? text(first(f, 2)) : undefined
  if (!uuid) return undefined
  return { uuid, fromEnclos: int(first(f ?? [], 1)) === 1 }
}
