// Logging the character off while the enclos need nobody. The engine says what each enclos waits for;
// here the bars are first filled for the whole absence, then the date to come back is left in a file and
// the desktop app closes the game, starts it again at that time (packages/desktop, watchdog.rs) and has
// the breeding window opened again (reopen.ts). The file goes once the game is read again.

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import {
  type BridgeState,
  type FuelSteps,
  type Idle,
  MIN_PAUSE_MS,
  planPause,
  stepOf
} from '@dd/core'

/** After a fill that failed: the inventory panel is not to be read over and over. */
const FILL_AGAIN_MS = 3 * 60_000

/** A purchase put off (the character was busy, a journey failed) is waited for… */
export const TRIP_SOON_MS = 20 * 60_000
/** …but not for ever, when it keeps failing. */
const TRIP_WAIT_MS = 45 * 60_000
/** For the desktop app, which looks every 10 s, to have closed the game before the time comes. */
const RELOG_MS = 60_000

export interface PauseDeps {
  readonly file: string
  readonly steps: FuelSteps
  /** Fill these bars of a paddock. How long to leave it at that (ms), or undefined when it could not be
   *  tried and must be before leaving. Absent: refuelling is off. */
  readonly fill?: (paddock: number, bars: ReadonlyArray<number>) => Promise<number | undefined>
  /** A purchase is about to be tried again. */
  readonly tripSoon?: () => boolean
  readonly busy: () => Promise<string | undefined>
  readonly now: () => number
  readonly log: (line: string) => void
}

export const createPause = ({ file, steps, fill, tripSoon, busy, now, log }: PauseDeps) => {
  /** Paddocks filled as far as the stock went, until when. */
  const filled = new Map<number, number>()
  let nextFill = 0
  let shortSince: number | undefined
  let said = ''
  const stay = (why: string): false => {
    if (why !== said) log(`pause: not leaving, ${why}`)
    said = why
    return false
  }

  const leave = async (until: number) => {
    await writeFile(`${file}.tmp`, String(until), { flush: true })
    await rename(`${file}.tmp`, file)
  }

  return {
    /** Out and in again: for a game session that no longer obeys. */
    relog: () => leave(now() + RELOG_MS),
    /** Fuel was bought, or the game restarted: what could not be filled may be now. */
    forget: () => {
      filled.clear()
      nextFill = 0
    },
    /** The date is dropped: the character stays in the game. */
    cancel: () => rm(file, { force: true }),
    /**
     * The game is read again: true once the pause is over. A player who comes by before the date does
     * not end it, or nobody would bring the character back after they leave (2026-12-25).
     */
    back: async (): Promise<boolean> => {
      const until = Number(await readFile(file, 'utf8').catch(() => Number.NaN))
      if (now() < until) return false
      await rm(file, { force: true })
      return true
    },
    /** One step towards leaving. True: the date is written, nothing more may be done in the game. */
    run: async (state: BridgeState, idle: Idle): Promise<boolean> => {
      const paddocks = [
        ...(state.surveyed ?? []),
        ...(state.openPaddock ? [state.openPaddock] : [])
      ]
      const plan = planPause(steps, idle, paddocks, now())
      if (!plan || plan.bestMs < MIN_PAUSE_MS) return false
      if (!plan.low.length) shortSince = undefined
      const low = fill && plan.low.find((p) => (filled.get(p.paddock) ?? 0) <= now())
      if (low) {
        if (now() < nextFill) return false
        log(`pause: enclos ${low.paddock} needs fuel for ${Math.round(plan.bestMs / 60_000)} min`)
        const rest = await fill(low.paddock, low.bars)
        if (rest === undefined) nextFill = now() + FILL_AGAIN_MS
        else filled.set(low.paddock, now() + rest)
        return false // the next read shows the bars, and a purchase goes first
      }
      if (plan.low.length && tripSoon?.()) {
        shortSince ??= now()
        if (now() - shortSince < TRIP_WAIT_MS) return stay('fuel is to be bought first')
      }
      if (plan.dry.length)
        return stay(`enclos ${plan.dry.join(', ')} would run out of fuel and none can be had`)
      if (plan.ms < MIN_PAUSE_MS) return false
      const why = await busy()
      if (why !== undefined) return stay(why)
      const until = now() + plan.ms
      await leave(until)
      said = ''
      shortSince = undefined
      const slow = plan.low.flatMap(({ paddock, bars }) =>
        bars.map((bar) => `enclos ${paddock} bar ${bar} under step ${stepOf(steps, bar).step}`)
      )
      log(
        `pause: leaving until ${new Date(until).toLocaleTimeString()}` +
          (slow.length ? ` · short of fuel: ${slow.join(', ')}` : '')
      )
      return true
    }
  }
}
