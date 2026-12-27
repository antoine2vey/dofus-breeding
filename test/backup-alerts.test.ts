import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Problem, toAnnounce } from '../src/Alerts.js'
import { backup, expiredBackups, listBackups, prepareDatabase } from '../src/Backup.js'

const HOUR = 3600_000
const NOW = Date.parse('2026-12-22T12:00:00Z')

describe('backups', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dd-backup-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('copies a database in use, rows still in its WAL included, into one file', async () => {
    const file = join(dir, 'live.db')
    const db = new Database(file)
    db.pragma('journal_mode = WAL')
    db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1), (2)')
    const out = await backup(file, join(dir, 'b'), NOW)
    db.close()
    expect(readdirSync(join(dir, 'b'))).toEqual(['live-20261222-120000.db'])
    const copy = new Database(out, { readonly: true })
    expect(copy.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 })
    copy.close()
    expect(listBackups(join(dir, 'b'))).toEqual([{ file: out, at: NOW }])
  })

  it('refuses to start on a damaged database, and leaves the copies alone', async () => {
    const file = join(dir, 'live.db')
    writeFileSync(file, 'not a database at all, but long enough to look like one'.repeat(40))
    await expect(prepareDatabase(file, join(dir, 'b'))).rejects.toThrow(/Copies/)
    expect(existsSync(join(dir, 'b'))).toBe(false)
  })

  it('has nothing to do before the first start', async () => {
    await prepareDatabase(join(dir, 'none.db'), join(dir, 'b'))
    expect(existsSync(join(dir, 'b'))).toBe(false)
  })

  it('keeps everything for 3 days, then one a day for 30', () => {
    const copies = Array.from({ length: 40 * 4 }, (_, i) => ({ at: NOW - i * 6 * HOUR }))
    const gone = new Set(expiredBackups(copies, NOW))
    const kept = copies.filter((c) => !gone.has(c))
    expect(kept.filter((c) => NOW - c.at <= 72 * HOUR)).toHaveLength(13)
    const old = kept.filter((c) => NOW - c.at > 72 * HOUR)
    expect(new Set(old.map((c) => new Date(c.at).toISOString().slice(0, 10))).size).toBe(old.length)
    expect(Math.max(...old.map((c) => NOW - c.at))).toBeLessThanOrEqual(30 * 24 * HOUR)
    expect(old.length).toBeGreaterThanOrEqual(26)
  })
})

describe('toAnnounce', () => {
  const p = (key: string): Problem => ({ key, level: 'problem', text: key })

  it('says a problem once while it lasts, and that it is over once', () => {
    const sent = new Map()
    expect(toAnnounce([p('game')], sent, NOW).fresh).toHaveLength(1)
    expect(toAnnounce([p('game')], sent, NOW + HOUR * 10).fresh).toHaveLength(0)
    expect(toAnnounce([], sent, NOW + HOUR * 11).over).toEqual(['game'])
    expect(toAnnounce([], sent, NOW + HOUR * 12).over).toEqual([])
  })

  it('does not repeat one that comes and goes within 6 h', () => {
    const sent = new Map()
    toAnnounce([p('stuck')], sent, NOW)
    toAnnounce([], sent, NOW + 60_000)
    expect(toAnnounce([p('stuck')], sent, NOW + HOUR).fresh).toHaveLength(0)
    toAnnounce([], sent, NOW + HOUR * 2)
    expect(toAnnounce([p('stuck')], sent, NOW + HOUR * 7).fresh).toHaveLength(1)
  })
})
