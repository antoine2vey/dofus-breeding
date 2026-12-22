// Which "gone" rows can be deleted from the database: only those the game has proven are no longer
// in it. Pure.
//
//   - consumed by a cloning: a confirmed clone command named this row as the ride the game dropped
//     (its uuid was cleared when the outcome was applied, so no read can bring it back);
//   - stale: flagged gone by reconcile, and since it was last seen the herd was read whole at least
//     `minCompleteReads` times, over at least `minAgeMs`, and none listed it — not under its uuid
//     (that would have marked it alive) nor under a re-issued one (a whole-herd read relinks those).
//
// Never a keeper, never a row that is not flagged gone, never one still linked to a uuid the latest
// read lists. Children keep their grandparent colours (what naming and odds use); the deleted
// parent's id is cleared from them.

export interface PurgeRow {
  readonly id: number
  readonly gone: boolean
  readonly keeper: boolean
  readonly gameUuid: string | null
  /** Last time a read showed it (or its outcome was applied). */
  readonly syncedAt: number | null
}

export interface PurgeInput {
  readonly rows: ReadonlyArray<PurgeRow>
  /** Row ids a confirmed clone command recorded as consumed. */
  readonly consumed: ReadonlySet<number>
  /** Times of whole-herd reads. */
  readonly completeReads: ReadonlyArray<number>
  /** Uuids the latest read lists. */
  readonly listed: ReadonlySet<string>
  readonly now: number
  readonly minCompleteReads?: number
  readonly minAgeMs?: number
}

export interface PurgeChoice {
  readonly id: number
  readonly why: 'clone' | 'stale'
}

export function purgeable(i: PurgeInput): {
  readonly purge: PurgeChoice[]
  readonly kept: Array<{ id: number; why: string }>
} {
  const minReads = i.minCompleteReads ?? 3
  const minAge = i.minAgeMs ?? 3_600_000
  const purge: PurgeChoice[] = []
  const kept: Array<{ id: number; why: string }> = []
  for (const r of i.rows) {
    if (!r.gone) continue
    if (r.keeper) {
      kept.push({ id: r.id, why: 'keeper' })
      continue
    }
    if (r.gameUuid && i.listed.has(r.gameUuid)) {
      kept.push({ id: r.id, why: 'still listed by the game' })
      continue
    }
    if (i.consumed.has(r.id) && !r.gameUuid) {
      purge.push({ id: r.id, why: 'clone' })
      continue
    }
    const since = r.syncedAt ?? 0
    const reads = i.completeReads.filter((t) => t > since).length
    if (i.now - since < minAge)
      kept.push({ id: r.id, why: `gone for less than ${Math.round(minAge / 60_000)} min` })
    else if (reads < minReads)
      kept.push({ id: r.id, why: `${reads}/${minReads} whole-herd reads since last seen` })
    else purge.push({ id: r.id, why: 'stale' })
  }
  return { purge, kept }
}
