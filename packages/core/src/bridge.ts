// Bridge state → reconcile events. The in-process bridge (packages/bridge) reads the client's own
// objects; the companion flattens them into a BridgeState and posts it. This module turns that
// into the same LiveEvents the packet path produces, so reconcile stays the only place that decides
// what changes. Pure — no IO.
//
// Facts established against the live client on 2026-12-14 (see HANDOFF_NATIVE.md §4b):
//  - ride colour id and parent colour ids share the protocol's id space (colourIdToName applies);
//  - ride gauge keys 0/1/2 are the protocol's gauge kinds;
//  - the ride's fertility boolean is false exactly on the stérile mounts;
//  - bar kinds here are the client's PaddockGauge enum − 1, a numbering of their own: reconcile
//    bridge events with BRIDGE_CALIBRATION (measured), not the packet calibration.

import type { LiveEvent, LiveSex, ObservedBar, ObservedMount } from './live.js'

export interface BridgeRide {
  readonly uuid: string
  readonly name: string
  /** The client's family label, e.g. "Dragodinde Ébène et Indigo" — used to split species. */
  readonly family: string
  readonly sex: LiveSex
  readonly level: number
  readonly xp: number
  readonly serenity: number
  readonly colourId: number
  /** Parent colour ids; empty for a captured mount (the client reports 0/0). */
  readonly parentColourIds: ReadonlyArray<number>
  /** Protocol gauge kind → value. */
  readonly gauges: ReadonlyArray<{ kind: number; value: number }>
  /** False = stérile. */
  readonly fertile: boolean
  /** Where the client lists it. 'paddock' without an index means "in a paddock we cannot name". */
  readonly location:
    | { readonly kind: 'stable' }
    | { readonly kind: 'paddock'; readonly index?: number }
}

export interface BridgeOpenPaddock {
  /** Game paddock index (1..6). */
  readonly index: number
  /** Protocol bar kind → fuel value. */
  readonly bars: ReadonlyArray<{ kind: number; value: number }>
  /** Protocol bar kinds currently checked. */
  readonly checked: ReadonlyArray<number>
}

export interface BridgeState {
  readonly rides: ReadonlyArray<BridgeRide>
  /** The paddock whose details the client currently holds (only one at a time), if any. */
  readonly openPaddock: BridgeOpenPaddock | null
  /** Paddock tabs and whether each is unlocked. */
  readonly paddocks: ReadonlyArray<{ index: number; enabled: boolean }>
  /** Mounts per paddock, every paddock (open or not), all species — the client's own count. */
  readonly paddockCounts?: ReadonlyArray<{ index: number; count: number }>
  /** Other paddocks opened one after another during this read (a survey): their bars, and their
   *  rides are in `rides` with their index. */
  readonly surveyed?: ReadonlyArray<BridgeOpenPaddock>
  readonly readAt: number
}

/** Does a ride belong to the species whose label is given (case/accent-insensitive prefix)? */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
export const rideOfSpecies = (ride: Pick<BridgeRide, 'family'>, speciesLabel: string): boolean =>
  fold(ride.family).startsWith(fold(speciesLabel))

/**
 * Does this read see the whole herd? The client lists only the stable and the open paddock (plus,
 * in a survey, each paddock opened in turn), so the read is complete exactly when every paddock it
 * saw lists as many rides as the client counts there, and every paddock it did not see is empty.
 * Without counts it is never complete.
 */
export const readIsComplete = (state: BridgeState): boolean => {
  if (!state.paddockCounts) return false
  const seen = new Set(
    [state.openPaddock?.index, ...(state.surveyed ?? []).map((p) => p.index)].filter(
      (i): i is number => i !== undefined
    )
  )
  const listed = (index: number) =>
    state.rides.filter((r) => r.location.kind === 'paddock' && r.location.index === index).length
  return state.paddockCounts.every((p) =>
    seen.has(p.index) ? p.count === listed(p.index) : p.count === 0
  )
}

/**
 * Turn one bridge read into reconcile events, in the order they must be applied:
 * enclos tabs first (so a newly seen paddock exists before anything names it), then the herd
 * snapshot (facts + location), then the open paddock's fuel and checked bars.
 *
 * Returns no snapshot when no ride of the species was read: an empty list is far more likely a read
 * failure than a herd that vanished, and a snapshot would start counting every mount as missing.
 */
export function bridgeEvents(state: BridgeState, speciesLabel: string): LiveEvent[] {
  const events: LiveEvent[] = []
  const enabled = state.paddocks.filter((p) => p.enabled)
  if (enabled.length) events.push({ kind: 'enclos-set', enclos: enabled })

  const rides = state.rides.filter((r) => rideOfSpecies(r, speciesLabel))
  if (rides.length) {
    const mounts: ObservedMount[] = rides.map((r) => ({
      uuid: r.uuid,
      name: r.name,
      sex: r.sex,
      colourId: r.colourId,
      ...(r.parentColourIds.length ? { parentColourIds: r.parentColourIds } : {}),
      level: r.level,
      xp: r.xp,
      serenity: r.serenity,
      gauges: r.gauges,
      statusFlag: !r.fertile,
      ...(r.location.kind === 'stable'
        ? { enclosIndex: null }
        : r.location.index !== undefined
          ? { enclosIndex: r.location.index }
          : {})
    }))
    // Occupancy per paddock, only where every ride's paddock is known.
    const counts = new Map<number, number>()
    for (const r of rides)
      if (r.location.kind === 'paddock' && r.location.index !== undefined)
        counts.set(r.location.index, (counts.get(r.location.index) ?? 0) + 1)
    events.push({
      kind: 'snapshot',
      // The client only lists the stable and the open paddock: while another paddock holds
      // mounts, those are simply not visible, so the snapshot must not count anyone missing.
      partial: !readIsComplete(state),
      mounts,
      enclos: [...counts].map(([index, count]) => ({ index, count }))
    })
  }

  // Bars of every paddock this read saw: the open one, then any surveyed.
  for (const p of [...(state.surveyed ?? []), ...(state.openPaddock ? [state.openPaddock] : [])]) {
    const bars: ObservedBar[] = p.bars.map((b, position) => ({ ...b, position }))
    const checked = bars.filter((b) => p.checked.includes(b.kind)).map((b) => b.position)
    events.push({ kind: 'fuel', bars, checked, enclosIndex: p.index })
  }
  return events
}

/** What the app has asked the game to do and the game has not confirmed yet. */
export interface PendingIntents {
  /** Mounts with a move queued or in flight. */
  readonly moving: ReadonlySet<string>
  /** Game paddocks with a bar change queued or in flight. */
  readonly barsOf: ReadonlySet<number>
  /** Mounts with a rename queued or in flight → the name asked for. */
  readonly renaming?: ReadonlyMap<string, string>
}

/**
 * Keep a read from undoing what the player just asked for. The companion reads the game before it
 * acts, so the read right after a drag still shows the old place: without this the app would snap
 * the mount back until the move lands. Moving mounts keep their facts but make no location claim;
 * a paddock with a pending bar change skips its fuel/bars update. Both resume once acked.
 */
export function holdIntents(
  events: ReadonlyArray<LiveEvent>,
  pending: PendingIntents
): LiveEvent[] {
  return events.flatMap((e): LiveEvent[] => {
    const renaming = pending.renaming ?? new Map<string, string>()
    if (e.kind === 'snapshot' && (pending.moving.size || renaming.size))
      return [
        {
          ...e,
          mounts: e.mounts.map((m) => {
            const named = renaming.has(m.uuid) ? { ...m, name: renaming.get(m.uuid) as string } : m
            if (!pending.moving.has(m.uuid)) return named
            const { enclosIndex: _held, ...rest } = named
            return rest
          })
        }
      ]
    if (e.kind === 'fuel' && e.enclosIndex !== undefined && pending.barsOf.has(e.enclosIndex))
      return []
    return [e]
  })
}
