// Live reconciliation: observations from the game → patches for the app. Pure (no IO, no Effect), so
// the whole "game is truth for facts, app is truth for intent" contract is unit-testable.
//
// Rules enforced here:
//  - Identity is the game UUID only. A name is never used to merge two rows (duplicates exist).
//  - Observed facts overwrite: name, sex, colour, grandparents, level, xp, stats, status, existence.
//  - App-only intent is preserved: keeper, plan, settings, parent ids, aliases.
//  - A mount absent from a full snapshot is flagged after MISS_LIMIT snapshots, never deleted.
//  - An expectation mismatch is a recorded deviation, not a fight.
//  - Unmapped bars/gauges are reported, never guessed silently.

import { parseName } from './naming.js'
import { byNameOf, genOf, type Species } from './species.js'

export const MISS_LIMIT = 2

/** Domain primitives mirrored from the backend's `src/domain.ts` so this module stays dependency-free
 *  (core builds before the backend; `src/domain.ts` imports core, not the other way round). */
export type LiveSex = 'M' | 'F'
export type StatKey = 'endurance' | 'maturite' | 'amour' | 'serenity'
export type FuelKey = 'serenityMinus' | 'serenityPlus' | 'endurance' | 'maturite' | 'amour' | 'xp'
export interface LiveStats {
  readonly endurance: number
  readonly maturite: number
  readonly amour: number
  readonly serenity: number
}
const STAT_MAX = 20000
const breedReady = (s: LiveStats): boolean =>
  s.endurance >= STAT_MAX && s.maturite >= STAT_MAX && s.amour >= STAT_MAX

/** Calibration is data, not code: every mapping below is unverified until capture 0.1/0.2 lands. */
export interface LiveCalibration {
  /** bar kind (0..5) → fuel key. Verified: 0 = Serenity−, 5 = Serenity+. 1..3 provisional, 4 = the
   *  unidentified 6th bar (left unmapped on purpose so it shows up in the unmapped report). */
  readonly bars: Readonly<Partial<Record<number, FuelKey>>>
  /** gauge kind (0..2) → stat. Unverified; default is a guess and must be corrected by 0.2. */
  readonly gauges: Readonly<Partial<Record<number, StatKey>>>
}

export const DEFAULT_CALIBRATION: LiveCalibration = {
  // Bar kind → fuel. 0/5 serenity (verified), 3 = endurance (verified 2026-12-14: checking kind 3
  // raised the endurance gauge). 1/2/4 = the remaining bars, still unverified.
  bars: { 0: 'serenityMinus', 5: 'serenityPlus', 3: 'endurance' },
  // Gauge kind → stat. 2 = endurance (verified: it is the gauge the endurance bar raised). 0 and 1
  // from the client's own RideGaugesData (2026-12-14): kind k is ride gauge id k+1, whose serenity
  // window is id1 0..5001 (amour grows on positive serenity), id2 -2000..2000 (maturité, the middle
  // band), id3 -5000..-1 (endurance, negative) — and id3 = kind 2 matches the verified endurance.
  gauges: { 0: 'amour', 1: 'maturite', 2: 'endurance' }
}

/**
 * Bar numbering of the in-process bridge: kind = the client's PaddockGauge enum − 1. Measured
 * 2026-12-14 by switching each bar on alone in a paddock and watching the mounts tick (+20 a tick,
 * the bar draining the same): 1 Slapper = serenity−, 2 Patter = serenity+, 3 Blaster = endurance
 * (only while serenity < 0), 4 DrinkingTrough = maturité, 5 DragoButt = amour, 6 Feeder = XP
 * (+30 a tick; no fuel key, so it stays unmapped). This is NOT the packet protocol's numbering.
 */
export const BRIDGE_CALIBRATION: LiveCalibration = {
  bars: {
    0: 'serenityMinus',
    1: 'serenityPlus',
    2: 'endurance',
    3: 'maturite',
    4: 'amour',
    5: 'xp'
  },
  // Ride gauge keys 0 amour, 1 maturité, 2 endurance: confirmed 2026-12-15 on a-m-d-d (key 2 read
  // 80, key 1 read 60; the game showed endurance 80).
  gauges: DEFAULT_CALIBRATION.gauges
}

export interface ObservedMount {
  readonly uuid: string
  readonly name: string
  readonly sex: LiveSex
  readonly colourId?: number | undefined
  readonly parentColourIds?: ReadonlyArray<number> | undefined
  readonly level?: number | undefined
  readonly xp?: number | undefined
  readonly serenity?: number | undefined
  readonly gauges: ReadonlyArray<{ kind: number; value: number }>
  readonly statusFlag: boolean
  /** Where the game lists it, when the source knows: null = étable, a number = game paddock
   *  index. Absent = no location claim (the packet snapshot never carries one). */
  readonly enclosIndex?: number | null
}

export interface ObservedBar {
  readonly kind: number
  readonly value: number
  readonly position: number
}

export type LiveEvent =
  | {
      readonly kind: 'snapshot'
      readonly mounts: ReadonlyArray<ObservedMount>
      readonly enclos: ReadonlyArray<{ index: number; count: number }>
      /** The source cannot see the whole herd (the bridge only sees the stable and the open
       *  paddock): update what is listed, never count an unlisted mount as missing. */
      readonly partial?: boolean
    }
  | {
      readonly kind: 'tick'
      readonly mount: ObservedMount
      readonly bars: ReadonlyArray<ObservedBar>
      readonly checked: ReadonlyArray<number>
      readonly enclosIndex?: number
    }
  | {
      readonly kind: 'fuel'
      readonly bars: ReadonlyArray<ObservedBar>
      readonly checked: ReadonlyArray<number>
      readonly enclosIndex?: number
    }
  | { readonly kind: 'moved'; readonly uuid: string; readonly destination: number }
  | {
      readonly kind: 'enclos-set'
      readonly enclos: ReadonlyArray<{ index: number; enabled: boolean }>
    }

export interface LiveMount {
  readonly id: number
  readonly gameUuid: string | null
  readonly species: Species
  readonly name: string
  readonly colour: string
  readonly sex: LiveSex
  readonly status: 'sterile' | 'fertile' | 'feconde'
  readonly stats: LiveStats
  readonly keeper: boolean
  readonly enclosId: number | null
  readonly grandparents: ReadonlyArray<string>
  /** Last level / XP the game reported (fingerprint for a relink, see reconcile). */
  readonly level?: number | null
  readonly xp?: number | null
  /** Full snapshots this mount has been missing from, consecutively. */
  readonly missed: number
  /** Came from another player (see the insert patch). */
  readonly received?: boolean
  /** Already reported as "gone?" so we do not re-flag it on every snapshot. */
  readonly gone: boolean
}

export interface LiveEnclos {
  readonly id: number
  readonly gameId: string | null
  readonly fuel: Readonly<Record<FuelKey, number>>
  readonly focus: ReadonlyArray<FuelKey>
}

export interface LiveState {
  readonly mounts: ReadonlyArray<LiveMount>
  readonly enclos: ReadonlyArray<LiveEnclos>
  /** Colour names already unlocked per species. */
  readonly achievements: ReadonlyArray<{ species: Species; colour: string }>
  /** Engine-side expected name per UUID (naming convention), for the rename deviation check. */
  readonly expectedNames: Readonly<Record<string, string>>
  readonly calibration?: LiveCalibration
  /** Uuids the game gave to the children of our own crosses: always new mounts, never a re-issue. */
  readonly born?: ReadonlySet<string>
}

export type Patch =
  | {
      readonly kind: 'update-facts'
      readonly id: number
      readonly fields: {
        readonly name?: string
        readonly sex?: LiveSex
        readonly colour?: string
        readonly level?: number
        readonly xp?: number
        readonly stats?: LiveStats
        readonly status?: 'sterile' | 'fertile' | 'feconde'
        readonly enclosId?: number | null
        readonly grandparents?: ReadonlyArray<string>
      }
    }
  | {
      readonly kind: 'insert'
      readonly uuid: string
      readonly species: Species
      readonly name: string
      readonly sex: LiveSex
      readonly colour: string
      readonly status: 'sterile' | 'fertile' | 'feconde'
      readonly stats: LiveStats
      readonly level?: number
      readonly xp?: number
      readonly grandparents: ReadonlyArray<string>
      readonly enclosId: number | null
      /** Of generation 2 or higher and no child of one of our crosses: bought or given. If the end
       *  of its cross is only stored later, linkBreedChildren takes this back. */
      readonly received?: boolean
    }
  | { readonly kind: 'miss'; readonly id: number; readonly missed: number; readonly gone: boolean }
  | {
      readonly kind: 'enclos-fuel'
      readonly enclosId: number
      readonly fuel: Readonly<Record<FuelKey, number>>
      readonly focus: ReadonlyArray<FuelKey>
      readonly observedAt: number
    }
  | { readonly kind: 'enclos-seen'; readonly index: number; readonly enabled: boolean }
  | {
      readonly kind: 'unlock-achievement'
      readonly species: Species
      readonly colour: string
      /** The first mount seen of it. */
      readonly uuid: string
    }
  | { readonly kind: 'done-move'; readonly id: number }
  /** The game now reports this known mount under another uuid (see reconcile): re-anchor it. */
  | { readonly kind: 'relink'; readonly id: number; readonly uuid: string }
  | { readonly kind: 'mark-alive'; readonly id: number }

export interface Deviation {
  readonly uuid: string
  readonly field: 'name' | 'status' | 'location' | 'colour'
  readonly expected: string
  readonly observed: string
}

export interface ReconcileResult {
  readonly patches: ReadonlyArray<Patch>
  readonly unmatched: ReadonlyArray<{ uuid: string; reason: string }>
  readonly deviations: ReadonlyArray<Deviation>
  /** Bars/gauges whose kind has no calibration entry — reported once per distinct kind. */
  readonly unmapped: ReadonlyArray<{ gauge?: number; bar?: number }>
}

/** A re-issued uuid whose level/XP came back lower (at most RELINK_LEVEL_DROP levels) still pairs
 *  with a row when endurance + maturité + amour are within this much of the row's (a raised mount
 *  gains a few hundred amour between reads; a different mount is thousands away). */
const RELINK_XP_DROP_GAUGE_GAP = 1500
const RELINK_LEVEL_DROP = 5

const EMPTY = (): Record<StatKey, number> => ({ endurance: 0, maturite: 0, amour: 0, serenity: 0 })

const statsFrom = (
  previous: LiveStats | undefined,
  gauges: ReadonlyArray<{ kind: number; value: number }>,
  serenity: number | undefined,
  calib: LiveCalibration
): { stats: LiveStats; unmapped: number[] } => {
  const stats: Record<StatKey, number> = { ...(previous ?? EMPTY()) }
  const unmapped: number[] = []
  for (const g of gauges) {
    const key = calib.gauges[g.kind]
    if (!key) {
      unmapped.push(g.kind)
      continue
    }
    stats[key] = Math.max(0, Math.min(g.value, 20000))
  }
  if (serenity !== undefined) stats.serenity = serenity
  return { stats, unmapped }
}

/** Status from the record flag. The flag is the stérile marker (verified 2026-12-14: every flagged
 *  mount is full-gauge and the game shows them stérile; 17 full-gauge mounts without it are féconde).
 *
 *  The flag is authoritative only together with the gauges of the SAME record: a record that carries
 *  its gauges is complete (every snapshot and tick record seen so far carries all three), so its
 *  flag — present or absent — is the game's word. A record without gauges is partial: its missing
 *  flag proves nothing, and remembered gauges must never promote anyone (a stérile mount holds 20 000
 *  forever), so the previous status stands. */
const statusFrom = (
  flag: boolean,
  recordHasGauges: boolean,
  stats: LiveStats,
  previous: LiveMount['status'] | undefined
): LiveMount['status'] => {
  if (flag) return 'sterile'
  if (!recordHasGauges && previous) return previous
  return breedReady(stats) ? 'feconde' : 'fertile'
}

const fuelFrom = (
  bars: ReadonlyArray<ObservedBar>,
  checked: ReadonlyArray<number>,
  calib: LiveCalibration
): { fuel: Record<FuelKey, number>; focus: FuelKey[]; unmapped: number[] } => {
  const fuel: Record<FuelKey, number> = {
    serenityMinus: 0,
    serenityPlus: 0,
    endurance: 0,
    maturite: 0,
    amour: 0,
    xp: 0
  }
  const focus: FuelKey[] = []
  const unmapped: number[] = []
  for (const bar of bars) {
    const key = calib.bars[bar.kind]
    if (!key) {
      unmapped.push(bar.kind)
      continue
    }
    fuel[key] = bar.value
    if (checked.includes(bar.position)) focus.push(key)
  }
  return { fuel, focus, unmapped }
}

/** Resolve the species+colour of an observation: colour id first, name convention as fallback. */
const resolveColor = (
  species: Species,
  colourId: number | undefined,
  parentIds: ReadonlyArray<number> | undefined,
  name: string,
  idToName: (id: number) => string | undefined
): { colour: string; grandparents: string[] } => {
  const colour =
    (colourId !== undefined ? idToName(colourId) : undefined) ??
    parseName(species, name)?.color ??
    ''
  const grandparents = (parentIds ?? [])
    .map((id) => idToName(id))
    .filter((c): c is string => !!c && byNameOf(species).has(c))
  return { colour, grandparents }
}

/**
 * Fold one observation into patches. `species` is the species of the session (a connection is one
 * character; the app runs one live session per species).
 */
export function reconcile(
  state: LiveState,
  species: Species,
  event: LiveEvent,
  now: number,
  idToName: (id: number) => string | undefined
): ReconcileResult {
  const calib = state.calibration ?? DEFAULT_CALIBRATION
  const byUuid = new Map(
    state.mounts.filter((m) => m.gameUuid).map((m) => [m.gameUuid as string, m])
  )
  const byEnclosGameId = new Map(
    state.enclos.filter((e) => e.gameId).map((e) => [e.gameId as string, e])
  )
  const unlocked = new Set(state.achievements.map((a) => `${a.species}:${a.colour}`))
  const patches: Patch[] = []
  const unmatched: Array<{ uuid: string; reason: string }> = []
  const deviations: Deviation[] = []
  const unmapped: Array<{ gauge?: number; bar?: number }> = []

  // Uuids this event lists: a known mount listed under its own uuid is not a relink candidate.
  const listed = new Set(
    event.kind === 'snapshot'
      ? event.mounts.map((m) => m.uuid)
      : event.kind === 'tick'
        ? [event.mount.uuid]
        : []
  )
  const relinked = new Set<number>()
  /**
   * Unknown uuids that are a mount we already have. The client re-issues uuids (seen 2026-12-14:
   * paddock rides when the breeding window is reopened, and the whole stable between sessions —
   * which once left 66 duplicate rows, the old ones flagged "plus en jeu"). An unknown uuid must
   * never become a new row while it may be one of ours, so before any insert:
   * - candidates are linked mounts of the same species, name, colour and sex that this event does
   *   not list under their own uuid (gone ones included: that is how they come back);
   * - a candidate with equal level and XP (both known) pairs with it when it is the only one;
   * - in a whole-herd read every candidate is truly unlisted, so the rest pair in level/XP order —
   *   XP never goes down, so an old row pairs only with a new one at or above it;
   * - in a partial read a candidate may just sit in a paddock we did not see: an unknown uuid that
   *   still has one is held back (unmatched) until a whole-herd read settles it.
   * - twins (same name, colour, sex, level and XP: fresh unnamed captures) pair by their gauges:
   *   a raised mount is never swapped with an unraised twin (2026-12-17: five built captures were
   *   swapped with five from the étable after a restart, and the wave pulled them out of their
   *   enclos).
   * - gauges alone do not tell raised mounts apart: they grow on the server while the client is
   *   frozen or closed (2026-12-25: 71 rows of 170 swapped after a restart, 18 of them in enclos,
   *   and 39 moves made for nothing). The parents' colours never change, so they must agree. Serenity
   *   only moves in an enclos with a serenity bar on, so an equal one goes first, then the same
   *   enclos, then the closest gauges.
   * - a child of our own cross (state.born) is new whatever it looks like, and a partial read never
   *   gives away the row of a mount in an enclos it does not show (2026-12-22: crosses now go on
   *   while the enclos are full; 3 newborns of 22 took the row of a level 1 twin being raised, which
   *   sent the groups of two enclos back to calm).
   * Only an unknown uuid with no candidate left is inserted.
   */
  const relinkPlan = new Map<string, LiveMount>()
  const heldBack = new Set<string>()
  {
    const complete = event.kind === 'snapshot' && !event.partial
    const observed =
      event.kind === 'snapshot' ? event.mounts : event.kind === 'tick' ? [event.mount] : []
    const twinKey = (name: string, colour: string, sex: string) =>
      `${name}\u0000${colour}\u0000${sex}`
    const parentsKey = (colours: ReadonlyArray<string>) =>
      colours.length === 2 ? [...colours].sort().join('\u0000') : undefined
    const parentsOf = new Map<string, string | undefined>()
    /** Parents' colours known on both sides: do they agree? undefined = not known. */
    const sameParents = (m: ObservedMount, o: LiveMount) => {
      const [now, before] = [parentsOf.get(m.uuid), parentsKey(o.grandparents)]
      return now && before ? now === before : undefined
    }
    const sameSerenity = (m: ObservedMount, o: LiveMount) => m.serenity === o.stats.serenity
    const sameEnclos = (m: ObservedMount, o: LiveMount) =>
      typeof m.enclosIndex === 'number' &&
      o.enclosId !== null &&
      byEnclosGameId.get(String(m.enclosIndex))?.id === o.enclosId
    const fresh = new Map<string, Array<{ m: ObservedMount }>>()
    for (const m of observed) {
      if (byUuid.has(m.uuid) || state.born?.has(m.uuid)) continue
      const { colour, grandparents } = resolveColor(
        species,
        m.colourId,
        m.parentColourIds,
        m.name,
        idToName
      )
      if (!colour) continue
      parentsOf.set(m.uuid, parentsKey(grandparents))
      const k = twinKey(m.name, colour, m.sex)
      fresh.set(k, [...(fresh.get(k) ?? []), { m }])
    }
    const olds = new Map<string, LiveMount[]>()
    for (const k of state.mounts) {
      if (!k.gameUuid || listed.has(k.gameUuid) || k.species !== species) continue
      const key = twinKey(k.name, k.colour, k.sex)
      if (fresh.has(key)) olds.set(key, [...(olds.get(key) ?? []), k])
    }
    const shown = new Set(observed.map((m) => String(m.enclosIndex ?? '')))
    const outOfSight = (o: LiveMount) =>
      !complete &&
      o.enclosId !== null &&
      !shown.has(state.enclos.find((e) => e.id === o.enclosId)?.gameId ?? '?')
    const known = (n: number | null | undefined): n is number => typeof n === 'number'
    const rank = (a: { level?: number | null | undefined; xp?: number | null | undefined }) =>
      (known(a.level) ? a.level : -1) * 1e12 + (known(a.xp) ? a.xp : -1)
    // How far a row's last gauges are from what the game shows now (lower = likelier the same).
    const gaugeGap = (m: ObservedMount, o: LiveMount) => {
      const now = statsFrom(o.stats, m.gauges, m.serenity, calib).stats
      return (
        Math.abs(now.endurance - o.stats.endurance) +
        Math.abs(now.maturite - o.stats.maturite) +
        Math.abs(now.amour - o.stats.amour)
      )
    }
    for (const [key, news] of fresh) {
      let left = olds.get(key) ?? []
      if (!left.length) continue
      let rest: ObservedMount[] = []
      for (const { m } of news) {
        const same = left.filter(
          (o) =>
            known(m.level) &&
            known(m.xp) &&
            o.level === m.level &&
            o.xp === m.xp &&
            sameParents(m, o) !== false
        )
        // Twins: the one whose gauges and serenity match, when exactly one does.
        const twin =
          same.length > 1 ? same.filter((o) => gaugeGap(m, o) === 0 && sameSerenity(m, o)) : same
        if (twin.length === 1 && !outOfSight(twin[0]!)) {
          relinkPlan.set(m.uuid, twin[0])
          left = left.filter((o) => o !== twin[0])
        } else rest.push(m)
      }
      if (complete) {
        // Every allowed pair (XP never goes down), in the order above, then the lowest rank.
        const lone = left.length === 1 && rest.length === 1
        const pairs: Array<{ m: ObservedMount; o: LiveMount; unlike: number; gap: number }> = []
        for (const m of rest)
          for (const o of left) {
            const parents = sameParents(m, o)
            if (parents === false) continue
            const gap = gaugeGap(m, o)
            const unlike = (sameSerenity(m, o) ? 0 : 2) + (sameEnclos(m, o) ? 0 : 1)
            if (
              known(m.level) && known(m.xp) && known(o.level) && known(o.xp)
                ? (o.level <= m.level && o.xp <= m.xp) ||
                  // Level and XP can come back lower after a restart (2026-12-18: six raised wave
                  // members re-issued up to 3 levels / ~2500 XP below their rows, amour a little
                  // higher): a small drop with matching gauges is still the same mount, and so is
                  // one with the same parents and serenity, however long its gauges grew.
                  (o.level - m.level <= RELINK_LEVEL_DROP &&
                    m.gauges.length >= 3 &&
                    (gap <= RELINK_XP_DROP_GAUGE_GAP || (parents === true && sameSerenity(m, o))))
                : lone
            )
              pairs.push({ m, o, unlike, gap })
          }
        pairs.sort(
          (a, b) =>
            a.unlike - b.unlike || a.gap - b.gap || rank(a.m) - rank(b.m) || rank(a.o) - rank(b.o)
        )
        const usedM = new Set<ObservedMount>()
        const usedO = new Set<LiveMount>()
        for (const p of pairs) {
          if (usedM.has(p.m) || usedO.has(p.o)) continue
          usedM.add(p.m)
          usedO.add(p.o)
          relinkPlan.set(p.m.uuid, p.o)
        }
        left = left.filter((o) => !usedO.has(o))
        rest = rest.filter((m) => !usedM.has(m))
      } else if (left.length) {
        for (const m of rest) heldBack.add(m.uuid)
      }
    }
  }

  const observe = (m: ObservedMount, enclosId?: number | null) => {
    let known = byUuid.get(m.uuid)
    const { colour, grandparents } = resolveColor(
      species,
      m.colourId,
      m.parentColourIds,
      m.name,
      idToName
    )
    if (!known && heldBack.has(m.uuid)) {
      unmatched.push({
        uuid: m.uuid,
        reason: 'maybe a re-issued uuid: waiting for a whole-herd read'
      })
      return
    }
    if (!known) {
      const again = relinkPlan.get(m.uuid)
      if (again) {
        relinked.add(again.id)
        byUuid.set(m.uuid, again)
        patches.push({ kind: 'relink', id: again.id, uuid: m.uuid })
        known = again
      }
    }
    const { stats, unmapped: gaugeGaps } = statsFrom(known?.stats, m.gauges, m.serenity, calib)
    if (gaugeGaps.length) unmapped.push(...gaugeGaps.map((gauge) => ({ gauge })))
    const status = statusFrom(m.statusFlag, m.gauges.length > 0, stats, known?.status)

    // The game's succès asks for a birth. Generation 1 has none: captured is as good.
    const received = known
      ? !!known.received && !state.born?.has(m.uuid)
      : !!colour && genOf(species, colour) > 1 && !state.born?.has(m.uuid)
    if (
      colour &&
      !received &&
      byNameOf(species).has(colour) &&
      !unlocked.has(`${species}:${colour}`)
    ) {
      unlocked.add(`${species}:${colour}`)
      patches.push({ kind: 'unlock-achievement', species, colour, uuid: m.uuid })
    }

    if (!known) {
      if (!colour) {
        unmatched.push({ uuid: m.uuid, reason: 'unknown colour' })
        return
      }
      patches.push({
        kind: 'insert',
        uuid: m.uuid,
        species,
        name: m.name,
        sex: m.sex,
        colour,
        status,
        stats,
        ...(m.level !== undefined ? { level: m.level } : {}),
        ...(m.xp !== undefined ? { xp: m.xp } : {}),
        grandparents,
        enclosId: enclosId ?? null,
        ...(received ? { received: true } : {})
      })
      return
    }

    patches.push({
      kind: 'update-facts',
      id: known.id,
      fields: {
        name: m.name,
        sex: m.sex,
        ...(colour ? { colour } : {}),
        ...(m.level !== undefined ? { level: m.level } : {}),
        ...(m.xp !== undefined ? { xp: m.xp } : {}),
        stats,
        status,
        ...(grandparents.length ? { grandparents } : {}),
        ...(enclosId !== undefined && enclosId !== known.enclosId ? { enclosId } : {})
      }
    })
    if (known.missed > 0 || known.gone) patches.push({ kind: 'mark-alive', id: known.id })

    const expected = state.expectedNames[m.uuid]
    if (expected && m.name !== expected) {
      deviations.push({ uuid: m.uuid, field: 'name', expected, observed: m.name })
    }
  }

  switch (event.kind) {
    case 'snapshot': {
      const seen = new Set(event.mounts.map((m) => m.uuid))
      for (const m of event.mounts) {
        // A paddock we have no enclos row for yet makes no claim (never fall back to the étable).
        const where =
          m.enclosIndex === undefined
            ? undefined
            : m.enclosIndex === null
              ? null
              : byEnclosGameId.get(String(m.enclosIndex))?.id
        observe(m, where)
      }
      for (const known of event.partial ? [] : state.mounts) {
        if (!known.gameUuid || seen.has(known.gameUuid) || relinked.has(known.id)) continue
        // Never seen in any snapshot since linking = still fresh; count only real disappearances.
        const missed = known.missed + 1
        if (missed >= MISS_LIMIT && !known.gone) {
          patches.push({ kind: 'miss', id: known.id, missed, gone: true })
        } else if (!known.gone && missed !== known.missed) {
          patches.push({ kind: 'miss', id: known.id, missed, gone: false })
        }
      }
      for (const e of event.enclos) {
        const enclos = byEnclosGameId.get(String(e.index))
        if (enclos) {
          // Occupancy alone does not name mounts; it only bounds capacity.
          patches.push({
            kind: 'enclos-fuel',
            enclosId: enclos.id,
            fuel: enclos.fuel,
            focus: enclos.focus,
            observedAt: now
          })
        }
      }
      break
    }
    case 'moved': {
      const known = byUuid.get(event.uuid)
      const enclosId =
        event.destination === 0 ? null : (byEnclosGameId.get(String(event.destination))?.id ?? null)
      if (!known) {
        unmatched.push({ uuid: event.uuid, reason: 'move of unknown mount' })
        break
      }
      patches.push({ kind: 'update-facts', id: known.id, fields: { enclosId } })
      patches.push({ kind: 'done-move', id: known.id })
      break
    }
    case 'tick': {
      observe(
        event.mount,
        event.enclosIndex === undefined
          ? undefined
          : (byEnclosGameId.get(String(event.enclosIndex))?.id ?? null)
      )
      if (event.enclosIndex !== undefined) {
        const enclos = byEnclosGameId.get(String(event.enclosIndex))
        const { fuel, focus, unmapped: barGaps } = fuelFrom(event.bars, event.checked, calib)
        if (barGaps.length) unmapped.push(...barGaps.map((bar) => ({ bar })))
        if (enclos)
          patches.push({ kind: 'enclos-fuel', enclosId: enclos.id, fuel, focus, observedAt: now })
      }
      break
    }
    case 'fuel': {
      if (event.enclosIndex === undefined) break
      const enclos = byEnclosGameId.get(String(event.enclosIndex))
      const { fuel, focus, unmapped: barGaps } = fuelFrom(event.bars, event.checked, calib)
      if (barGaps.length) unmapped.push(...barGaps.map((bar) => ({ bar })))
      if (enclos)
        patches.push({ kind: 'enclos-fuel', enclosId: enclos.id, fuel, focus, observedAt: now })
      break
    }
    case 'enclos-set': {
      // Enclos identity is binding data; the caller links/creates the enclos rows.
      for (const e of event.enclos)
        patches.push({ kind: 'enclos-seen', index: e.index, enabled: e.enabled })
      break
    }
  }

  return { patches, unmatched, deviations, unmapped }
}
