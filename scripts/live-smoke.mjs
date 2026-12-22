// End-to-end smoke test for the live ingest path. Boots a temp DB, fakes one signed-in agent,
// replays the captured frames through /api/live/events, then checks the app state and the queue.
//
//   node scripts/live-smoke.mjs [baseUrl]

import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createFrameReader } from '../packages/protocol/dist/index.js'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')

const base = process.argv[2] ?? 'http://127.0.0.1:3111'
const token = 'smoke-token'
const dbFile = process.env.DATABASE_FILE
if (!dbFile) throw new Error('DATABASE_FILE is required')

const db = new Database(dbFile)
db.exec(`
  CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, emailVerified INTEGER DEFAULT 0, createdAt INTEGER, updatedAt INTEGER);
  CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, userId TEXT, providerId TEXT, accountId TEXT);
`)
db.prepare(
  'INSERT OR IGNORE INTO user (id, name, email, createdAt, updatedAt) VALUES (?,?,?,?,?)'
).run('u-smoke', 'smoke', 'smoke@test.local', Date.now(), Date.now())
db.prepare(
  'INSERT OR IGNORE INTO account (id, userId, providerId, accountId) VALUES (?,?,?,?)'
).run('acc-1', 'u-smoke', 'discord', '0000')
db.prepare('INSERT OR IGNORE INTO live_token (token_hash, user_id, created_at) VALUES (?,?,?)').run(
  crypto.createHash('sha256').update(token).digest('hex'),
  'u-smoke',
  Date.now()
)
db.close()

const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } })
  return { status: res.status, body: await res.text() }
}

// Frames from the capture, as raw base64 (envelope included).
const frames = []
createFrameReader((f) => frames.push(f.toString('base64'))).push(
  fs.readFileSync(
    path.join(import.meta.dirname, '..', 'test', 'fixtures', 'live', 's2c-stream.frame')
  )
)
console.log(`frames: ${frames.length}`)

const ingest = await api('/api/live/events', {
  method: 'POST',
  body: JSON.stringify({
    build: 'smoke-build',
    species: 'dragodinde',
    frames: frames.map((f) => ({ frame: f }))
  })
})
console.log('ingest', ingest.status, ingest.body.slice(0, 400))

const state = await api('/api/state')
const parsed = JSON.parse(state.body)
const mounts = [...(parsed.stable ?? []), ...parsed.enclos.flatMap((e) => e.mounts)]
console.log('mounts imported:', mounts.length, 'enclos:', parsed.enclos.length)
console.log(
  'sample:',
  mounts.slice(0, 3).map((m) => `${m.name}|${m.color}|${m.sex}|${m.status}`)
)

const sync = await api('/api/live/commands/sync', {
  method: 'POST',
  body: JSON.stringify({ species: 'dragodinde', targetGen: 10, level: 60 })
})
console.log('sync', sync.status, sync.body.slice(0, 300))

const queue = await api('/api/live/commands?state=pending')
console.log('queued:', JSON.parse(queue.body).commands.length)
const lease = await api('/api/live/commands/lease', { method: 'POST', body: '{"limit":2}' })
const leased = JSON.parse(lease.body).commands
console.log(
  'leased:',
  leased.map((c) => `${c.kind} ${JSON.stringify(c.payload)}`)
)
const ack = await api(`/api/live/commands/${leased[0]?.id}/ack`, {
  method: 'POST',
  body: '{"ok":true}'
})
console.log('ack', ack.status)

const status = await api('/api/live/status')
console.log('status', status.body)
