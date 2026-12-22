// Split a .pcapng capture into reviewer-sized fixtures for the protocol tests.
//
//   node scripts/live-re/split-fixtures.mjs <capture.pcapng> <outDir>
//
// Writes the decoded Any BODY of the first example of each recognised kind, plus a short frame stream
// for the framing test. Bodies only, so the fixtures stay small and diffable; nothing but mount data
// leaves the capture (no chat).

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { frames, unwrap } from './frames.mjs'

const [pcap, outDir] = process.argv.slice(2)
if (!pcap || !outDir) {
  console.error('usage: split-fixtures.mjs <capture.pcapng> <outDir>')
  process.exit(1)
}

const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? '.', 'dd-fixtures-'))
execFileSync(process.execPath, [fileURLToPath(new URL('./pcap.mjs', import.meta.url)), pcap, tmp])

const WANTED = {
  'herd-snapshot': 's2c-herd-snapshot',
  'enclos-tick': 's2c-enclos-tick',
  'enclos-fuel': 's2c-enclos-fuel',
  'enclos-set': 's2c-enclos-set',
  'mount-moved': 's2c-mount-moved',
  'mount-details-request': 'c2s-mount-details'
}

// Type names are per-build; these are the ones known for this build. A renamed type just means an
// extra entry here until the fingerprints take over completely.
const TYPES = {
  hti: 'herd-snapshot',
  hsp: 'enclos-tick',
  htw: 'enclos-fuel',
  htb: 'enclos-set',
  hux: 'mount-moved',
  hrk: 'mount-details-request'
}

fs.mkdirSync(outDir, { recursive: true })
const found = new Map()
const stream = []

for (const dir of ['s2c', 'c2s']) {
  const file = path.join(tmp, `${dir}.bin`)
  if (!fs.existsSync(file)) continue
  for (const raw of frames(fs.readFileSync(file))) {
    const env = unwrap(raw)
    if (!env) continue
    const kind = TYPES[env.type]
    if (!kind) continue
    if (!found.has(kind)) {
      found.set(kind, env.body)
      console.log(`first ${env.type} -> ${kind} (${env.body.length}B)`)
    }
    if (stream.length < 40) stream.push(raw)
  }
}

for (const [kind, name] of Object.entries(WANTED)) {
  const body = found.get(kind)
  if (!body) continue
  fs.writeFileSync(path.join(outDir, `${name}.body`), body)
}

// Raw frames, length prefixes included — exercises framing + envelope, not just decoding.
fs.writeFileSync(
  path.join(outDir, 's2c-stream.frame'),
  Buffer.concat(
    stream.map((f) => {
      const len = Buffer.alloc(4)
      len.writeUInt32LE(0)
      const bytes = []
      let n = f.length
      do {
        const b = n & 0x7f
        n >>>= 7
        bytes.push(n ? b | 0x80 : b)
      } while (n)
      return Buffer.concat([Buffer.from(bytes), f])
    })
  )
)

console.log(`wrote ${found.size} bodies + ${stream.length} frames to ${outDir}`)
