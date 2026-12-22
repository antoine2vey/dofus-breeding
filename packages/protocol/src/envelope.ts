// Frame envelope, verified on the wire:
//
//   frame = { <outer>: { 1: seq(int64, -1 = none), 2: { 1: "type.ankama.com/<name>", 2: body } } }
//
// The outer field number is the DIRECTION channel: 1 for server→client, 2 for client→server.
// `seq` is -1 on most messages and a small incrementing counter on a few. Type names are obfuscated
// and reshuffle per patch, so they are only ever opaque labels — never the classifier.

import { signedBig, writeVarint } from './varint.js'
import { type Field, readFields } from './wire.js'

export const TYPE_PREFIX = 'type.ankama.com/'
export const ENV_CLIENT_TO_SERVER = 2
export const ENV_SERVER_TO_CLIENT = 1
export const NO_SEQ = -1n

export interface Envelope {
  /** Outer channel field (1 = S→C, 2 = C→S), null when the frame carried no envelope. */
  readonly env: number | null
  /** Acknowledge sequence carried next to the Any; `-1` means none. */
  readonly seq: bigint
  /** Obfuscated 3-letter type name, or "?" when the frame has no recognisable Any. */
  readonly type: string
  readonly body: Buffer
}

const startsWithPrefix = (b: Uint8Array): boolean => {
  if (b.length < TYPE_PREFIX.length) return false
  for (let i = 0; i < TYPE_PREFIX.length; i++) if (b[i] !== TYPE_PREFIX.charCodeAt(i)) return false
  return true
}

const asAny = (fields: Field[] | null): { type: string; body: Buffer } | null => {
  if (!fields) return null
  const url = fields.find((f) => f.no === 1 && f.kind === 2 && f.bytes && startsWithPrefix(f.bytes))
  if (!url?.bytes) return null
  const body = fields.find((f) => f.no === 2 && f.kind === 2)
  return {
    type: url.bytes.toString('utf8').slice(TYPE_PREFIX.length),
    body: body?.bytes ?? Buffer.alloc(0)
  }
}

/** Unwrap the envelope. Null when the frame is not a framed protocol message. */
export function unwrap(frame: Uint8Array): Envelope | null {
  const top = readFields(frame)
  if (!top) return null
  for (const outer of top) {
    if (outer.kind !== 2 || !outer.bytes) continue
    const env = readFields(outer.bytes)
    if (!env) continue
    for (const inner of env) {
      if (inner.kind !== 2 || !inner.bytes) continue
      const any = asAny(readFields(inner.bytes))
      if (!any) continue
      const rawSeq = env.find((f) => f.no === 1)?.num
      return {
        env: outer.no,
        seq: rawSeq === undefined ? NO_SEQ : signedBig(rawSeq),
        type: any.type,
        body: any.body
      }
    }
  }
  return top.length ? { env: null, seq: NO_SEQ, type: '?', body: Buffer.from(frame) } : null
}

/** Length-prefixed payload. */
export function frame(payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(writeVarint(payload.length)), Buffer.from(payload)])
}

/** Envelope payload for `body` as `type`, ready to be length-prefixed with `frame()`.
 *  `channel` must be the same outer field number the client used for that message type (2, 3, …). */
export function wrapAny(
  type: string,
  body: Uint8Array,
  channel = ENV_CLIENT_TO_SERVER,
  seq: bigint = NO_SEQ
): Buffer {
  const url = Buffer.from(TYPE_PREFIX + type, 'utf8')
  const any = Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from(writeVarint(url.length)),
    url,
    Buffer.from([0x12]),
    Buffer.from(writeVarint(body.length)),
    Buffer.from(body)
  ])
  const env = Buffer.concat([
    Buffer.from([0x08]),
    Buffer.from(writeVarint(seq)),
    Buffer.from([0x12]),
    Buffer.from(writeVarint(any.length)),
    any
  ])
  return Buffer.concat([
    Buffer.from([(channel << 3) | 2]),
    Buffer.from(writeVarint(env.length)),
    env
  ])
}
