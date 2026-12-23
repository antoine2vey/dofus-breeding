// "Ravitailler maintenant": the player asks for a supply trip without waiting for a refuel to run
// short. Handed to the companion once, with its next read; a click it could not hear in time (game or
// companion away) is forgotten: it must not spend kamas long after.

import { Effect } from 'effect'
import { requireUserId } from './tenant.js'

export const ASK_VALID_MS = 2 * 60_000
const askedBy = new Map<string, number>()

export const askRestock = (now: number) =>
  Effect.map(requireUserId, (uid) => {
    askedBy.set(uid, now)
  })

/** true once per click. */
export const takeRestock = (now: number) =>
  Effect.map(requireUserId, (uid) => {
    const at = askedBy.get(uid)
    askedBy.delete(uid)
    return at !== undefined && now - at < ASK_VALID_MS
  })
