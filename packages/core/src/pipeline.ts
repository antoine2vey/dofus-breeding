// Raising pipeline: mounts taken from fertile to féconde. Each enclos raises its own group and goes
// through the phases by itself, so a slow enclos (a bar at the 20 step, a bar click that failed)
// delays nobody else (2026-12-22: over three 50-mount cycles the whole wave waited 27 to 56 min per
// cycle for its slowest enclos).
//
//   calm   serenity into [−1500, −1]: the Slapper (serenity−) for mounts above −1, the Patter
//          (serenity+) for mounts below −1500. Endurance only rises while serenity is in
//          [−5000, −1] and maturité only in [−2000, +2000], so this band feeds both.
//   build  endurance + maturité to 20000.
//   warm   serenity to +1 or more with the Patter: amour only rises while serenity is above 0.
//   love   amour + XP until amour reaches 20000.
//   done   every mount of the group is féconde: they all come out and the enclos is free.
//
// The state machine, one per enclos (WaveGroup): what a mount needs next is a function of its
// observed stats (mountPhase), and a group is in the earliest phase any of its mounts needs. It
// changes phase once all of them were read recently; `done` is final. The wave is the set of its
// groups; `Wave.phase` is a summary, the earliest phase still running.
//
// A serenity bar moves every mount in the enclos alike, so mounts of similar serenity are put
// together: one bar then brings them all into the band and nobody moves. Only a group too spread for
// the band takes some out meanwhile (calmFix): those the bar would push past it wait in the étable.
// A mount off its window in a later phase is fixed the same way, inside its own group: no group
// ever needs another enclos, so none can wait on one. Otherwise mounts go in once and come out once
// (decided 2026-12-15: the round trip étable → enclos between phases cost 80 moves for nothing).
// The thresholds are one-sided on purpose: overshooting −1 (down to −2000) or +1 (up to +5000)
// keeps every stat of the next phase rising, so a late read only costs a few ticks.
//
// Pure: one call = one step from the synced state. The caller turns the moves and bar changes
// into game commands, and calls again on the next read.

import type { FuelKey } from './live.js'
import { FUEL_STEPS } from './refuel.js'

export const WAVE_STAT_MAX = 20000
/** 2026-12-21: −100 → −1 (and warm +100 → +1): right on the edges of the windows, no margin. */
export const CALM_HIGH = -1 // calm: at or below this…
/** …and at or above this. Maturité's window starts at −2000; a mount released right on that edge
 *  was seen not to gain maturité, so mounts coming up stop 500 inside it. */
export const CALM_LOW = -1500
/** How far below CALM_LOW a mount may drift before it needs a fix: a mount going down overshoots by
 *  what the bar does until the next read, and still gains maturité down to −1999. */
const CALM_DRIFT = 400
/** Maturité's window ends at +2000: the same margin on the high side. */
export const MATURITE_HIGH = 1500
export const WARM_AT = 1 // warm: at or above this
export const ENCLOS_SLOTS = 10
/** A decision about a mount needs a read this recent. */
export const WAVE_FRESH_MS = 3 * 60_000
/** Amour an enclos must still have to gain for riders to go in: under this they would come out
 *  again within 17 min. */
export const RIDER_MIN_LEFT = 3000

export type WavePhase = 'calm' | 'build' | 'warm' | 'love' | 'done'
export const WAVE_PHASES: ReadonlyArray<WavePhase> = ['calm', 'build', 'warm', 'love', 'done']
const rank = (p: WavePhase) => WAVE_PHASES.indexOf(p)
const earliest = (phases: ReadonlyArray<WavePhase>): WavePhase =>
  phases.reduce((a, b) => (rank(b) < rank(a) ? b : a), 'done' as WavePhase)

/** Phase names as the app shows them. */
export const PHASE_FR: Readonly<Record<WavePhase, string>> = {
  calm: 'calme',
  build: 'endurance + maturité',
  warm: 'sérénité +',
  love: 'amour',
  done: 'terminée'
}

export interface WaveStats {
  readonly endurance: number
  readonly maturite: number
  readonly amour: number
  readonly serenity: number
}

export interface WaveMount {
  readonly id: number
  readonly name: string
  /** Linked to the game: only these can be moved. */
  readonly linked: boolean
  readonly enclosId: number | null
  readonly stats: WaveStats
  /** When the game last showed this mount (ms), null if never. */
  readonly syncedAt: number | null
  /** Crossed already: nothing raises it any more. */
  readonly sterile?: boolean
}

export interface WaveEnclos {
  readonly id: number
  /** Bound to a game paddock: only these are driven. */
  readonly bound: boolean
  readonly focus: ReadonlyArray<FuelKey>
}

/** One enclos and the mounts it raises together. */
export interface WaveGroup {
  readonly enclosId: number
  readonly phase: WavePhase
  readonly phaseAt: number
  readonly mountIds: ReadonlyArray<number>
}

export interface Wave {
  /** The earliest phase a group is in; done once every group is. */
  readonly phase: WavePhase
  readonly phaseAt: number
  /** The mounts of every group. */
  readonly mountIds: ReadonlyArray<number>
  /** At most one per enclos. Absent on a wave stored before 2026-12-22, when the whole wave had one
   *  phase: the next step works the groups out of where its mounts are (`adopt`). */
  readonly groups?: ReadonlyArray<WaveGroup>
  /** Riders: mounts outside the wave placed in free slots of an enclos in love, for the XP bar (a
   *  parent's level raises the cross's odds). They leave with it, or earlier when a member needs the
   *  room. Before love there are none. */
  readonly riders?: ReadonlyArray<number>
  readonly startedAt: number
  /** When an enclos last finished: there are new féconde mounts to cross. */
  readonly releasedAt?: number
}

export interface WaveMove {
  readonly id: number
  /** null = étable. */
  readonly to: number | null
  readonly why: string
}

export interface WaveFocus {
  readonly enclosId: number
  readonly bars: ReadonlyArray<FuelKey>
}

export interface WaveProgress {
  readonly id: number
  readonly name: string
  readonly needs: boolean
  readonly fresh: boolean
  readonly enclosId: number | null
}

export interface WaveWait {
  readonly enclosId: number
  readonly why: string
}

export interface WaveStepResult {
  readonly wave: Wave
  readonly moves: ReadonlyArray<WaveMove>
  readonly focus: ReadonlyArray<WaveFocus>
  readonly progress: ReadonlyArray<WaveProgress>
  /** Per enclos still raising: what holds it in its phase. */
  readonly waits: ReadonlyArray<WaveWait>
  readonly log: ReadonlyArray<string>
}

const needsBuild = (s: WaveStats) => s.endurance < WAVE_STAT_MAX || s.maturite < WAVE_STAT_MAX
const needsLove = (s: WaveStats) => s.amour < WAVE_STAT_MAX
const isFull = (s: WaveStats) => !needsBuild(s) && !needsLove(s)

/** The serenity a mount can gain what it lacks of endurance and maturité in. */
const buildWindow = (s: WaveStats) => ({
  lo: s.maturite < WAVE_STAT_MAX ? CALM_LOW : -5000,
  hi: s.endurance < WAVE_STAT_MAX ? CALM_HIGH : MATURITE_HIGH
})

/** What this mount needs next. */
export function mountPhase(s: WaveStats): WavePhase {
  if (needsBuild(s)) {
    const { lo, hi } = buildWindow(s)
    return s.serenity > hi || s.serenity < lo - CALM_DRIFT ? 'calm' : 'build'
  }
  if (needsLove(s)) return s.serenity < WARM_AT ? 'warm' : 'love'
  return 'done'
}

// A serenity bar runs alone, and an enclos takes two bars: the second slot carries XP, so the
// parents gain levels (better odds) during calm and warm at no extra time. No level target: the
// XP is a free bonus, the phases end on the serenity/gauge thresholds as before.
const DOWN: ReadonlyArray<FuelKey> = ['serenityMinus', 'xp']
const UP: ReadonlyArray<FuelKey> = ['serenityPlus', 'xp']
const PHASE_BARS: Readonly<Record<Exclude<WavePhase, 'calm'>, ReadonlyArray<FuelKey>>> = {
  build: ['endurance', 'maturite'],
  warm: UP,
  love: ['amour', 'xp'],
  done: []
}

const sameBars = (a: ReadonlyArray<FuelKey>, b: ReadonlyArray<FuelKey>) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join()

export interface CalmFix {
  readonly bars: ReadonlyArray<FuelKey>
  /** The mounts the bar may run on; the others wait in the étable. */
  readonly inside: ReadonlySet<number>
}

/**
 * The serenity bar that brings a group into the band, or null when all of it is there. Down first,
 * then up: a bar runs until the last mount it is for has arrived, and any mount it would push out of
 * the band by then stays out of the enclos. A group no wider than the band has none of those.
 */
export function calmFix(
  mounts: ReadonlyArray<Pick<WaveMount, 'id' | 'stats'>>,
  running: ReadonlyArray<FuelKey>
): CalmFix | null {
  const ms = mounts.map((m) => {
    const v = m.stats.serenity
    const { lo, hi } = needsBuild(m.stats) ? buildWindow(m.stats) : { lo: -5000, hi: 5000 }
    return { id: m.id, over: v - hi, under: lo - v }
  })
  const down = Math.max(0, ...ms.map((m) => m.over))
  if (down > 0)
    return {
      bars: DOWN,
      inside: new Set(ms.filter((m) => m.over > 0 || m.under + down <= 0).map((m) => m.id))
    }
  // A mount up to CALM_DRIFT under the band still gains everything, so it starts no fix; one under
  // way goes on to the band's edge.
  const up = Math.max(0, ...ms.map((m) => m.under))
  if (up <= (running.includes('serenityPlus') ? 0 : CALM_DRIFT)) return null
  return {
    bars: UP,
    inside: new Set(ms.filter((m) => m.under > 0 || m.over + up <= 0).map((m) => m.id))
  }
}

/** How far a mount still is from the end of a phase, in stat points. */
export function phaseLeft(phase: WavePhase, s: WaveStats): number {
  switch (phase) {
    case 'calm': {
      if (!needsBuild(s)) return 0
      const { lo, hi } = buildWindow(s)
      return Math.max(0, s.serenity - hi, lo - s.serenity)
    }
    case 'build':
      return WAVE_STAT_MAX - Math.min(s.endurance, s.maturite)
    case 'warm':
      return needsLove(s) ? Math.max(0, WARM_AT - s.serenity) : 0
    case 'love':
      return WAVE_STAT_MAX - s.amour
    case 'done':
      return 0
  }
}

/** Does this mount still need the phase? */
export const needsPhase = (phase: WavePhase, s: WaveStats): boolean => phaseLeft(phase, s) > 0

const raising = (wave: Wave) => (wave.groups ?? []).filter((g) => g.phase !== 'done')

/** The mounts still being raised: no cross or cloning may use them. */
export const raisingIds = (wave: Wave | null): ReadonlySet<number> =>
  new Set(
    !wave || wave.phase === 'done'
      ? []
      : wave.groups
        ? raising(wave).flatMap((g) => g.mountIds)
        : wave.mountIds
  )

// How an enclos that finishes takes new mounts, from scripts/wave-sim.ts (days of 5 enclos, several
// herd sizes). An enclos with few mounts is slow to pay off: the extracts are spent per enclos,
// however many mounts are in it, and its slots stay empty for four hours.
//
//   herd of 44 (short of mounts)   raised/day   fuel per mount raised
//   start at once with any number     193            12900
//   wait 30 min for ten, 8 at least   216            10500

/** An enclos waits this long for ten mounts… */
export const GROUP_WAIT_MS = 30 * 60_000
/** …then starts with this many; with fewer it goes on waiting while more can come. */
export const GROUP_MIN = 8
/** Picks beyond the free slots that the enclos chooses from: those of the next one to finish, under
 *  an hour away when five take turns. Ten mounts taken strictly in order need both serenity bars,
 *  one after the other (37 min of calm on average, 18 with this). 0 takes the first picks only. */
export const LOOK_AHEAD = 10

const joinable = (m: WaveMount) => m.linked && !m.sterile && !isFull(m.stats)

/** Mounts with the same work left side by side, from the highest serenity to the lowest. */
const byLikeness = (a: WaveMount, b: WaveMount) =>
  Number(needsBuild(b.stats)) - Number(needsBuild(a.stats)) || b.stats.serenity - a.stats.serenity

/** What raising these mounts together takes, in stat points: each phase lasts as long as its
 *  furthest mount, and both serenity bars run when some are above the band and some below. */
const groupWork = (ms: ReadonlyArray<WaveMount>): number => {
  const most = (f: (m: WaveMount) => number) => Math.max(0, ...ms.map(f))
  const build = ms.filter((m) => needsBuild(m.stats))
  const down = Math.max(0, ...build.map((m) => m.stats.serenity - buildWindow(m.stats).hi))
  const up = Math.max(0, ...build.map((m) => buildWindow(m.stats).lo - m.stats.serenity))
  const warm = most((m) => (needsLove(m.stats) ? WARM_AT - m.stats.serenity : 0) + down)
  return (
    down +
    up +
    Math.min(warm, WARM_AT - CALM_LOW) +
    most((m) => (needsBuild(m.stats) ? phaseLeft('build', m.stats) : 0)) +
    most((m) => phaseLeft('love', m.stats))
  )
}

/**
 * `n` full enclos out of `pool` that take the least time together: runs of the list in likeness
 * order. What is left over waits for the next enclos, except `first`, which always goes in.
 */
const alike = (pool: ReadonlyArray<WaveMount>, n: number, first: WaveMount): WaveMount[][] => {
  const list = [...pool].sort(byLikeness)
  const none = { work: Number.POSITIVE_INFINITY, groups: [] as WaveMount[][] }
  // best[i]: the least work for k groups out of the first i mounts, k going up to n.
  let best = Array.from({ length: list.length + 1 }, (_, i) =>
    list.slice(0, i).includes(first) ? none : { work: 0, groups: [] as WaveMount[][] }
  )
  for (let k = 1; k <= n; k++) {
    const prev = best
    best = [none]
    for (let i = 1; i <= list.length; i++) {
      const skip = list[i - 1] === first ? none : best[i - 1]!
      const from = prev[i - ENCLOS_SLOTS]
      const run = list.slice(Math.max(0, i - ENCLOS_SLOTS), i)
      const work = from ? from.work + groupWork(run) : none.work
      best.push(work < skip.work ? { work, groups: [...from!.groups, run] } : skip)
    }
  }
  return best[list.length]!.groups
}

/** Cut `list` into runs of the given sizes. */
const cut = <T>(list: ReadonlyArray<T>, sizes: ReadonlyArray<number>): T[][] => {
  let at = 0
  return sizes.map((n) => {
    at += n
    return list.slice(at - n, at)
  })
}

const withGroups = (wave: Wave, groups: ReadonlyArray<WaveGroup>, now: number): Wave => {
  const phase = earliest(groups.map((g) => g.phase))
  return {
    ...wave,
    phase,
    phaseAt: phase === wave.phase ? wave.phaseAt : now,
    groups,
    mountIds: [...new Set(groups.flatMap((g) => g.mountIds))]
  }
}

/**
 * Give the planner's picks, best first, to the enclos that raise nobody. Serenity decides which
 * picks share an enclos, not which are raised: the first pick always goes in, and one passed over
 * (LOOK_AHEAD, only while other enclos go on) is among the first ones of the next enclos.
 *
 * While `more` can come, an enclos waits for ten mounts (GROUP_WAIT_MS, GROUP_MIN). Otherwise all
 * the picks go in, evenly over every free enclos: none stands empty while mounts are raised (asked
 * for on 2026-12-20 and 21, when enclos 4 and 5 were left almost empty).
 */
export function waveFill(
  wave: Wave,
  picks: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  now: number,
  opts: { more?: boolean } = {}
): Wave {
  if (!wave.groups) return wave // its next step works them out first
  const busy = new Set(raising(wave).map((g) => g.enclosId))
  const free = enclos.filter((e) => e.bound && !busy.has(e.id))
  const taken = raisingIds(wave)
  const ready = picks.filter((m) => joinable(m) && !taken.has(m.id))
  if (!free.length || !ready.length) return wave
  const idleSince = Math.min(
    ...free.map((e) => wave.groups!.find((g) => g.enclosId === e.id)?.phaseAt ?? wave.startedAt)
  )
  const wait = opts.more && (now - idleSince < GROUP_WAIT_MS || ready.length < GROUP_MIN)
  const groups = ready.length / ENCLOS_SLOTS
  const least = wave.groups.length ? 0 : 1 // a new wave starts with what there is
  const wanted = wait
    ? Math.max(least, Math.floor(groups))
    : opts.more
      ? Math.ceil(groups)
      : ready.length
  const n = Math.min(free.length, wanted)
  if (!n) return wave
  const room = n * ENCLOS_SLOTS
  const even = Array.from({ length: n }, (_, i) => Math.floor((ready.length + n - 1 - i) / n))
  const chosen =
    ready.length > room
      ? alike(ready.slice(0, room + (busy.size ? LOOK_AHEAD : 0)), n, ready[0]!)
      : cut([...ready].sort(byLikeness), even)
  const started = chosen.map(
    (ms, i): WaveGroup => ({
      enclosId: free[i]!.id,
      phase: 'calm',
      phaseAt: now,
      mountIds: ms.map((m) => m.id)
    })
  )
  const renewed = new Set(started.map((g) => g.enclosId))
  return withGroups(
    wave,
    [...wave.groups.filter((g) => !renewed.has(g.enclosId)), ...started].sort(
      (a, b) => a.enclosId - b.enclosId
    ),
    now
  )
}

/** A new wave with the planner's picks (none taken when there is nothing to raise). */
export const waveFrom = (
  picks: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  now: number,
  opts: { more?: boolean } = {}
): Wave =>
  waveFill(
    { phase: 'done', phaseAt: now, mountIds: [], groups: [], startedAt: now },
    picks,
    enclos,
    now,
    opts
  )

/**
 * The groups of a wave stored with one phase for all: a member in an enclos belongs to it, those in
 * the étable go to the emptiest enclos. Whatever phase that wave was in, each group then goes on
 * from what its mounts need. A finished one only has its mounts to take out.
 */
const adopt = (
  wave: Wave,
  members: ReadonlyArray<WaveMount>,
  driven: ReadonlyArray<WaveEnclos>
): WaveGroup[] => {
  const inside = new Map(driven.map((e) => [e.id, [] as number[]]))
  const waiting: WaveMount[] = []
  for (const m of members)
    (inside.get(m.enclosId ?? -1) ?? { push: () => waiting.push(m) }).push(m.id)
  if (wave.phase !== 'done') {
    const size = new Map(driven.map((e) => [e.id, inside.get(e.id)!.length]))
    const room = new Map(driven.map((e) => [e.id, 0]))
    for (let i = 0; i < waiting.length; i++) {
      const e = [...driven].sort((a, b) => size.get(a.id)! - size.get(b.id)!)[0]
      if (!e || size.get(e.id)! >= ENCLOS_SLOTS) break
      size.set(e.id, size.get(e.id)! + 1)
      room.set(e.id, room.get(e.id)! + 1)
    }
    const parts = cut([...waiting].sort(byLikeness), [...room.values()])
    for (const [i, e] of driven.entries()) inside.get(e.id)!.push(...parts[i]!.map((m) => m.id))
  }
  return driven
    .map((e) => ({
      enclosId: e.id,
      phase: wave.phase,
      phaseAt: wave.phaseAt,
      mountIds: inside.get(e.id)!
    }))
    .filter((g) => g.mountIds.length > 0)
}

/** How long the phases of an enclos usually take (2026-12-22, bars at USUAL_RATE), until the pace of
 *  this one is known. */
export const PHASE_USUAL_MS: Readonly<Record<WavePhase, number>> = {
  calm: 15 * 60_000,
  build: 113 * 60_000,
  warm: 8 * 60_000,
  love: 113 * 60_000,
  done: 0
}
const USUAL_RATE = FUEL_STEPS[3].rate

/** How far a group is from the end of its phase, in stat points. */
export const groupLeft = (group: WaveGroup, mounts: ReadonlyArray<WaveMount>): number => {
  const ids = new Set(group.mountIds)
  const members = mounts.filter((m) => ids.has(m.id))
  return Math.max(0, ...members.map((m) => phaseLeft(group.phase, m.stats)))
}

export interface PhaseSample {
  readonly at: number
  /** groupLeft at that time. */
  readonly left: number
}

/**
 * Time left in the phase and until the mounts are féconde, from how fast the furthest member came
 * closer over the samples of this phase; until there is enough of that, from how long the phase
 * usually takes when the bars drain `rate` per tick.
 */
export function waveEta(
  phase: WavePhase,
  phaseAt: number,
  samples: ReadonlyArray<PhaseSample>,
  now: number,
  rate: number = USUAL_RATE
): { readonly phaseMs: number; readonly waveMs: number; readonly measured: boolean } {
  const usualOf = (p: WavePhase) => (PHASE_USUAL_MS[p] * USUAL_RATE) / rate
  const usual = Math.max(0, usualOf(phase) - (now - phaseAt))
  const first = samples[0]
  const last = samples[samples.length - 1]
  const gained = first && last ? first.left - last.left : 0
  const took = first && last ? last.at - first.at : 0
  const measured = took >= 5 * 60_000 && gained > 0
  const phaseMs = measured ? Math.max(0, (last!.left * took) / gained - (now - last!.at)) : usual
  const later = WAVE_PHASES.slice(rank(phase) + 1).reduce((n, p) => n + usualOf(p), 0)
  return { phaseMs, waveMs: phaseMs + later, measured }
}

export interface WaveStepOpts {
  readonly freshMs?: number
  /** Rider candidates, best first (see Wave.riders). */
  readonly riders?: ReadonlyArray<number>
  /** Mounts the game keeps failing to move: no move is asked for them (they stay where they are and
   *  still count as occupants), while the rest of the wave goes on. */
  readonly frozen?: ReadonlyArray<number>
  /** An enclos that finishes is given new mounts (waveFill), so no rider takes an empty one. */
  readonly refill?: boolean
}

/** Where a group goes from here. */
interface GroupNext {
  readonly phase: WavePhase
  readonly members: ReadonlyArray<WaveMount>
  /** The serenity bar under way, in calm. */
  readonly calm: CalmFix | null
  /** What holds it in its phase. */
  readonly why: string
}

/**
 * The transition of one enclos: the phase its mounts need, once all of them were read recently. A
 * mount the game will not put in the enclos (`leftOut`) is left behind once the others are calm,
 * rather than holding them.
 */
function groupNext(
  group: WaveGroup,
  all: ReadonlyArray<WaveMount>,
  running: ReadonlyArray<FuelKey>,
  fresh: (m: WaveMount) => boolean,
  leftOut: (m: WaveMount) => boolean
): GroupNext {
  const calm = calmFix(all, running)
  const members = calm ? all : all.filter((m) => !leftOut(m))
  const wanted = calm ? 'calm' : earliest(members.map((m) => mountPhase(m.stats)))
  const stale = members.filter((m) => !fresh(m))
  if (wanted !== group.phase && stale.length)
    return {
      phase: group.phase,
      members,
      calm,
      why: `en attente d'une lecture récente de ${stale.map((m) => m.name).join(', ')}`
    }
  const left = members.filter((m) => needsPhase(wanted, m.stats)).length
  return {
    phase: wanted,
    members,
    calm,
    why: `${left} monture(s) encore en ${PHASE_FR[wanted]}`
  }
}

/**
 * One step. `mounts` is every mount of the user (the enclos occupants that are not in the wave
 * are withdrawn: a running wave owns the bound enclos).
 */
export function waveStep(
  wave: Wave,
  mounts: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  now: number,
  opts: WaveStepOpts = {}
): WaveStepResult {
  const freshMs = opts.freshMs ?? WAVE_FRESH_MS
  const log: string[] = []
  const byId = new Map(mounts.map((m) => [m.id, m]))
  const fresh = (m: WaveMount) => m.syncedAt !== null && now - m.syncedAt <= freshMs
  const frozen = new Set(opts.frozen ?? [])
  const driven = enclos.filter((e) => e.bound)
  const occupants = new Map<number, number[]>(driven.map((e) => [e.id, []]))
  for (const m of mounts) if (m.enclosId !== null) occupants.get(m.enclosId)?.push(m.id)
  const inEnclos = (m: WaveMount) => m.enclosId !== null && occupants.has(m.enclosId)

  const moves: WaveMove[] = []
  const focus: WaveFocus[] = []
  const withdraw = (m: WaveMount, why: string) => {
    if (frozen.has(m.id) || !m.linked || !inEnclos(m)) return
    const list = occupants.get(m.enclosId!)!
    if (!list.includes(m.id)) return // already coming out
    moves.push({ id: m.id, to: null, why })
    list.splice(list.indexOf(m.id), 1)
  }
  const place = (m: WaveMount, to: number, why: string) => {
    moves.push({ id: m.id, to, why })
    occupants.get(to)!.push(m.id)
  }
  const setBars = (e: WaveEnclos, bars: ReadonlyArray<FuelKey>) => {
    if (!sameBars(e.focus, bars)) focus.push({ enclosId: e.id, bars })
  }

  const drivenIds = new Set(driven.map((e) => e.id))
  const before = (
    wave.groups ??
    adopt(
      wave,
      wave.mountIds.flatMap((id) => byId.get(id) ?? []),
      driven
    )
  ).filter((g) => drivenIds.has(g.enclosId))
  const groupOf = new Map(
    before
      .filter((g) => g.phase !== 'done')
      .flatMap((g) => g.mountIds.map((id) => [id, g.enclosId]))
  )
  let riders = (wave.riders ?? []).filter((id) => byId.has(id) && !groupOf.has(id))

  // Strangers first: they free the slots the members use. A finished wave releases the enclos.
  if (groupOf.size)
    for (const m of mounts) {
      const e = driven.find((x) => x.id === m.enclosId)
      if (!e || riders.includes(m.id)) continue
      if (!before.some((g) => g.mountIds.includes(m.id))) withdraw(m, 'not in the wave')
    }

  const waits: WaveWait[] = []
  const groups = before.map((g): WaveGroup => {
    const e = driven.find((x) => x.id === g.enclosId)!
    if (g.phase === 'done') {
      for (const id of g.mountIds) {
        const m = byId.get(id)
        if (m && m.enclosId === e.id && !groupOf.has(id)) withdraw(m, 'wave done')
      }
      return g
    }
    // A mount gone from the collection leaves the group, and so does one a cross took or can take:
    // féconde outside the enclos, or stérile since.
    const all = g.mountIds
      .flatMap((id) => byId.get(id) ?? [])
      .filter((m) => !m.sterile && !(m.enclosId !== e.id && fresh(m) && isFull(m.stats)))
    const { phase, members, calm, why } = groupNext(
      g,
      all,
      e.focus,
      fresh,
      (m) => frozen.has(m.id) && m.enclosId !== e.id
    )
    for (const m of all)
      if (!members.includes(m)) log.push(`enclos ${e.id}: goes on without ${m.name}`)
    if (phase !== g.phase) log.push(`enclos ${e.id}: ${g.phase} done → ${phase}`)
    if (phase === 'done') for (const m of members) withdraw(m, 'wave done')
    else {
      waits.push({ enclosId: e.id, why })
      const inside = (m: WaveMount) => phase !== 'calm' || !calm || calm.inside.has(m.id)
      // Only on a fresh read: a stale mount may simply not have been seen since it got there.
      for (const m of members)
        if (m.enclosId === e.id && !inside(m) && fresh(m)) withdraw(m, 'calm reached')
      const list = occupants.get(e.id)!
      for (const m of members) {
        if (m.enclosId === e.id || !inside(m) || frozen.has(m.id) || !m.linked) continue
        if (inEnclos(m)) {
          withdraw(m, 'raised in another enclos') // placed on a later step
          continue
        }
        const rider = list.find((id) => riders.includes(id))
        if (list.length >= ENCLOS_SLOTS && rider !== undefined)
          withdraw(byId.get(rider)!, 'rider: the wave needs the room')
        if (list.length < ENCLOS_SLOTS) place(m, e.id, phase)
      }
      // A calm that waits for a read alone runs no bar: it would push the others out of the band.
      const bars = phase === 'calm' ? (calm?.bars ?? []) : PHASE_BARS[phase]
      setBars(e, list.length ? bars : [])
    }
    return {
      enclosId: g.enclosId,
      phase,
      phaseAt: phase === g.phase ? g.phaseAt : now,
      mountIds: members.map((m) => m.id)
    }
  })

  // Riders. They are welcome in an enclos in love; while one is, also in an enclos that raises
  // nobody and will not, with the XP bar alone.
  const running = new Map(groups.filter((g) => g.phase !== 'done').map((g) => [g.enclosId, g]))
  const loveLeft = (g: WaveGroup | undefined) => (g?.phase === 'love' ? groupLeft(g, mounts) : 0)
  const longest = Math.max(0, ...[...running.values()].map(loveLeft))
  const rideable = (e: WaveEnclos) =>
    running.has(e.id) ? running.get(e.id)!.phase === 'love' : longest > 0 && !opts.refill
  for (const e of driven)
    for (const id of occupants.get(e.id)!.filter((x) => riders.includes(x)))
      if (!running.size) withdraw(byId.get(id)!, 'rider: wave done')
      else if (!rideable(e)) withdraw(byId.get(id)!, 'rider: only during love')
  const everyoneIn = [...running.values()].every(
    (g) => g.phase !== 'love' || g.mountIds.every((id) => occupants.get(g.enclosId)!.includes(id))
  )
  if (everyoneIn) {
    // Beside the members first (amour + XP already run there), then in the empty enclos.
    const open = driven
      .filter(rideable)
      .filter((e) => (running.has(e.id) ? loveLeft(running.get(e.id)) : longest) >= RIDER_MIN_LEFT)
      .sort((a, b) => Number(running.has(b.id)) - Number(running.has(a.id)))
    for (const id of opts.riders ?? []) {
      const m = byId.get(id)
      if (!m?.linked || !fresh(m) || groupOf.has(id) || frozen.has(id)) continue
      if (inEnclos(m) || moves.some((x) => x.id === id)) continue
      const e = open.find((x) => occupants.get(x.id)!.length < ENCLOS_SLOTS)
      if (!e) break
      place(m, e.id, 'rider: XP during love')
      if (!riders.includes(id)) riders = [...riders, id]
    }
  }
  for (const e of driven) {
    if (running.has(e.id)) continue
    const ridden = occupants.get(e.id)!.some((id) => riders.includes(id))
    setBars(e, ridden && running.size ? ['xp'] : [])
  }

  const next = withGroups(wave, groups, now)
  // A finished wave keeps its riders until they are out, then forgets them.
  if (next.phase === 'done') riders = riders.filter((id) => inEnclos(byId.get(id)!))
  const { riders: _old, ...kept } = next
  const released = groups.some((g, i) => g.phase === 'done' && before[i]!.phase !== 'done')
  const rest: Wave = released ? { ...kept, releasedAt: now } : kept
  return {
    wave: riders.length ? { ...rest, riders } : rest,
    moves,
    focus,
    progress: groups.flatMap((g) =>
      g.mountIds
        .flatMap((id) => byId.get(id) ?? [])
        .map((m) => ({
          id: m.id,
          name: m.name,
          needs: needsPhase(g.phase, m.stats),
          fresh: fresh(m),
          enclosId: m.enclosId
        }))
    ),
    waits,
    log
  }
}
