// After the desktop app restarted a frozen game (packages/desktop, watchdog.rs), the character stands
// on some map with the breeding window closed, and nothing can be read until it is open. The app
// leaves a file saying when it did so; only then is the window opened from here. A window the player
// closed, or a game they started themselves, is left alone.

import { readFile, rm } from 'node:fs/promises'
import type { Place, World } from './supply.js'

/** After this long the restart is old news: the player may be using the game. */
export const REOPEN_FOR_MS = 20 * 60_000
const AGAIN_MS = 60_000
const ARRIVAL_MS = 90_000
const POLL_MS = 1_000

/** Enclos du vétéran: where to go when this companion has not seen the window open yet. */
export const DEFAULT_PADDOCK: Place = { x: -19, y: 2 }

export interface ReopenDeps {
  readonly file: string
  readonly world: () => World
  /** Resets the idle detector; false = nothing may be done in game. */
  readonly alive: () => Promise<boolean>
  readonly stopped: () => boolean
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  readonly log: (line: string) => void
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

export const createReopen = (deps: ReopenDeps) => {
  const { file, world, alive, stopped, sleep, now, log } = deps
  let home: Place = DEFAULT_PADDOCK
  let nextTry = 0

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
    await world().travel(home)
    for (const end = now() + ARRIVAL_MS; now() < end && !stopped(); await sleep(POLL_MS)) {
      const here = await world().place()
      if (here && here.x === home.x && here.y === home.y) return true
    }
    log('reopen: not arrived')
    return false
  }

  const attempt = async (): Promise<boolean> => {
    // Looked at before anything else: while the client still loads, the idle detector is not there
    // either, and failing to find it stops every action for good.
    const here = await world().place()
    if (!here) return false
    const busy = await world().busy()
    if (busy !== undefined) {
      log(`reopen: waiting, ${busy}`)
      return false
    }
    if (!(await alive())) return false
    if (await openHere()) return true
    if (here.x === home.x && here.y === home.y) return false
    return (await goHome()) && (await openHere())
  }

  return {
    /** The window is open and read: this is a map it can be opened from. */
    seenOpen: async () => {
      const here = await world()
        .place()
        .catch(() => undefined)
      if (here) home = here
    },
    /** Opens the window again if the app has just restarted the game. */
    run: async (): Promise<void> => {
      if (now() < nextTry) return
      const at = await restartedAt()
      if (at === undefined) return
      if (!(now() - at < REOPEN_FOR_MS)) {
        log('reopen: the restart is too old, leaving the game as it is')
        await rm(file, { force: true })
        return
      }
      nextTry = now() + AGAIN_MS
      const open = await attempt().catch((err: unknown) => {
        log(`reopen: ${messageOf(err)}`)
        return false
      })
      if (!open) return
      log('reopen: the breeding window is open')
      nextTry = 0
      await rm(file, { force: true })
    }
  }
}
