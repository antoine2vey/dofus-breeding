// Protobuf varint primitives (bigint, because UUID-adjacent ids and serenity overflow 32 bits).

export interface VarintRead {
  readonly value: bigint
  readonly offset: number
}

/** Read a base-128 varint at `offset`. Returns null when the buffer ends mid-varint or it is >10 bytes. */
export function readVarint(buf: Uint8Array, offset: number): VarintRead | null {
  let value = 0n
  let shift = 0n
  let o = offset
  while (o < buf.length) {
    const byte = buf[o++]
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, offset: o }
    shift += 7n
    if (shift > 63n) return null
  }
  return null
}

/** Encode an unsigned varint. Negative inputs are encoded as the 64-bit two's complement. */
export function writeVarint(value: bigint | number): Uint8Array {
  let n = typeof value === 'bigint' ? value : BigInt(value)
  if (n < 0n) n += 1n << 64n
  const out: number[] = []
  do {
    const byte = Number(n & 0x7fn)
    n >>= 7n
    out.push(n === 0n ? byte : byte | 0x80)
  } while (n !== 0n)
  return Uint8Array.from(out)
}

/** protobuf int64 (non-zigzag) → JS number, negative-safe within the 2^53 range we care about. */
export const signed = (v: bigint): number => Number(signedBig(v))

/** int64 two's complement → signed bigint. */
export const signedBig = (v: bigint): bigint => (v > 2n ** 63n ? v - 2n ** 64n : v)
