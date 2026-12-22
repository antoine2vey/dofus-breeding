// Raising pipeline: a wave of mounts taken from fertile to féconde in four phases, all mounts of
// the wave finishing a phase before the next one starts.
//
//   calm   serenity into [−1500, −1]: the Slapper (serenity−) for mounts above −1, the Patter
//          (serenity+) for mounts below −1500. Endurance only rises while serenity is in
//          [−5000, −1] and maturité only in [−2000, +2000], so this band feeds both.
//   build  endurance + maturité to 20000.
//   warm   serenity to +1 or more with the Patter: amour only rises while serenity is above 0.
//   love   amour + XP until amour reaches 20000.
//
// Calm is the only phase that withdraws as it goes: a mount at −1 comes out to the étable and
// waits there, since the Slapper would keep pushing it down. From build on, mounts stay in their
// enclos and only the bars change (endurance + maturité → serenity+ → amour + XP); a mount done
// early waits in place, and the bars go off in an enclos where nobody needs them any more. Every
// member is withdrawn once, when the whole wave is done (decided 2026-12-15: the round trip
// étable → enclos between phases cost 80 moves for nothing). The thresholds are one-sided on
// purpose: overshooting −1 (down to −2000) or +1 (up to +5000) keeps every stat of the next
// phase rising, so a late read only costs a few ticks.
//
// Pure: one call = one step from the synced state. The caller turns the moves and bar changes
// into game commands, and calls again on the next read.

import type { FuelKey } from './live.js'

export const WAVE_STAT_MAX = 20000
/** 2026-12-21: −100 → −1 (and warm +100 → +1): right on the edges of the windows, no margin. */
export const CALM_HIGH = -1 // calm: at or below this…
/** …and at or above this. Maturité's window starts at −2000; a mount released right on that edge
 *  was seen not to gain maturité, so mounts coming up stop 500 inside it. */
export const CALM_LOW = -1500
/** Maturité's window ends at +2000: the same margin on the high side. */
export const MATURITE_HIGH = 1500
export const WARM_AT = 1 // warm: at or above this
export const ENCLOS_SLOTS = 10
/** A decision about a mount needs a read this recent. */
export const WAVE_FRESH_MS = 3 * 60_000

export type WavePhase = 'calm' | 'build' | 'warm' | 'love' | 'done'
export const WAVE_PHASES: ReadonlyArray<WavePhase> = ['calm', 'build', 'warm', 'love', 'done']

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
}

export interface WaveEnclos {
  readonly id: number
  /** Bound to a game paddock: only these are driven. */
  readonly bound: boolean
  readonly focus: ReadonlyArray<FuelKey>
}

export interface Wave {
  readonly phase: WavePhase
  readonly mountIds: ReadonlyArray<number>
  /** Riders: mounts outside the wave placed in its free slots in love, for the XP bar (a parent's
   *  level raises the cross's odds). They leave with the wave, or earlier when the members need
   *  the room. Before love there are none: every enclos is the wave's. */
  readonly riders?: ReadonlyArray<number>
  /** Still taking members (waveJoin): it started while crosses and clonings were left to make, and
   *  stays in calm until they are done, so the enclos fill while the mounts to raise are born. */
  readonly open?: boolean
  readonly startedAt: number
  readonly phaseAt: number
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

export interface WaveStepResult {
  readonly wave: Wave
  readonly moves: ReadonlyArray<WaveMove>
  readonly focus: ReadonlyArray<WaveFocus>
  readonly progress: ReadonlyArray<WaveProgress>
  /** Why the phase is not advancing, when it is not. */
  readonly waiting?: string
  readonly log: ReadonlyArray<string>
}

const needsBuild = (s: WaveStats) => s.endurance < WAVE_STAT_MAX || s.maturite < WAVE_STAT_MAX
const needsLove = (s: WaveStats) => s.amour < WAVE_STAT_MAX

/** Does this mount still need the phase? */
export function needsPhase(phase: WavePhase, s: WaveStats): boolean {
  switch (phase) {
    case 'calm':
      return needsBuild(s) && (s.serenity > CALM_HIGH || s.serenity < CALM_LOW)
    case 'build':
      return needsBuild(s)
    case 'warm':
      return needsLove(s) && s.serenity < WARM_AT
    case 'love':
      return needsLove(s)
    case 'done':
      return false
  }
}

// A serenity bar runs alone, and an enclos takes two bars: the second slot carries XP, so the
// parents gain levels (better odds) during calm and warm at no extra time. No level target: the
// XP is a free bonus, the phases end on the serenity/gauge thresholds as before.
const DOWN: ReadonlyArray<FuelKey> = ['serenityMinus', 'xp']
const UP: ReadonlyArray<FuelKey> = ['serenityPlus', 'xp']

/**
 * The bars a member needs right now in this phase. A serenity outside the window of the stats it
 * is raising gets the serenity bar that brings it back first, in any phase, so nobody sits in an
 * enclos gaining nothing (a mount released at −2000 did exactly that).
 */
export function barsFor(phase: WavePhase, s: WaveStats): ReadonlyArray<FuelKey> {
  const v = s.serenity
  switch (phase) {
    case 'calm':
      return v < CALM_LOW ? UP : DOWN
    case 'build': {
      const lo = s.maturite < WAVE_STAT_MAX ? CALM_LOW : -5000
      const hi = s.endurance < WAVE_STAT_MAX ? -1 : MATURITE_HIGH
      return v < lo ? UP : v > hi ? DOWN : ['endurance', 'maturite']
    }
    case 'warm':
      return UP
    case 'love':
      return v <= 0 ? UP : ['amour', 'xp']
    case 'done':
      return []
  }
}

const sameBars = (a: ReadonlyArray<FuelKey>, b: ReadonlyArray<FuelKey>) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join()

/** The bars of each phase where members stay in place (anything else is a serenity fix). */
const MAIN_BARS: Partial<Record<WavePhase, ReadonlyArray<FuelKey>>> = {
  build: ['endurance', 'maturite'],
  warm: UP,
  love: ['amour', 'xp']
}

/** An open wave closes by itself after this long, whatever is left to cross or clone: a run that is
 *  stuck must not keep the enclos in calm. */
export const WAVE_OPEN_MAX_MS = 45 * 60_000

/**
 * The slots an open wave keeps free for the mounts still to come. Each cross gives a newborn and two
 * stériles, so about one cloning more. Not all of them are raised at once: of the 25 newborns and 24
 * clones made before the wave of 2026-12-22 13:14, 37 were in it.
 */
export const waveReserve = (crosses: number, clonings: number): number =>
  Math.ceil((crosses * 2 + clonings) * 0.75)

const joinable = (m: WaveMount) => m.linked && (needsBuild(m.stats) || needsLove(m.stats))

/** The mounts a new wave takes: linked picks that still need anything, at most one per slot. With
 *  `reserve` the wave starts open, that many slots short. */
export function waveFrom(
  picks: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  now: number,
  reserve?: number
): Wave {
  const empty: Wave = {
    phase: 'calm',
    mountIds: [],
    ...(reserve !== undefined ? { open: true } : {}),
    startedAt: now,
    phaseAt: now
  }
  return { ...empty, mountIds: takeIn(empty, picks, enclos, reserve ?? 0) }
}

const takeIn = (
  wave: Wave,
  picks: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  reserve: number
): number[] => {
  const slots = enclos.filter((e) => e.bound).length * ENCLOS_SLOTS
  const have = new Set(wave.mountIds)
  const free = Math.max(0, slots - reserve - have.size)
  const more = picks.filter((m) => joinable(m) && !have.has(m.id)).slice(0, free)
  return [...wave.mountIds, ...more.map((m) => m.id)]
}

/** An open wave takes the picks there is room for, best first, keeping `reserve` slots free. */
export function waveJoin(
  wave: Wave,
  picks: ReadonlyArray<WaveMount>,
  enclos: ReadonlyArray<WaveEnclos>,
  reserve: number
): Wave {
  if (!wave.open || wave.phase !== 'calm') return wave
  const mountIds = takeIn(wave, picks, enclos, reserve)
  return mountIds.length === wave.mountIds.length ? wave : { ...wave, mountIds }
}

/** No more members: calm ends as soon as those it has are done with it. */
export const closeWave = (wave: Wave): Wave => {
  const { open: _open, ...rest } = wave
  return rest
}

/**
 * How long the waves of 2026-12-21/22 spent in each phase (50 muldos), for the phases that have not
 * started yet.
 */
export const PHASE_USUAL_MS: Readonly<Record<WavePhase, number>> = {
  calm: 25 * 60_000,
  build: 125 * 60_000,
  warm: 10 * 60_000,
  love: 145 * 60_000,
  done: 0
}

/** How far a mount still is from the end of a phase, in stat points. */
export function phaseLeft(phase: WavePhase, s: WaveStats): number {
  if (!needsPhase(phase, s)) return 0
  switch (phase) {
    case 'calm':
      return s.serenity < CALM_LOW ? CALM_LOW - s.serenity : s.serenity - CALM_HIGH
    case 'build':
      return WAVE_STAT_MAX - Math.min(s.endurance, s.maturite)
    case 'warm':
      return WARM_AT - s.serenity
    case 'love':
      return WAVE_STAT_MAX - s.amour
    case 'done':
      return 0
  }
}

export interface PhaseSample {
  readonly at: number
  /** phaseLeft of the member furthest from the end. */
  readonly left: number
}

/**
 * Time left in the phase and in the wave, from how fast the furthest member came closer over the
 * samples of this phase; until there is enough of that, from how long the phase usually takes.
 */
export function waveEta(
  phase: WavePhase,
  phaseAt: number,
  samples: ReadonlyArray<PhaseSample>,
  now: number
): { readonly phaseMs: number; readonly waveMs: number; readonly measured: boolean } {
  const usual = Math.max(0, PHASE_USUAL_MS[phase] - (now - phaseAt))
  const first = samples[0]
  const last = samples[samples.length - 1]
  const gained = first && last ? first.left - last.left : 0
  const took = first && last ? last.at - first.at : 0
  const measured = took >= 5 * 60_000 && gained > 0
  const phaseMs = measured ? Math.max(0, (last!.left * took) / gained - (now - last!.at)) : usual
  const later = WAVE_PHASES.slice(WAVE_PHASES.indexOf(phase) + 1).reduce(
    (n, p) => n + PHASE_USUAL_MS[p],
    0
  )
  return { phaseMs, waveMs: phaseMs + later, measured }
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
  opts: {
    freshMs?: number
    /** Rider candidates, best first: féconde then fertile mounts in the étable (see Wave.riders). */
    riders?: ReadonlyArray<number>
    /** Mounts the game keeps failing to move: no move is asked for them (they stay where they are
     *  and still count as occupants), while the rest of the wave goes on. */
    frozen?: ReadonlyArray<number>
  } = {}
): WaveStepResult {
  const freshMs = opts.freshMs ?? WAVE_FRESH_MS
  const log: string[] = []
  const byId = new Map(mounts.map((m) => [m.id, m]))
  // A mount gone from the collection leaves the wave.
  const members = wave.mountIds.map((id) => byId.get(id)).filter((m): m is WaveMount => !!m)
  const memberIds = new Set(members.map((m) => m.id))
  const fresh = (m: WaveMount) => m.syncedAt !== null && now - m.syncedAt <= freshMs
  const driven = enclos.filter((e) => e.bound)
  const drivenIds = new Set(driven.map((e) => e.id))

  let phase = wave.phase
  let phaseAt = wave.phaseAt
  const progressOf = (p: WavePhase): WaveProgress[] =>
    members.map((m) => ({
      id: m.id,
      name: m.name,
      needs: needsPhase(p, m.stats),
      fresh: fresh(m),
      enclosId: m.enclosId
    }))

  // Advance through every phase that is finished: nobody needs it and every member was read
  // recently. Calm also waits for everyone to be out (its mounts are placed again for build).
  let waiting: string | undefined
  while (phase !== 'done') {
    const stale = members.filter((m) => !fresh(m))
    const needing = members.filter((m) => needsPhase(phase, m.stats))
    const inside = members.filter((m) => m.enclosId !== null && drivenIds.has(m.enclosId))
    if (needing.length) {
      waiting = `${needing.length} monture(s) encore en ${PHASE_FR[phase]}`
      break
    }
    if (stale.length) {
      waiting = `en attente d'une lecture récente de ${stale.map((m) => m.name).join(', ')}`
      break
    }
    if (phase === 'calm' && inside.length) {
      waiting = `retrait de ${inside.length} monture(s) avant la phase suivante`
      break
    }
    if (phase === 'calm' && wave.open) {
      waiting = 'vague ouverte : elle attend les naissances et clonages en cours'
      break
    }
    const next = WAVE_PHASES[WAVE_PHASES.indexOf(phase) + 1] as WavePhase
    log.push(`${phase} done → ${next}`)
    phase = next
    phaseAt = now
  }

  const moves: WaveMove[] = []
  const focus: WaveFocus[] = []
  const occupants = new Map<number, number[]>(driven.map((e) => [e.id, []]))
  for (const m of mounts)
    if (m.enclosId !== null && occupants.has(m.enclosId)) occupants.get(m.enclosId)!.push(m.id)

  const frozen = new Set(opts.frozen ?? [])
  const withdraw = (m: WaveMount, why: string) => {
    if (frozen.has(m.id)) return
    moves.push({ id: m.id, to: null, why })
    const list = occupants.get(m.enclosId as number)
    if (list) list.splice(list.indexOf(m.id), 1)
  }

  // Riders ride until the wave is done; a rider the collection lost is dropped.
  let riders = (wave.riders ?? []).filter((id) => byId.has(id) && !memberIds.has(id))
  const riderIds = new Set(riders)

  // 1. Withdraw: mounts that are not in the wave, every member once the wave is done, and in calm
  //    the members done with it (only on a fresh read: a stale one may simply not have been seen
  //    since it got there).
  for (const m of mounts) {
    if (m.enclosId === null || !drivenIds.has(m.enclosId) || !m.linked) continue
    if (riderIds.has(m.id)) {
      // 2026-12-21: riders only ride in love; before it every enclos is the wave's, in step.
      if (phase === 'done') withdraw(m, 'rider: wave done')
      else if (phase !== 'love') withdraw(m, 'rider: only during love')
    } else if (!memberIds.has(m.id)) {
      if (phase !== 'done') withdraw(m, 'not in the wave') // a finished wave releases the enclos
    } else if (phase === 'done') withdraw(m, 'wave done')
    else if (phase === 'calm' && fresh(m) && !needsPhase(phase, m.stats))
      withdraw(m, 'calm reached')
  }

  if (phase !== 'done') {
    // 2. Bars per enclos: the bars most of its needing members want; an empty enclos takes the
    //    bars of whichever group still has members waiting in the étable without room.
    const desired = new Map<number, ReadonlyArray<FuelKey>>()
    const needingMembers = members.filter((m) => m.linked && needsPhase(phase, m.stats))
    const want = (m: WaveMount) => barsFor(phase, m.stats)
    const keyOf = (bars: ReadonlyArray<FuelKey>) => [...bars].sort().join('+')
    for (const e of driven) {
      const inside = (occupants.get(e.id) ?? [])
        .map((id) => byId.get(id)!)
        .filter((m) => memberIds.has(m.id) && needsPhase(phase, m.stats))
      if (!inside.length) continue
      const votes = new Map<string, { bars: ReadonlyArray<FuelKey>; n: number }>()
      for (const m of inside) {
        const b = want(m)
        const v = votes.get(keyOf(b)) ?? { bars: b, n: 0 }
        v.n++
        votes.set(keyOf(b), v)
      }
      desired.set(e.id, [...votes.values()].sort((a, b) => b.n - a.n)[0]!.bars)
    }
    const waitingFor = (bars: ReadonlyArray<FuelKey>) =>
      needingMembers.filter(
        (m) => (m.enclosId === null || !drivenIds.has(m.enclosId)) && sameBars(want(m), bars)
      ).length
    const roomFor = (bars: ReadonlyArray<FuelKey>) =>
      driven
        .filter((e) => sameBars(desired.get(e.id) ?? [], bars))
        .reduce((n, e) => n + ENCLOS_SLOTS - (occupants.get(e.id)?.length ?? 0), 0)
    const groups = [...new Map(needingMembers.map((m) => [keyOf(want(m)), want(m)])).values()]
    for (const e of driven) {
      if (desired.has(e.id) || (occupants.get(e.id)?.length ?? 0) >= ENCLOS_SLOTS) continue
      const short = groups
        .map((bars) => ({ bars, gap: waitingFor(bars) - roomFor(bars) }))
        .filter((g) => g.gap > 0)
        .sort((a, b) => b.gap - a.gap)[0]
      // No group short of room: the enclos still takes the bars of the group with the most
      // members waiting per enclos running them, so the wave spreads over every enclos alike
      // (2026-12-21: Enclos 5, last in line, was always the odd one out).
      const runs = (bars: ReadonlyArray<FuelKey>) =>
        driven.filter((x) => sameBars(desired.get(x.id) ?? [], bars)).length
      const spread = groups
        .map((bars) => ({ bars, per: waitingFor(bars) / (runs(bars) + 1) }))
        .filter((g) => g.per > 0)
        .sort((a, b) => b.per - a.per)[0]
      const pick = short ?? spread
      if (pick) desired.set(e.id, pick.bars)
    }

    // 2b. From build on members stay in place, so an enclos never frees up by itself: members
    //     needing a serenity fix first (bars other than the phase's own) and no enclos left for
    //     them would wait for good. The enclos on the phase's bars with the fewest members still
    //     needing it is cleared for them; its members go back beside the others where there is
    //     room, or wait the few ticks the fix takes. Only for a fix: the phase's own bars never
    //     clear an enclos, so the two cannot take turns. 2026-12-21: 12 build members pushed out
    //     of the band waited in the étable while every enclos ran endurance + maturité.
    const main = MAIN_BARS[phase]
    if (main) {
      const short = groups
        .filter((bars) => !sameBars(bars, main))
        .map((bars) => ({ bars, gap: waitingFor(bars) - roomFor(bars) }))
        .filter((g) => g.gap > 0)
        .sort((a, b) => b.gap - a.gap)[0]
      const inside = (e: WaveEnclos) => occupants.get(e.id) ?? []
      const needingIn = (e: WaveEnclos) =>
        inside(e).filter((id) => memberIds.has(id) && needsPhase(phase, byId.get(id)!.stats)).length
      const pick = short
        ? driven
            .filter(
              (e) =>
                sameBars(desired.get(e.id) ?? [], main) &&
                inside(e).length > 0 &&
                inside(e).every((id) => !frozen.has(id) && fresh(byId.get(id)!))
            )
            .sort((a, b) => needingIn(a) - needingIn(b) || inside(a).length - inside(b).length)[0]
        : undefined
      if (short && pick) {
        for (const id of [...inside(pick)])
          withdraw(
            byId.get(id)!,
            riderIds.has(id) ? 'rider: the wave needs the room' : `room for ${keyOf(short.bars)}`
          )
        desired.set(pick.id, short.bars)
      }
    }

    // 3. A member in an enclos with the wrong bars for it comes out; members waiting in the
    //    étable go, in wave order, to an enclos with room and their bars.
    for (const m of needingMembers) {
      if (m.enclosId === null || !drivenIds.has(m.enclosId)) continue
      if (moves.some((x) => x.id === m.id)) continue
      const has = desired.get(m.enclosId)
      if (has && !sameBars(has, want(m))) withdraw(m, 'wrong bars for it')
    }
    for (const m of needingMembers) {
      if (m.enclosId !== null && drivenIds.has(m.enclosId)) continue
      if (moves.some((x) => x.id === m.id)) continue // just withdrawn: placed on a later step
      if (frozen.has(m.id)) continue
      // The least filled enclos running its bars: the wave spreads over every enclos alike.
      const count = (e: WaveEnclos) => occupants.get(e.id)?.length ?? 0
      const target = driven
        .filter((e) => count(e) < ENCLOS_SLOTS && sameBars(desired.get(e.id) ?? [], want(m)))
        .sort((a, b) => count(a) - count(b))[0]
      if (!target) continue
      moves.push({ id: m.id, to: target.id, why: `${phase}` })
      occupants.get(target.id)!.push(m.id)
    }

    // 3b. In love, free slots take riders (féconde mounts first, then fertile ones; those the plan
    //     still breeds from first) so they gain levels on the XP bar, once no member is waiting for
    //     a slot: first the enclos the members are in (amour + XP), then the empty ones.
    if (phase === 'love' && opts.riders?.length) {
      const membersWaiting = needingMembers.some(
        (m) =>
          (m.enclosId === null || !drivenIds.has(m.enclosId)) &&
          !moves.some((x) => x.id === m.id && x.to !== null)
      )
      const room = (e: WaveEnclos) => (occupants.get(e.id)?.length ?? 0) < ENCLOS_SLOTS
      if (!membersWaiting)
        for (const id of opts.riders) {
          const m = byId.get(id)
          if (!m || !m.linked || !fresh(m) || memberIds.has(id) || frozen.has(id)) continue
          if (m.enclosId !== null && drivenIds.has(m.enclosId)) continue
          if (moves.some((x) => x.id === id)) continue
          const target =
            driven.find((e) => room(e) && desired.has(e.id)) ??
            driven.find((e) => room(e) && !desired.has(e.id))
          if (!target) break
          moves.push({ id, to: target.id, why: `rider: XP during ${phase}` })
          occupants.get(target.id)!.push(id)
          if (!riderIds.has(id)) riders = [...riders, id]
          riderIds.add(id)
        }
    }

    // 4. Bars: the desired ones where members are (or are going); none in an empty enclos. An
    //    enclos with riders but no member still needing its phase keeps the XP bar alone.
    for (const e of driven) {
      const inside = occupants.get(e.id) ?? []
      const busy = inside.some((id) => memberIds.has(id))
      const ridden = inside.some((id) => riderIds.has(id))
      const xpOnly: ReadonlyArray<FuelKey> = ridden ? ['xp'] : []
      const want = busy ? (desired.get(e.id) ?? xpOnly) : xpOnly
      if (!sameBars(e.focus, want)) focus.push({ enclosId: e.id, bars: want })
    }
  } else {
    for (const e of driven) if (e.focus.length) focus.push({ enclosId: e.id, bars: [] })
  }

  // A finished wave keeps its riders until they are out, then forgets them.
  const keepRiders =
    phase !== 'done' ||
    riders.some((id) => {
      const m = byId.get(id)
      return !!m && m.enclosId !== null && drivenIds.has(m.enclosId)
    })
  const { riders: _old, ...rest } = wave
  return {
    wave: { ...rest, phase, phaseAt, ...(keepRiders && riders.length ? { riders } : {}) },
    moves,
    focus,
    progress: progressOf(phase),
    ...(waiting && phase !== 'done' ? { waiting } : {}),
    log
  }
}
