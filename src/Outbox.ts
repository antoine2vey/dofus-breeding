// Sends the queued Discord messages (repo/outbox.ts), one at a time, in order. A message is claimed
// before it is posted: a crash at any moment loses that one at worst, and never sends it twice.

import { Effect } from 'effect'
import { Discord } from './Discord.js'
import { Repo } from './Repo.js'

/** Older than this, a message says nothing useful any more. */
const EXPIRE_MS = 24 * 3600_000

export const loseUnsettled = Effect.gen(function* () {
  const repo = yield* Repo
  for (const m of yield* repo.loseUnsettled)
    yield* Effect.logWarning(
      `discord: ${m.key} was being sent when the app stopped: not sent again`
    )
})

export const sendQueued = (now: number) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const discord = yield* Discord
    for (const m of yield* repo.expireMessages(now - EXPIRE_MS, now))
      yield* Effect.logWarning(`discord: ${m.key} could not be sent for 24 h: dropped`)
    // A webhook that does not answer keeps its other messages for the next pass.
    const down = new Set<string>()
    for (const m of yield* repo.waitingMessages) {
      if (down.has(m.user_id) || !(yield* repo.claimMessage(m))) continue
      const res = yield* discord.post(m.webhook_url, m.content)
      yield* repo.settleMessage(m, res.ok ? 'sent' : res.unsure ? 'lost' : 'queued', now)
      if (res.unsure)
        yield* Effect.logWarning(`discord: ${m.key} may have arrived or not: not sent again`)
      // 400: Discord refuses this very message, not the others.
      if (!res.ok && res.reason !== 'http-400') down.add(m.user_id)
    }
  })
