// After the desktop app restarted a frozen game (packages/desktop, watchdog.rs), the character stands
// on some map with the breeding window closed, and nothing can be read until it is open. The app
// leaves a file saying when it did so; only then is the window opened from here. A window the player
// closed, or a game they started themselves, is left alone.

import { readFile, rm } from 'node:fs/promises'
import type { Place, World } from './supply.js'

/** After this long the restart is old news: the player may be using the game. */
export const REOPEN_FOR_MS = 45 * 60_000
const AGAIN_MS = 60_000
const ARRIVAL_MS = 90_000
/** A journey can stall where it starts (2026-12-25, just after a login): asked again after this long. */
const STILL_MS = 25_000
const POLL_MS = 1_000
/** A session can stay broken (2026-12-25: the click on the enclos did nothing): then a new one. */
const TRIES = 3
const RELOGS = 2

/** Enclos du vétéran: where to go when this companion has not seen the window open yet. */
export const DEFAULT_PADDOCK: Place = { x: -19, y: 2 }

export interface ReopenDeps {
  readonly file: string
  readonly world: () => World
  /** Resets the idle detector; false = nothing may be done in game. */
  readonly alive: () => Promise<boolean>
  readonly stopped: () => boolean
  /** Has the game closed and started again. Absent: not allowed. */
  readonly relog?: () => Promise<void>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  readonly log: (line: string) => void
}

const samePlace = (a: Place, b: Place) => a.x === b.x && a.y === b.y

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

export const createReopen = (deps: ReopenDeps) => {
  const { file, world, alive, stopped, relog, sleep, now, log } = deps
  let home: Place = DEFAULT_PADDOCK
  let nextTry = 0
  let failed = 0
  let relogs = 0

  /** When the app restarted the game (Unix ms); undefined = it did not. */
  const restartedAt = async (): Promise<number | undefined> => {
    const text = await readFile(file, 'utf8').catch(() => undefined)
    return text === undefined ? undefined : Number(text.trim() || Number.NaN)
  }

  const openHere = () =>
    world()
      .openPaddocks()
      .then(
        () => true,
        (err: unknown) => {
          log(`reopen: not from here: ${messageOf(err)}`)
          return false
        }
      )

  const goHome = async (): Promise<boolean> => {
    log(`reopen: going to ${home.x},${home.y}`)
    let from = await world().place()
    await world().travel(home)
    let movedAt = now()
    for (const end = now() + ARRIVAL_MS; now() < end && !stopped(); await sleep(POLL_MS)) {
      const here = await world().place()
      if (here && samePlace(here, home)) return true
      if (here && !(from && samePlace(here, from))) {
        from = here
        movedAt = now()
      } else if (now() - movedAt >= STILL_MS && (await world().busy()) === undefined) {
        log('reopen: the character does not move, asking again')
        await world().travel(home)
        movedAt = now()
      }
    }
    log('reopen: not arrived')
    return false
  }

  const attempt = async (): Promise<'open' | 'failed' | 'later'> => {
    // Looked at before anything else: while the client still loads, the idle detector is not there
    // either, and failing to find it stops every action for good.
    const here = await world().place()
    if (!here) return 'later'
    const busy = await world().busy()
    if (busy !== undefined) {
      log(`reopen: waiting, ${busy}`)
      return 'later'
    }
    if (!(await alive())) return 'later'
    if (await openHere()) return 'open'
    if (samePlace(here, home)) return 'failed'
    return (await goHome()) && (await openHere()) ? 'open' : 'failed'
  }

  return {
    /**
     * Notes where the window is open. Asked of the window itself: the client also has an open enclos
     * in memory after a login, wherever the character stands.
     */
    seenOpen: async () => {
      const here = await world()
        .paddocksOpen()
        .then((open) => (open ? world().place() : undefined))
        .catch(() => undefined)
      if (here) home = here
    },
    /**
     * Opens the window again if the app has just restarted the game. False = still to be opened:
     * what the client has in memory is not worth reading.
     */
    run: async (): Promise<boolean> => {
      const at = await restartedAt()
      if (at === undefined) return true
      if (now() < nextTry) return false
      if (!(now() - at < REOPEN_FOR_MS)) {
        log('reopen: the restart is too old, leaving the game as it is')
        await rm(file, { force: true })
        return true
      }
      nextTry = now() + AGAIN_MS
      const outcome = await attempt().catch((err: unknown) => {
        log(`reopen: ${messageOf(err)}`)
        return 'failed' as const
      })
      if (outcome === 'later') return false
      if (outcome === 'failed') {
        if (++failed >= TRIES && relog && relogs < RELOGS && !stopped()) {
          failed = 0
          relogs++
          log(`reopen: ${TRIES} failures, starting the game again (${relogs} of ${RELOGS})`)
          await relog()
        }
        return false
      }
      log('reopen: the breeding window is open')
      nextTry = 0
      failed = 0
      relogs = 0
      await rm(file, { force: true })
      return true
    }
  }
}
