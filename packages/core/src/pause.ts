// When may the character log off, and until when? While every enclos is in one of its two long phases
// (endurance + maturité, amour), the bars do all the work and the server goes on without the player.
// Pure: the engine says what each enclos still waits for (waveIdle), and the companion, which knows the
// fuel steps and has just read the bars, works out the date and the bars to fill first (planPause).

import type { BridgeOpenPaddock } from './bridge.js'
import type { FuelKey } from './live.js'
import { WAVE_FRESH_MS, WAVE_STAT_MAX, type Wave, type WaveMount } from './pipeline.js'
import { bandRate, FUEL_STEPS, type FuelSteps, stepOf } from './refuel.js'

/** Closing the game and coming back takes about 5 min: a shorter wait is spent in game. */
export const MIN_PAUSE_MS = 20 * 60_000
const TICK_MS = 10_000

/** Bridge bar kinds. */
const KIND = { endurance: 2, maturite: 3, amour: 4 } as const satisfies Partial<
  Record<FuelKey, number>
>

export interface EnclosWait {
  /** Game paddock index. */
  readonly paddock: number
  /** The bars its phase waits for, and the points each must still give. */
  readonly bars: ReadonlyArray<{ readonly kind: number; readonly points: number }>
}
export interface Idle {
  readonly enclos: ReadonlyArray<EnclosWait>
  /** Something else is to be done in the game at this time (Unix ms). */
  readonly by?: number
}

/** What each enclos of the wave waits for; null when one is in a short phase, or has a mount that is not
 *  in it or was not read recently. */
export function waveIdle(
  wave: Wave,
  mounts: ReadonlyArray<WaveMount>,
  paddockOf: ReadonlyMap<number, number>,
  now: number
): ReadonlyArray<EnclosWait> | null {
  const running = (wave.groups ?? []).filter((g) => g.phase !== 'done')
  const byId = new Map(mounts.map((m) => [m.id, m]))
  const out: EnclosWait[] = []
  for (const g of running) {
    const paddock = paddockOf.get(g.enclosId)
    if (!paddock || (g.phase !== 'build' && g.phase !== 'love')) return null
    const members = g.mountIds.map((id) => byId.get(id))
    const stats = members.flatMap((m) =>
      m && m.enclosId === g.enclosId && m.syncedAt !== null && now - m.syncedAt <= WAVE_FRESH_MS
        ? [m.stats]
        : []
    )
    if (stats.length < members.length) return null
    const keys = g.phase === 'build' ? (['endurance', 'maturite'] as const) : (['amour'] as const)
    const bars = keys
      .map((key) => ({
        kind: KIND[key],
        points: Math.max(0, ...stats.map((s) => WAVE_STAT_MAX - s[key]))
      }))
      .filter((b) => b.points > 0)
    if (!bars.length) return null
    out.push({ paddock, bars })
  }
  return out.length ? out : null
}

/** Let a bar run until it has given `points` or for `ticks`, whichever comes first, or until empty. */
const runBar = (value: number, limit: { points?: number; ticks?: number }) => {
  let left = limit.points ?? Number.POSITIVE_INFINITY
  let ticks = 0
  let v = value
  while (v > 0 && left > 0 && ticks < (limit.ticks ?? Number.POSITIVE_INFINITY)) {
    const rate = bandRate(v)
    const floor = Math.max(0, ...Object.values(FUEL_STEPS).flatMap((s) => (s.to < v ? [s.to] : [])))
    const n = Math.min(
      Math.ceil((v - floor) / rate),
      Math.ceil(left / rate),
      (limit.ticks ?? Number.POSITIVE_INFINITY) - ticks
    )
    ticks += n
    left -= n * rate
    v = Math.max(0, v - n * rate)
  }
  return {
    value: v,
    ticks: left > 0 && limit.points !== undefined ? Number.POSITIVE_INFINITY : ticks
  }
}

export interface PausePlan {
  /** Until the first enclos ends its phase, with the bars in `low` filled first. */
  readonly bestMs: number
  /** The same with the bars as they are: slower once one drops a step. */
  readonly ms: number
  /** Bars that would drop below their step before `bestMs`. */
  readonly low: ReadonlyArray<{ readonly paddock: number; readonly bars: ReadonlyArray<number> }>
  /** Enclos where a bar the phase waits for would be empty before `ms`. */
  readonly dry: ReadonlyArray<number>
}

/** undefined: an enclos was not read, or does not run the bars it waits for. */
export function planPause(
  steps: FuelSteps,
  idle: Idle,
  paddocks: ReadonlyArray<BridgeOpenPaddock>,
  now: number
): PausePlan | undefined {
  const enclos = idle.enclos.flatMap(({ paddock, bars }) => {
    const seen = paddocks.find((p) => p.index === paddock)
    const on = seen?.bars.filter((b) => seen.checked.includes(b.kind)) ?? []
    const waited = bars.flatMap(({ kind, points }) => {
      const bar = on.find((b) => b.kind === kind)
      return bar ? [{ kind, points, value: bar.value }] : []
    })
    return waited.length === bars.length ? [{ paddock, on, waited }] : []
  })
  if (enclos.length < idle.enclos.length) return undefined
  const by =
    idle.by === undefined ? Number.POSITIVE_INFINITY : Math.floor((idle.by - now) / TICK_MS)
  type Waited = (typeof enclos)[number]['waited'][number]
  const firstEnd = (value: (b: Waited) => number) =>
    Math.min(
      by,
      ...enclos.map((e) =>
        Math.max(...e.waited.map((b) => runBar(value(b), { points: b.points }).ticks))
      )
    )
  const best = firstEnd(({ kind, points, value }) => {
    const { at, to } = stepOf(steps, kind)
    return runBar(value, { points }).value < at ? Math.max(value, to) : value
  })
  const actual = firstEnd((b) => b.value)
  const low = enclos.flatMap(({ paddock, on }) => {
    const bars = on
      .filter((b) => runBar(b.value, { ticks: best }).value < stepOf(steps, b.kind).at)
      .map((b) => b.kind)
    return bars.length ? [{ paddock, bars }] : []
  })
  const dry = enclos
    .filter((e) =>
      e.waited.some((b) => b.points > 0 && runBar(b.value, { ticks: actual }).value <= 0)
    )
    .map((e) => e.paddock)
  return { bestMs: best * TICK_MS, ms: actual * TICK_MS, low, dry }
}
