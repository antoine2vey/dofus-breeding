// TCP stream → frames. A frame is `varint length` + payload, so the reader must survive arbitrary
// chunk boundaries (a segment may end mid-varint, mid-payload, or carry several frames).

export const MAX_FRAME = 4 * 1024 * 1024

export interface FrameReader {
  /** Feed a chunk; every complete frame is passed to `onFrame`. Returns frames emitted. */
  push(chunk: Uint8Array): number
  /** Unconsumed tail (a partial frame). */
  readonly pending: number
  /** Drop the buffer — used on reconnect / mid-stream resync. */
  reset(): void
}

export function createFrameReader(onFrame: (payload: Buffer) => void): FrameReader {
  let buf = Buffer.alloc(0)
  return {
    push(chunk: Uint8Array): number {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk)
      let emitted = 0
      for (;;) {
        // Read the length varint without consuming; bail out if it is still partial.
        let len = 0n
        let shift = 0n
        let o = 0
        let complete = false
        while (o < buf.length) {
          const byte = buf[o]
          len |= BigInt(byte & 0x7f) << shift
          o++
          if ((byte & 0x80) === 0) {
            complete = true
            break
          }
          shift += 7n
          if (shift > 28n) {
            // Unsynchronised: drop one byte and retry (resync after a mid-stream join).
            buf = buf.subarray(1)
            o = 0
            len = 0n
            shift = 0n
          }
        }
        if (!complete) return emitted
        const n = Number(len)
        if (n === 0 || n > MAX_FRAME) {
          buf = buf.subarray(o)
          continue
        }
        if (o + n > buf.length) return emitted
        const payload = buf.subarray(o, o + n)
        buf = buf.subarray(o + n)
        emitted++
        onFrame(payload)
      }
    },
    get pending(): number {
      return buf.length
    },
    reset(): void {
      buf = Buffer.alloc(0)
    }
  }
}
