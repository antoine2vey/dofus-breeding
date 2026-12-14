#!/usr/bin/env node
// dd-live — the local agent.
//
// M2 scope: replay (or later, live capture) → decode → upload; lease backend commands → show them
// → acknowledge each one the moment the observed stream proves it happened. Actual packet INJECTION
// lands in M3/M4 behind the same command loop (see `execute()`).
//
//   DD_LIVE_BACKEND=http://localhost:3000 DD_LIVE_TOKEN=… node dist/cli.js --dir %TEMP%\dd-cap
//
// Nothing leaves the machine except mount/enclos/succès events — never chat, never raw captures.

import { createFrameReader, decode, unwrap, type GameEvent } from '@dd/protocol'
import { createBackend, type LeasedCommand } from './backend.js'
import { replaySource } from './replay.js'

interface Pending {
  cmd: LeasedCommand
  deadline: number
}

const args = process.argv.slice(2)
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const flag = (name: string): boolean => args.includes(`--${name}`)

const backendUrl = process.env.DD_LIVE_BACKEND ?? 'http://localhost:3000'
const token = process.env.DD_LIVE_TOKEN ?? ''
const dir = opt('dir', '')
const speed = Number(opt('speed', '1000'))
const pollMs = Number(opt('poll', '3000'))
const verifyMs = Number(opt('verify', '45000'))
const dryRun = flag('dry-run')

if (!token) {
  console.error('DD_LIVE_TOKEN is required')
  process.exit(1)
}
if (!dir) {
  console.error('--dir <reassembled streams dir> is required (realtime capture is M3)')
  process.exit(1)
}

const backend = createBackend(backendUrl, token)

// ── observation buffer ──────────────────────────────────────────────────────
const outbox: Array<{ frame: string; enclosIndex?: number }> = []
const upcoming = new Map<string, Pending>() // uuid → command waiting for proof
let currentEnclos: number | undefined

const note = (e: GameEvent) => {
  if (e.kind === 'enclos-fuel' || e.kind === 'mount-tick') {
    // The enclos is whatever ticked last; the app binding decides identity server-side.
    currentEnclos = currentEnclos ?? undefined
  }
}

const verify = (e: GameEvent): string[] => {
  const done: string[] = []
  for (const [key, p] of upcoming) {
    const kind = p.cmd.kind
    const payload = p.cmd.payload as Record<string, unknown>
    const uuid = String(payload.uuid ?? '')
    let ok = false
    if (kind === 'rename' && (e.kind === 'mount-tick' || e.kind === 'herd-snapshot')) {
      const seen = e.kind === 'mount-tick' ? [e.mount] : e.mounts
      ok = seen.some((m) => m.uuid === uuid && m.name === payload.name)
    } else if (kind === 'move' && e.kind === 'mount-moved') {
      ok = e.uuid === uuid && e.destination === Number(payload.destination)
    } else if (kind === 'breed') {
      if (e.kind === 'herd-snapshot') ok = true // a birth is a new UUID; the snapshot carries it
    } else if (kind === 'clone' || kind === 'extract') {
      if (e.kind === 'herd-snapshot') {
        const uuids = new Set(e.mounts.map((m) => m.uuid))
        ok = kind === 'extract' ? !uuids.has(uuid) : !uuids.has(String(payload.uuidConsumed))
      }
    }
    if (ok) done.push(key)
  }
  return done
}

// ── upload loop ─────────────────────────────────────────────────────────────
const flush = async () => {
  if (!outbox.length) return
  const batch = outbox.splice(0, outbox.length)
  try {
    const res = await backend.upload(batch)
    if (res.unmapped?.length) console.log(`! ${res.unmapped.length} kinds unmapped — recalibrate`)
    if (res.unmatched?.length) console.log(`! ${res.unmatched.length} unmatched mount(s) — review in web`)
    if (res.applied && res.applied.created) console.log(`+ ${res.applied.created} new mount(s)`)
  } catch (err) {
    outbox.unshift(...batch) // keep them; retry next tick
    console.error(`upload failed: ${(err as Error).message}`)
  }
}

// ── command loop ────────────────────────────────────────────────────────────
const drain = async () => {
  let commands: LeasedCommand[] = []
  try {
    commands = await backend.lease(5)
  } catch (err) {
    console.error(`lease failed: ${(err as Error).message}`)
    return
  }
  for (const cmd of commands) {
    const payload = cmd.payload as Record<string, unknown>
    const key = String(payload.uuid ?? `${cmd.kind}:${cmd.id}`)
    console.log(`→ ${cmd.kind} ${JSON.stringify(payload)}${dryRun ? ' (dry)' : ''}`)
    if (!dryRun) execute(cmd)
    upcoming.set(key, { cmd, deadline: Date.now() + verifyMs })
  }
}

/** Injection point. M3/M4 replaces the log with an encoded c2s write on the proxied socket. */
const execute = (cmd: LeasedCommand) => {
  // TODO(M4): encode + write. Encoders land with capture 0.4 (rename) and 0.3 (move).
  void cmd
}

const sweep = async () => {
  const now = Date.now()
  for (const [key, p] of upcoming) {
    if (p.deadline > now) continue
    upcoming.delete(key)
    console.warn(`✗ unverified: ${p.cmd.kind} #${p.cmd.id}`)
    await backend.ack(p.cmd.id, false, 'not observed in time').catch(() => {})
  }
}

// ── wire it together ────────────────────────────────────────────────────────
const source = replaySource({ dir, speed })

source.start((frame) => {
  const env = unwrap(frame)
  if (!env) return
  outbox.push({ frame: frame.toString('base64'), ...(currentEnclos ? { enclosIndex: currentEnclos } : {}) })
  const event = decode(env.body)
  if (!event) return
  note(event)
  for (const key of verify(event)) {
    const p = upcoming.get(key)
    if (!p) continue
    upcoming.delete(key)
    console.log(`✓ ${p.cmd.kind} #${p.cmd.id} observed`)
    void backend.ack(p.cmd.id, true)
  }
})

const timers = [setInterval(flush, 2000), setInterval(drain, pollMs), setInterval(sweep, 5000)]

const shutdown = async () => {
  for (const t of timers) clearInterval(t)
  await flush()
  await source.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

await source.done
await flush()
console.log('replay finished')
await shutdown()
