import type { Bar, Enclos, FocusKey, Meta, StatKey, Stats } from './types'

// Game fuel model (see src/domain.ts): 0..200000, rate 10/20/30/40 up to 80k/140k/180k/200k.
export const FUEL_MAX = 200000
export const FUEL_STEP_TOPS = [80000, 140000, 180000] as const
export const FUEL_TARGET = 180000
export const FUEL_REFILL_AT = 140000

export const FUEL_GRID = [
  { v: 200000, label: '200 000' },
  { v: 180000, label: '180 000' },
  { v: 140000, label: '140 000' },
  { v: 80000, label: '80 000' },
  { v: 0, label: '0' }
]

const MOODS: { min: number; face: string }[] = [
  { min: 3000, face: '😄' },
  { min: 1000, face: '🙂' },
  { min: -1000, face: '😐' },
  { min: -3000, face: '🙁' },
  { min: -Infinity, face: '😠' }
]

export const moodFace = (serenity: number): string => MOODS.find((m) => serenity >= m.min)!.face

export const rateFor = (fuel: number): number => {
  if (fuel > 180000) return 40
  if (fuel > 140000) return 30
  if (fuel > 80000) return 20
  if (fuel > 0) return 10
  return 0
}

export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

/** Does any dragodinde still need this bar's goal? (false => the bar should freeze). */
export const barNeeded = (bar: Bar, enclos: Enclos, meta: Meta): boolean =>
  enclos.mounts.some((d) => !barGoalReached(bar, d.stats, meta))

export const barGoalReached = (bar: Bar, stats: Stats, meta: Meta): boolean =>
  bar.target === null
    ? false
    : bar.target === 'serenity'
      ? Math.abs(stats.serenity) <= meta.serenityGoal
      : stats[bar.target] >= meta.statMax

/** A dragodinde is done when every checked (focused) bar has reached its goal. */
export const isDone = (focus: FocusKey[], stats: Stats, meta: Meta): boolean => {
  if (focus.length === 0) return false
  return focus.every((k) => {
    const bar = meta.fuelBars.find((b) => b.key === k)
    return bar ? barGoalReached(bar, stats, meta) : false
  })
}

export const enclosDoneCount = (enclos: Enclos, meta: Meta): number =>
  enclos.mounts.filter((d) => isDone(enclos.focus, d.stats, meta)).length

/** Stat targets currently focused (for highlighting the dragodinde's stat bars). */
export const focusedStats = (focus: FocusKey[], meta: Meta): Set<StatKey> =>
  new Set(
    focus
      .map((k) => meta.fuelBars.find((b) => b.key === k)?.target)
      .filter((t): t is StatKey => Boolean(t))
  )

export const focusLabels = (focus: FocusKey[], meta: Meta): string[] =>
  focus.map((k) => meta.fuelBars.find((b) => b.key === k)?.label ?? k)

// ---- ETAs ----

const stepBoundary = (fuel: number): number =>
  fuel > 180000 ? 180000 : fuel > 140000 ? 140000 : fuel > 80000 ? 80000 : 0

export const fmtK = (n: number): string => (n >= 1000 ? `${n / 1000}k` : `${n}`)

/** Seconds until the fuel drains past the next step down (band boundary). */
export const etaNextStepSec = (fuel: number, tickMs: number): number | null => {
  const r = rateFor(fuel)
  if (r <= 0) return null
  const ticks = Math.ceil((fuel - stepBoundary(fuel)) / r)
  return ticks * (tickMs / 1000)
}

export const nextStepLabel = (fuel: number): string => fmtK(stepBoundary(fuel))

/** Seconds to drive `stat` to `goal` (direction dir) as the fuel drains; null if fuel runs out first. */
const etaToGoalSec = (
  fuel: number,
  stat: number,
  goal: number,
  dir: number,
  tickMs: number
): number | null => {
  let f = fuel
  let s = stat
  let ticks = 0
  while (dir > 0 ? s < goal : s > goal) {
    const r = rateFor(f)
    if (r <= 0) return null
    s += dir * r
    f -= r
    if (++ticks > 50000) return null
  }
  return ticks * (tickMs / 1000)
}

/**
 * Seconds until a bar "maxes out" — every dragodinde reaches its goal and the bar freezes.
 * Returns null if nothing needs it, "never" if the fuel is insufficient for the laggiest.
 */
/** The serenity window each stat grows in (mirrors src/domain.ts growsAt). */
export const growsAt = (stat: 'endurance' | 'maturite' | 'amour', serenity: number): boolean =>
  stat === 'endurance'
    ? serenity >= -5000 && serenity <= -1
    : stat === 'maturite'
      ? serenity > -2000 && serenity < 2000
      : serenity > 0

export const barEtaToMaxSec = (
  bar: Bar,
  enclos: Enclos,
  meta: Meta,
  tickMs: number
): number | null | 'never' => {
  const fuel = enclos.fuel[bar.key]
  const dir = bar.sign
  const target = bar.target
  if (target === null) return null // XP has no goal to reach
  let maxEta: number | null = null
  for (const d of enclos.mounts) {
    if (barGoalReached(bar, d.stats, meta)) continue
    let goal: number
    if (target === 'serenity') {
      // Entering the [-goal, +goal] band: raising enters at -goal, lowering at +goal.
      // If serenity is already past the band on the bar's side, it can never enter.
      if (dir * d.stats.serenity > meta.serenityGoal) return 'never'
      goal = -dir * meta.serenityGoal
    } else {
      // The game only raises a stat inside its serenity window: outside it, never (until serenity moves).
      if (!growsAt(target, d.stats.serenity)) return 'never'
      goal = meta.statMax
    }
    const eta = etaToGoalSec(fuel, d.stats[target], goal, dir, tickMs)
    if (eta == null) return 'never'
    maxEta = maxEta == null ? eta : Math.max(maxEta, eta)
  }
  return maxEta
}

export const fmtEta = (sec: number | null | 'never'): string => {
  if (sec === 'never') return '∞'
  if (sec == null) return '—'
  if (sec < 60) return `${Math.round(sec)}s`
  const totalMin = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  if (totalMin < 60) return s ? `${totalMin}m${s}s` : `${totalMin}m`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return m ? `${h}h${m}m` : `${h}h`
}
