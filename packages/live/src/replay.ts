// Replay source: a directory of already reassembled direction streams (`s2c.bin`, `c2s.bin`),
// as produced by `node scripts/live-re/pcap.mjs capture.pcapng outDir`. The realtime WinDivert
// source implements the same interface, so the rest of the agent is transport-agnostic.

import fs from 'node:fs'
import path from 'node:path'
import { createFrameReader, unwrap } from '@dd/protocol'

export interface Sink {
  /** A complete server→client frame (raw, envelope included). */
  (frame: Buffer): void
}

export interface Source {
  start(sink: Sink): Promise<void>
  stop(): Promise<void>
}

export interface ReplayOptions {
  /** Read the file from the start and stop at its end, then resolve `done`. */
  readonly dir: string
  readonly speed: number
}

/** Replay `s2c.bin`; when the file has more bytes than last read, feed only the new ones. */
export const replaySource = (opts: ReplayOptions): Source & { done: Promise<void> } => {
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((r) => {
    resolveDone = r
  })

  return {
    done,
    start(sink: Sink): Promise<void> {
      const file = path.join(opts.dir, 's2c.bin')
      let offset = 0
      let idle = 0
      const reader = createFrameReader((frame) => {
        if (!unwrap(frame)) return // not an envelope: drop, the reader stays aligned on length
        sink(frame)
      })
      const tick = () => {
        if (stopped) return
        if (fs.existsSync(file)) {
          const buf = fs.readFileSync(file)
          if (buf.length > offset) {
            reader.push(buf.subarray(offset))
            offset = buf.length
            idle = 0
          } else if (buf.length < offset) {
            offset = 0 // file was rewritten — start over
            reader.reset()
            idle = 0
          } else if (++idle >= 3) {
            resolveDone() // replay caught up: nothing more will be appended
          }
        }
        timer = setTimeout(tick, opts.speed)
      }
      tick()
      return done
    },
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      resolveDone()
    }
  }
}
