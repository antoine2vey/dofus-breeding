// Copies of the database, on their own: one at every start (before anything migrates it), then every
// 6 hours. A copy is made with SQLite's online backup, checked, and only then takes its final name,
// so every file in the folder is a database that opens. Off unless BACKUP_DIR is set.

import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'

const HOUR = 3600_000
export const BACKUP_EVERY_MS = 6 * HOUR
/** Every copy is kept this long, then one a day for DAILY_DAYS. */
const KEEP_ALL_MS = 3 * 24 * HOUR
const DAILY_DAYS = 30
const NAME = /^live-(\d{8})-(\d{6})\.db$/

const stamp = (at: Date) => at.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
const timeOf = (name: string): number => {
  const [, d, t] = NAME.exec(name)!
  return Date.parse(
    `${d!.slice(0, 4)}-${d!.slice(4, 6)}-${d!.slice(6)}T${t!.slice(0, 2)}:${t!.slice(2, 4)}:${t!.slice(4)}Z`
  )
}

/** Our copies, newest first; other files in the folder are never touched. */
export const listBackups = (dir: string): Array<{ file: string; at: number }> => {
  try {
    return readdirSync(dir)
      .filter((f) => NAME.test(f))
      .map((f) => ({ file: join(dir, f), at: timeOf(f) }))
      .sort((a, b) => b.at - a.at)
  } catch {
    return []
  }
}

/** The copies to delete: past KEEP_ALL_MS only the newest of each day stays, for DAILY_DAYS. Pure. */
export const expiredBackups = <T extends { at: number }>(
  copies: ReadonlyArray<T>,
  now: number
): T[] => {
  const days = new Set<string>()
  return [...copies]
    .sort((a, b) => b.at - a.at)
    .filter((c) => {
      const day = new Date(c.at).toISOString().slice(0, 10)
      const first = !days.has(day)
      days.add(day)
      if (now - c.at <= KEEP_ALL_MS) return false
      return !first || now - c.at > DAILY_DAYS * 24 * HOUR
    })
}

/** Throws when SQLite finds the file damaged. */
const check = (file: string) => {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const res = db.pragma('quick_check(1)', { simple: true })
    if (res !== 'ok') throw new Error(`${file} is damaged: ${String(res)}`)
  } finally {
    db.close()
  }
}

/** Copy `file` into `dir`, check the copy, then drop the expired ones. Returns the copy's path. */
export async function backup(file: string, dir: string, now = Date.now()): Promise<string> {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, `live-${stamp(new Date(now))}.db`)
  const partial = `${target}.partial`
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    await db.backup(partial)
  } finally {
    db.close()
  }
  // A copy of a WAL database asks for side files to be read; one self-contained file is what we keep.
  const copy = new Database(partial)
  copy.pragma('journal_mode = DELETE')
  copy.close()
  check(partial)
  renameSync(partial, target)
  for (const c of expiredBackups(listBackups(dir), now)) rmSync(c.file)
  return target
}

/**
 * Before the app opens its database: refuse a damaged one (the copies are the way back, and working
 * on it would only spread the damage), and take the copy that undoes whatever this version migrates.
 */
export async function prepareDatabase(file: string, dir: string): Promise<void> {
  if (!statSync(file, { throwIfNoEntry: false })) return
  try {
    check(file)
  } catch (err) {
    throw new Error(
      `${(err as Error).message}. Copies: ${dir}. Put the newest one in its place (and delete ${file}-wal and ${file}-shm).`
    )
  }
  console.log(`database copied to ${await backup(file, dir)}`)
}
