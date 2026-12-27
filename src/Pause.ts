// The character is offline until a set time (core pause.ts). The date is in a file the companion writes
// when it leaves and deletes once it reads the game again; the desktop app closes and starts the game
// on it. Here it is only read, to show it and to expect no read meanwhile.

import { readFileSync } from 'node:fs'

/** After the date, the longest it takes the game to start and be read again. */
export const RETURN_MS = 12 * 60_000

/** Unix ms, or null when the character is not away. */
export const pausedUntil = (file = process.env.PAUSE_FILE): number | null => {
  if (!file) return null
  try {
    const at = Number(readFileSync(file, 'utf8').trim())
    return Number.isSafeInteger(at) && at > 0 ? at : null
  } catch {
    return null
  }
}
