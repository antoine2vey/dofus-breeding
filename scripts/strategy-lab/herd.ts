// Reads the herd a simulation starts from out of a copy of live.db.

import { createRequire } from 'node:module'
import type { FuelKey } from '../../packages/core/src/live.js'
import type { Wave } from '../../packages/core/src/pipeline.js'
import { gen, type Mount, S, type Start } from './model.js'

export const arg = (name: string, or: string) => {
  const i = process.argv.lastIndexOf(`--${name}`)
  return i < 0 ? or : process.argv[i + 1]!
}

interface Row {
  id: number
  color: string
  sex: 'M' | 'F'
  status: Mount['state']
  enclos_id: number | null
  stat_endurance: number
  stat_maturite: number
  stat_amour: number
  stat_serenity: number
  grand_a: string | null
  grand_b: string | null
  xp: number | null
  received: number | null
}
/** The herd as the database has it. */
export const loadHerd = (
  file: string
): { start: Start; wave: Wave; focus: Map<number, ReadonlyArray<FuelKey>> } => {
  const db = new (createRequire(import.meta.url)('better-sqlite3'))(file, {
    readonly: true,
    fileMustExist: true
  })
  const wave = JSON.parse(
    db.prepare('SELECT wave FROM pipeline_wave WHERE species = ?').get(S).wave
  )
  const raising = new Map<number, number>(
    (wave.groups ?? [])
      .filter((g: { phase: string }) => g.phase !== 'done')
      .flatMap((g: { mountIds: number[]; enclosId: number }) =>
        g.mountIds.map((id) => [id, g.enclosId])
      )
  )
  const rows: Row[] = db
    .prepare('SELECT * FROM mount WHERE species = ? AND gone = 0 AND keeper = 0')
    .all(S)
  const achievements = db
    .prepare('SELECT color FROM achievement WHERE species = ?')
    .all(S)
    .map((a: { color: string }) => a.color)
  const enclos: Array<{ id: number; focus: string }> = db
    .prepare('SELECT id, focus FROM enclos WHERE CAST(game_id AS INTEGER) > 0')
    .all()
  db.close()
  const start: Start = {
    achievements,
    pens: enclos.map((e) => e.id),
    mounts: rows
      .filter((r) => gen(r.color) > 0)
      .map((r) => ({
        id: r.id,
        color: r.color,
        parents: [r.grand_a, r.grand_b].filter((c): c is string => !!c),
        sex: r.sex,
        state: r.status,
        pen: r.status === 'fertile' ? (raising.get(r.id) ?? null) : null,
        serenity: r.stat_serenity,
        endurance: r.stat_endurance,
        maturite: r.stat_maturite,
        amour: r.stat_amour,
        xp: r.xp ?? 0,
        ...(r.received ? { received: true } : {})
      }))
  }
  return { start, wave, focus: new Map(enclos.map((e) => [e.id, JSON.parse(e.focus)])) }
}
