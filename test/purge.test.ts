import { type PurgeRow, purgeable } from '@dd/core'
import { describe, expect, it } from 'vitest'

const H = 3_600_000
const NOW = 100 * H
const row = (id: number, over: Partial<PurgeRow> = {}): PurgeRow => ({
  id,
  gone: true,
  keeper: false,
  gameUuid: null,
  syncedAt: NOW - 2 * H,
  ...over
})
const reads = (n: number, after: number) =>
  Array.from({ length: n }, (_, i) => after + 1000 * (i + 1))

describe('purgeable', () => {
  it('deletes rows a confirmed cloning consumed', () => {
    const r = purgeable({
      rows: [row(1)],
      consumed: new Set([1]),
      completeReads: [],
      listed: new Set(),
      now: NOW
    })
    expect(r.purge).toEqual([{ id: 1, why: 'clone' }])
  })
  it('a consumed row still holding a uuid is judged as stale, not by the clone', () => {
    const r = purgeable({
      rows: [row(1, { gameUuid: 'u1' })],
      consumed: new Set([1]),
      completeReads: [],
      listed: new Set(),
      now: NOW
    })
    expect(r.purge).toEqual([])
  })
  it('deletes stale rows only after enough whole-herd reads and time', () => {
    const base = { consumed: new Set<number>(), listed: new Set<string>(), now: NOW }
    const old = row(2, { gameUuid: 'u2' })
    expect(purgeable({ ...base, rows: [old], completeReads: reads(3, NOW - 2 * H) }).purge).toEqual(
      [{ id: 2, why: 'stale' }]
    )
    expect(purgeable({ ...base, rows: [old], completeReads: reads(2, NOW - 2 * H) }).purge).toEqual(
      []
    )
    expect(
      purgeable({ ...base, rows: [old], completeReads: reads(3, NOW - 3 * H - 10_000) }).purge
    ).toEqual([]) // reads before last seen
    const recent = row(3, { syncedAt: NOW - 60_000 })
    expect(
      purgeable({ ...base, rows: [recent], completeReads: reads(5, NOW - 60_000) }).purge
    ).toEqual([])
  })
  it('never keepers, rows not gone, or a uuid the game lists', () => {
    const r = purgeable({
      rows: [row(1, { keeper: true }), row(2, { gone: false }), row(3, { gameUuid: 'u3' })],
      consumed: new Set([1, 2, 3]),
      completeReads: reads(9, 0),
      listed: new Set(['u3']),
      now: NOW
    })
    expect(r.purge).toEqual([])
  })
})
