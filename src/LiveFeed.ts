// Live feed: a snapshot of everything moving between the game and the app, pushed to the page on
// every change (/api/live/stream), and the long parts apart, for its Diagnostic tab (liveDetail). Read-only: it never decides or queues anything.
//
//   bridge   the last state the companion posted (kept in memory: the DB stores the facts it
//            reconciled, not the read itself), plus the history of reads (live_event 'bridge')
//   engine   autopilot, raising wave (phase, progress, last step), breeding and cloning runs,
//            and the forecast
//   queue    the latest commands in every state, with timings, errors and results
//   herd     enclos (bars, focus, occupants) and every mount still in the game
//   logs     the tails of the companion and backend logs (DD_LIVE_LOG_DIR, set by live-stack.ps1)

import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { type BridgeState, lettersOf, readIsComplete, type Species } from '@dd/core'
import { Effect } from 'effect'
import { problemsOf } from './Alerts.js'
import { listBackups } from './Backup.js'
import { breedingStatus } from './Breeding.js'
import { cloningStatus } from './Cloning.js'
import { cycleStatus } from './Cycle.js'
import { doingNow } from './Doing.js'
import { forecastStatus } from './Forecast.js'
import { spentYesterday } from './News.js'
import { pausedUntil } from './Pause.js'
import { waveStatus } from './Pipeline.js'
import { Repo } from './Repo.js'
import { requireUserId } from './tenant.js'

const lastBridge = new Map<string, { at: number; state: BridgeState }>()

/** When the companion last posted a read (this backend run). */
export const lastReadAt = (uid: string, species: Species): number | null =>
  lastBridge.get(`${uid}:${species}`)?.at ?? null

/** Called by the bridge ingest with every state the companion posts. */
export const rememberBridge = (species: Species, state: BridgeState) =>
  Effect.gen(function* () {
    const uid = yield* requireUserId
    lastBridge.set(`${uid}:${species}`, { at: Date.now(), state })
  })

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is what starts a colour code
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
        const all = buf
          .toString('utf8')
          .replace(ANSI, '')
          .split(/\r?\n/)
          .filter((l) => l.trim() !== '')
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

const COMMANDS = 40
/** The page shows a birth for less than this. */
const BORN_MS = 10 * 60_000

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

    const commands = (yield* repo.recentCommands(COMMANDS)).map((c) => ({
      id: c.id,
      species: c.species,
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
    const bridge = lastBridge.get(`${uid}:${species}`)
    const now = Date.now()
    const breeding = yield* breedingStatus(species)
    const cloning = yield* cloningStatus(species)
    const wave = yield* waveStatus(species)
    const gameIds = new Map(enclos.map((e) => [e.id, Number(e.gameId)]))
    const colors = new Map(mounts.map((m) => [m.id, m.color]))
    const born = (yield* repo.colorsAnnounced(now - BORN_MS, now + 1))
      .filter((c) => c.species === species)
      .at(-1)
    const backups = process.env.BACKUP_DIR ? listBackups(process.env.BACKUP_DIR) : null

    return {
      now,
      species,
      live: yield* repo.liveStatus(),
      // Of the read, only what the enclos cards show: the rides are already in `mounts`.
      bridge: bridge
        ? {
            at: bridge.at,
            rides: bridge.state.rides.length,
            whole: readIsComplete(bridge.state),
            openPaddock: bridge.state.openPaddock,
            surveyed: bridge.state.surveyed ?? []
          }
        : null,
      pausedUntil: pausedUntil(),
      problems: yield* problemsOf(species),
      spentYesterday: spentYesterday(now),
      backup: backups && { last: backups[0]?.at ?? null, count: backups.length },
      cycle: yield* cycleStatus(species),
      // What the herd as it stands will give, and when.
      ...(yield* forecastStatus(species)),
      // The naming convention: whether the loop renames mounts, and the colour letters to read them.
      naming: {
        rename: (yield* repo.getSpeciesConfig)[species].rename,
        letters: lettersOf(species)
      },
      wave,
      breeding,
      cloning,
      doing: doingNow({
        species,
        now,
        breeding,
        cloning,
        commands,
        rounds: wave.enclos.map((e) => ({ ...e, enclos: gameIds.get(e.enclosId) ?? 0 })),
        colorOf: (id) => colors.get(id)
      }),
      // The last colour born for the first time, for a few minutes.
      born: born ? { color: born.color, at: born.at } : null,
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
      gone
    }
  })

/** The parts only the Diagnostic tab shows: the raw read, the read history and the log tails. */
export const liveDetail = (species: Species) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const uid = yield* requireUserId
    const reads = (yield* repo.recentLiveEvents('bridge', 60)).map((e) => ({
      at: e.observed_at,
      ...(parse<{ rides?: number; complete?: boolean; open?: number | null; events?: string[] }>(
        e.body
      ) ?? {})
    }))
    const dir = process.env.DD_LIVE_LOG_DIR
    const logs = dir
      ? {
          companion: yield* tail(join(dir, 'companion.log'), 250),
          errors: yield* tail(join(dir, 'companion.err.log'), 60, 32 * 1024),
          backend: yield* tail(join(dir, 'backend.log'), 120)
        }
      : null
    return { bridge: lastBridge.get(`${uid}:${species}`) ?? null, reads, logs }
  })
