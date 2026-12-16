// Pure domain logic for the mount simulation — no Effect, no IO, fully testable.

import { type ReproStatus, SPECIES, type Species } from '@dd/core'

export type { ReproStatus, Species }

/** The parents' level the engine plans with: the herd breeds at about level 39 (the cross's
 *  target-gen chance grows with the parents' levels), not the 60 it assumed before. */
export const PARENT_LEVEL = 39

export const STAT_MAX = 20000 // endurance / maturite / amour cap
export const SERENITY_MIN = -5000 // serenity scale / clamp range
export const SERENITY_MAX = 5000
export const SERENITY_GOAL = 200 // serenity "done" when within [-200, +200]
// Fuel bars, as the game defines them (PaddockGaugesData, read from the client 2026-12-15): every
// bar holds 0..200000 and drains per 10 s tick at a rate set by its step (upper bounds inclusive):
// <= 80000 → 10, <= 140000 → 20, <= 180000 → 30, above → 40. The old model (max 100000, steps at
// 40000/70000/90000) is gone from the game.
export const FUEL_MAX = 200000
export const FUEL_STEPS: ReadonlyArray<{ readonly upTo: number; readonly rate: number }> = [
  { upTo: 80000, rate: 10 },
  { upTo: 140000, rate: 20 },
  { upTo: 180000, rate: 30 },
  { upTo: FUEL_MAX, rate: 40 }
]
// Refuel policy: fill a bar to the top of step 3 and top it up once it has drained to the bottom of
// it — 40000 of fuel spent at rate 30, i.e. two full mount stats (0..20000) per cycle.
export const FUEL_TARGET = 180000
export const FUEL_REFILL_AT = 140000
export const MAX_ENCLOS = 6
export const MAX_MOUNTS = 10 // hard cap of mounts placed in a single enclos
export const MAX_DRAGODINDES = MAX_MOUNTS // back-compat alias
export const MAX_STABLE = 250 // soft cap of the stable (the master collection)
export const MAX_FOCUS = 2 // at most 2 focused stats per enclos (rolling)

export type FuelKey = 'serenityMinus' | 'serenityPlus' | 'endurance' | 'maturite' | 'amour' | 'xp'
export type StatKey = 'endurance' | 'maturite' | 'amour' | 'serenity'
// Focus is now keyed by the bar (FuelKey): every bar — serenity included — is checkable.
export type FocusKey = FuelKey

export interface Bar {
  readonly key: FuelKey
  readonly label: string
  /** Mount stat it feeds; null for the Feeder (XP), which levels mounts instead. */
  readonly target: StatKey | null
  readonly sign: 1 | -1
  readonly color: string
}

// Shared fuel bars at the enclos level. Each holds fuel 0..FUEL_MAX and drains
// every tick, pushing `sign * rate` into every dragodinde's `target` stat.
export const BARS: ReadonlyArray<Bar> = [
  { key: 'serenityMinus', label: 'Serenity -', target: 'serenity', sign: -1, color: '#d36bd1' },
  { key: 'serenityPlus', label: 'Serenity +', target: 'serenity', sign: 1, color: '#d36bd1' },
  { key: 'endurance', label: 'Endurance', target: 'endurance', sign: 1, color: '#f5c518' },
  { key: 'maturite', label: 'Maturity', target: 'maturite', sign: 1, color: '#3aa5f0' },
  { key: 'amour', label: 'Love', target: 'amour', sign: 1, color: '#e8607a' },
  // Feeder: XP for every mount in the paddock (+30 a tick at step 2, measured 2026-12-14). No stat
  // goal, so a checked XP bar drains for as long as it is checked.
  { key: 'xp', label: 'XP', target: null, sign: 1, color: '#7bd389' }
]

export const FUEL_KEYS: ReadonlyArray<FuelKey> = BARS.map((b) => b.key)
export const FOCUSABLE: ReadonlyArray<FocusKey> = FUEL_KEYS // every bar can be focused/checked
const BAR_BY_KEY: Record<FuelKey, Bar> = Object.fromEntries(BARS.map((b) => [b.key, b])) as Record<
  FuelKey,
  Bar
>

export interface Stats {
  readonly endurance: number
  readonly maturite: number
  readonly amour: number
  readonly serenity: number
}

export type Sex = 'M' | 'F'

export interface Mount {
  readonly id: number
  readonly species: Species // dragodinde | muldo | volkorne
  readonly name: string
  readonly stats: Stats
  readonly notified: boolean
  // Breeding identity & lineage (added for the AI helper / recommender).
  readonly color: string // one of the species' colour names, or "" if unset (legacy/wild)
  readonly sex: Sex
  readonly status: ReproStatus // sterile (bred) → fertile (not ready) → feconde (ready now)
  readonly keeper: boolean // the achievement copy to protect from breeding
  readonly enclosId: number | null // null = in the stable (étable); otherwise the enclos it's in
  /** Game UUID once the live agent has linked this row (identity anchor — never match on the name). */
  readonly gameUuid?: string | null
  /** The live agent saw the whole herd several times without it: sold, released or certified. */
  readonly gone?: boolean
  readonly parentA: number | null // mount id of a parent (for genealogy / grandparents)
  readonly parentB: number | null
  // Grandparent colours (= this mount's parents' colours) stored denormalised, so they survive
  // a parent being deleted (clonage) and can be set on import from the name. 0..2 colour names.
  readonly grandparents: ReadonlyArray<string>
}

/** Back-compat alias — `Mount` is the generic type; existing code may still say `Dragodinde`. */
export type Dragodinde = Mount

export interface Enclos {
  readonly id: number
  readonly name: string
  readonly fuel: Readonly<Record<FuelKey, number>>
  // Focus lives on the enclos and applies to every mount inside it (species-agnostic pen).
  readonly focus: ReadonlyArray<FocusKey>
  /** Game enclos index (1..6) once bound — the destination a move command must name. */
  readonly gameId?: string | null
  readonly mounts: ReadonlyArray<Mount>
}

/** Fuel value -> units gained/lost this tick (and units the fuel bar drains). */
export const bandRate = (fuel: number): number => {
  if (fuel <= 0) return 0
  return (FUEL_STEPS.find((s) => fuel <= s.upTo) ?? FUEL_STEPS[FUEL_STEPS.length - 1]).rate
}

export const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))

export const emptyFuel = (): Record<FuelKey, number> => ({
  serenityMinus: 0,
  serenityPlus: 0,
  endurance: 0,
  maturite: 0,
  amour: 0,
  xp: 0
})

export const DEFAULT_FOCUS: ReadonlyArray<FocusKey> = ['endurance', 'amour']

export const makeMount = (id: number, species: Species, name?: string): Mount => ({
  id,
  species,
  name: name ?? `${SPECIES[species].label} ${id}`,
  stats: { endurance: 0, maturite: 0, amour: 0, serenity: 0 },
  notified: false,
  color: '',
  sex: 'F',
  status: 'fertile',
  keeper: false,
  enclosId: null,
  parentA: null,
  parentB: null,
  grandparents: []
})

/** Back-compat factory — defaults to the dragodinde species. */
export const makeDragodinde = (id: number, name?: string): Mount =>
  makeMount(id, 'dragodinde', name)

/** Has this bar driven its target to its goal? Serenity goal = inside the [-100,100] band. */
export const barGoalReached = (bar: Bar, stats: Stats): boolean => {
  if (bar.target === null) return false // XP: no goal, drains while checked
  if (bar.target === 'serenity') return Math.abs(stats.serenity) <= SERENITY_GOAL
  return stats[bar.target] >= STAT_MAX
}

/** A dragodinde is done when every checked (focused) bar has reached its goal. */
export const focusAllMaxed = (focus: ReadonlyArray<FocusKey>, stats: Stats): boolean =>
  focus.length > 0 && focus.every((k) => barGoalReached(BAR_BY_KEY[k], stats))

/** Ready to reproduce: endurance, maturité AND amour all maxed (20K). Serenity doesn't count. */
export const breedReady = (stats: Stats): boolean =>
  stats.endurance >= STAT_MAX && stats.maturite >= STAT_MAX && stats.amour >= STAT_MAX

/** Auto-promote a non-sterile mount to féconde once its three gauges are maxed (20K). Never
 * demotes — a manually/imported féconde sticks, and sterile always stays sterile. */
export const reproStatus = (status: ReproStatus, stats: Stats): ReproStatus =>
  status !== 'sterile' && breedReady(stats) ? 'feconde' : status

/** Only checked (focused) bars drain and feed — serenity bars included. */
export const barActive = (bar: Bar, focus: ReadonlyArray<FocusKey>): boolean =>
  (focus as ReadonlyArray<string>).includes(bar.key)

/**
 * The serenity window each stat grows in (the client's RideGaugesData): endurance −5000..−1,
 * maturité inside −2000..+2000 (no gain was seen at exactly −2000), amour above 0. Outside it the
 * bar still drains but the stat does not move, so the projection between two game reads must not
 * move it either.
 */
export const growsAt = (stat: Exclude<StatKey, 'serenity'>, serenity: number): boolean =>
  stat === 'endurance'
    ? serenity >= -5000 && serenity <= -1
    : stat === 'maturite'
      ? serenity > -2000 && serenity < 2000
      : serenity > 0

const gainStats = (stats: Stats, rates: Record<FuelKey, number>): Stats => {
  const next: Record<StatKey, number> = { ...stats }
  for (const bar of BARS) {
    const r = rates[bar.key]
    if (r <= 0 || bar.target === null) continue
    const delta = r * bar.sign
    if (bar.target !== 'serenity' && !growsAt(bar.target, stats.serenity)) continue
    if (bar.target === 'serenity') {
      next.serenity = clamp(next.serenity + delta, SERENITY_MIN, SERENITY_MAX)
    } else {
      next[bar.target] = Math.min(STAT_MAX, next[bar.target] + delta)
    }
  }
  return next
}

/**
 * Advance one enclos by a single tick: drain the shared fuel once, and apply the
 * gains to every dragodinde. Returns the new enclos and the dragodindes that
 * *just* completed (rising edge), so the caller can send a grouped notification.
 */
export const tickEnclos = (
  e: Enclos
): {
  enclos: Enclos
  completed: ReadonlyArray<Dragodinde>
  becameFeconde: ReadonlyArray<Dragodinde>
} => {
  const rates: Record<FuelKey, number> = { ...emptyFuel() }
  const fuel: Record<FuelKey, number> = { ...e.fuel }
  for (const bar of BARS) {
    // A bar ticks only if it's checked AND at least one mount still needs
    // its goal — once every mount has maxed it, the bar stops draining.
    const needed = e.mounts.some((d) => !barGoalReached(bar, d.stats))
    const r = barActive(bar, e.focus) && needed ? bandRate(e.fuel[bar.key]) : 0
    rates[bar.key] = r
    fuel[bar.key] = Math.max(0, e.fuel[bar.key] - r)
  }

  const completed: Array<Mount> = []
  const becameFeconde: Array<Mount> = []
  const mounts = e.mounts.map((d) => {
    const stats = gainStats(d.stats, rates)
    const done = focusAllMaxed(e.focus, stats)
    const status = reproStatus(d.status, stats) // gauges maxed -> becomes féconde
    const next = { ...d, stats, notified: done, status }
    if (done && !d.notified) completed.push(next)
    if (status === 'feconde' && d.status !== 'feconde') becameFeconde.push(next)
    return next
  })

  // Auto-uncheck any focused bar whose goal is now reached by EVERY mount.
  const focus =
    mounts.length > 0
      ? e.focus.filter((k) => !mounts.every((d) => barGoalReached(BAR_BY_KEY[k], d.stats)))
      : e.focus

  return { enclos: { ...e, fuel, mounts, focus }, completed, becameFeconde }
}

/** Advance an enclos by up to `nTicks` ticks of elapsed time, stopping early the moment it goes
 *  idle (no fuel drained = nothing more will change). Accumulates the rising-edge completions
 *  across the whole span, so a mount that crosses 20K mid-span is reported exactly once. Pure —
 *  used both to project state forward on read and to advance+persist in the notification sweep. */
export const advanceEnclos = (
  e: Enclos,
  nTicks: number
): {
  enclos: Enclos
  completed: ReadonlyArray<Dragodinde>
  becameFeconde: ReadonlyArray<Dragodinde>
} => {
  let cur = e
  const completed: Dragodinde[] = []
  const becameFeconde: Dragodinde[] = []
  for (let i = 0; i < nTicks; i++) {
    const r = tickEnclos(cur)
    if (FUEL_KEYS.every((k) => r.enclos.fuel[k] === cur.fuel[k])) break // no drain → idle, stop
    completed.push(...r.completed)
    becameFeconde.push(...r.becameFeconde)
    cur = r.enclos
  }
  return { enclos: cur, completed, becameFeconde }
}
