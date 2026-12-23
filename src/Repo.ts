// The store: one service over the SQLite file, put together from src/repo. Every query is scoped to
// the current user (tenant.ts); only the ticker, the alerts and the token lookup see everyone.
//
//   schema     tables and migrations        rows   stored rows ↔ domain types
//   herd       enclos and mounts            live   what the game showed, folded in
//   queue      in-game commands             runs   wave, autopilot, breeding and cloning runs
//   settings   webhook, options, succès, tokens
//   outbox     messages for Discord, each sent once

import { SqlClient } from '@effect/sql'
import { Effect } from 'effect'
import { makeHerd } from './repo/herd.js'
import { makeLive } from './repo/live.js'
import { makeOutbox } from './repo/outbox.js'
import { makeQueue } from './repo/queue.js'
import { makeRuns } from './repo/runs.js'
import { migrate } from './repo/schema.js'
import { makeSettings } from './repo/settings.js'

export type { CompletedItem, DragoPatch, SweepGroup } from './repo/rows.js'

export class Repo extends Effect.Service<Repo>()('app/Repo', {
  effect: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* migrate(sql)
    const runs = makeRuns(sql)
    const queue = makeQueue(sql)
    const settings = makeSettings(sql)
    const herd = makeHerd(sql, queue)
    return {
      ...runs,
      ...queue,
      ...settings,
      ...makeOutbox(sql),
      ...herd,
      ...makeLive(sql, herd)
    }
  })
}) {}
