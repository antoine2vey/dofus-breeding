// Live feed: one snapshot of everything moving between the game and the app, for the web's Live
// page. Read-only: it never decides or queues anything.
//
//   bridge   the last state the companion posted (kept in memory: the DB stores the facts it
//            reconciled, not the read itself), plus the history of reads (live_event 'bridge')
//   engine   autopilot, raising wave (phase, progress, last step), breeding and cloning runs
//   queue    the latest commands in every state, with timings, errors and results
//   herd     enclos (bars, focus, occupants) and every mount still in the game
//   logs     the tails of the companion and backend logs (DD_LIVE_LOG_DIR, set by live-stack.ps1)

import { type BridgeState, lettersOf, type Species } from '@dd/core'
import { Effect } from 'effect'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { breedingStatus } from './Breeding.js'
import { cloningStatus } from './Cloning.js'
import { cycleStatus } from './Cycle.js'
import { waveStatus } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

const lastBridge = new Map<string, { at: number; state: BridgeState }>()

/** Called by the bridge ingest with every state the companion posts. */
export const rememberBridge = (species: Species, state: BridgeState) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    lastBridge.set(`${uid}:${species}`, { at: Date.now(), state })
  })

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g

/** The last `lines` lines of a file, reading at most `maxBytes` from its end; [] if unreadable. */
const tail = (path: string, lines: number, maxBytes = 96 * 1024) =>
  Effect.promise(async () => {
    try {
      const fh = await open(path, 'r')
      try {
        const { size } = await fh.stat()
        const len = Math.min(size, maxBytes)
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, size - len)
        const all = buf.toString('utf8').replace(ANSI, '').split(/\r?\n/).filter((l) => l.trim() !== '')
        // The first line may be cut in the middle when the read did not start at the file's start.
        return (len < size ? all.slice(1) : all).slice(-lines)
      } finally {
        await fh.close()
      }
    } catch {
      return [] as string[]
    }
  })

const parse = <T>(s: string | null): T | null => {
  if (!s) return null
  try {
    return JSON.parse(s) as T
  } catch {
    return null
  }
}

export const liveFeed = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const enclos = yield* repo.all
    const stable = yield* repo.stable
    const levels = new Map((yield* repo.levels).map((r) => [r.id, r]))
    const mounts = [...enclos.flatMap((e) => e.mounts), ...stable]
      .filter((m) => m.species === species && !m.gone)
      .map((m) => {
        const l = levels.get(m.id)
        return {
          id: m.id,
          name: m.name,
          color: m.color,
          sex: m.sex,
          status: m.status,
          keeper: m.keeper,
          enclosId: m.enclosId,
          stats: m.stats,
          level: l?.level ?? null,
          xp: l?.xp ?? null,
          gameUuid: m.gameUuid ?? null
        }
      })
    const gone = [...levels.values()].filter((r) => r.gone === 1).length

    const commands = (yield* repo.recentCommands(80)).map((c) => ({
      id: c.id,
      kind: c.kind,
      state: c.state,
      attempts: c.attempts,
      error: c.last_error,
      createdAt: c.created_at,
      leasedAt: c.leased_at,
      ackedAt: c.acked_at,
      payload: parse<Record<string, unknown>>(c.payload),
      result: parse<Record<string, unknown>>(c.result)
    }))
    const reads = (yield* repo.recentLiveEvents('bridge', 60)).map((e) => ({
      at: e.observed_at,
      ...(parse<{ rides?: number; complete?: boolean; open?: number | null; events?: string[] }>(e.body) ?? {})
    }))

    const dir = process.env['DD_LIVE_LOG_DIR']
    const logs = dir
      ? {
          companion: yield* tail(join(dir, 'companion.log'), 250),
          errors: yield* tail(join(dir, 'companion.err.log'), 60, 32 * 1024),
          backend: yield* tail(join(dir, 'backend.log'), 120)
        }
      : null

    return {
      now: Date.now(),
      species,
      live: yield* repo.liveStatus(),
      bridge: lastBridge.get(`${uid}:${species}`) ?? null,
      reads,
      cycle: yield* cycleStatus(species),
      // The naming convention: whether the loop renames mounts, and the colour letters to read them.
      naming: { rename: (yield* repo.getSpeciesConfig)[species].rename, letters: lettersOf(species) },
      wave: yield* waveStatus(species),
      breeding: yield* breedingStatus(species),
      cloning: yield* cloningStatus(species),
      commands,
      enclos: enclos.map((e) => ({
        id: e.id,
        name: e.name,
        gameId: e.gameId ?? null,
        fuel: e.fuel,
        focus: e.focus,
        mountIds: e.mounts.map((m) => m.id)
      })),
      mounts,
      gone,
      logs
    }
  })
