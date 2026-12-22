import { fileURLToPath } from 'node:url'
import {
  BRIDGE_CALIBRATION,
  type BridgeState,
  type Deviation,
  bridgeEvents,
  holdIntents,
  readIsComplete,
  type LiveCalibration,
  type LiveEvent,
  normalizeSpecies,
  purchasePlan,
  reconcile,
  resolveColorOf,
  rideOfSpecies,
  SPECIES,
  SPECIES_LIST,
  type Species,
  type SpeciesConfig
} from '@dd/core'
import { colourIdToName } from '@dd/protocol'
import {
  FileSystem,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse
} from '@effect/platform'
import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest'
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node'
import { Config, Effect, Option } from 'effect'
import { auth } from './auth.js'
import { Discord } from './Discord.js'
import {
  BARS,
  FOCUSABLE,
  MAX_DRAGODINDES,
  MAX_ENCLOS,
  MAX_FOCUS,
  PARENT_LEVEL,
  SERENITY_GOAL,
  SERENITY_MAX,
  SERENITY_MIN,
  STAT_MAX
} from './domain.js'
import { type DragoPatch, Repo } from './Repo.js'
import { breedingStatus, runBreeding, startBreeding, stopBreeding } from './Breeding.js'
import { cloningStatus, runCloning, startCloning, stopCloning } from './Cloning.js'
import { cycleStatus, holdCycle, runCycle, startCycle, stopCycle } from './Cycle.js'
import { observeRides, runWave, wavePlan } from './Pipeline.js'
import { liveFeed, rememberBridge } from './LiveFeed.js'
import { requireUserId, withUser } from './tenant.js'

// Last automatic purge (in-memory: a restart purges again at the next whole-herd read).
const PURGE_EVERY_MS = 3600_000
let lastPurge = 0

// Built React app (see web/). Run `cd web && npm run build`.
const WEB_DIR = fileURLToPath(new URL('../web/dist', import.meta.url))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}
const contentTypeFor = (p: string): string =>
  CONTENT_TYPES[p.slice(p.lastIndexOf('.'))] ?? 'application/octet-stream'

const NO_BUILD = `<!doctype html><meta charset="utf-8">
<body style="font-family:system-ui;background:#14151a;color:#e7e9ee;padding:40px">
<h1>🐉 Frontend not built</h1>
<p>Run <code>cd web &amp;&amp; npm install &amp;&amp; npm run build</code>,
or in dev <code>cd web &amp;&amp; npm run dev</code> (proxies to this server).</p>`

const serveStatic = (rel: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(`${WEB_DIR}/${rel}`)
    return HttpServerResponse.uint8Array(bytes, { contentType: contentTypeFor(rel) })
  }).pipe(
    Effect.catchAll(() =>
      Effect.succeed(
        rel === 'index.html'
          ? HttpServerResponse.text(NO_BUILD, { contentType: 'text/html; charset=utf-8' })
          : HttpServerResponse.text('Not found', { status: 404 })
      )
    )
  )

const readBody = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((req) => req.json),
  Effect.catchAll(() => Effect.succeed<unknown>({}))
)

const idParam = HttpRouter.params.pipe(Effect.map((p) => Number(p['id'])))

// ── Better Auth (Discord OAuth + sessions) ───────────────────────────────────
const baNodeHandler = toNodeHandler(auth)

/** Bridge Better Auth's Node handler into the Effect router by handing it the raw Node req/res.
 *  Better Auth writes + ends the response itself (incl. its Set-Cookies); Effect's server detects
 *  the already-ended socket (writableEnded) and won't double-write, so the returned value is moot. */
const betterAuthApp = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest
  const nodeReq = NodeHttpServerRequest.toIncomingMessage(req)
  const nodeRes = NodeHttpServerRequest.toServerResponse(req)
  yield* Effect.promise(async () => {
    await baNodeHandler(nodeReq, nodeRes)
  })
  return HttpServerResponse.empty()
})

/** The signed-in user for this request (via the Better Auth session cookie), or None. */
const sessionUser = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest
  const nodeReq = NodeHttpServerRequest.toIncomingMessage(req)
  const session = yield* Effect.tryPromise(() =>
    auth.api.getSession({ headers: fromNodeHeaders(nodeReq.headers) })
  ).pipe(Effect.orElseSucceed(() => null))
  return Option.fromNullable(session?.user ?? null)
})

/** Gate every /api/* route (except the /api/auth/* handshake) behind a valid session. Live-agent
 *  routes additionally accept a bearer token, which resolves to the same per-user scope. */
export const authGate = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const path = req.url.split('?')[0]
    if (path.startsWith('/api/') && !path.startsWith('/api/auth/')) {
      const header = req.headers['authorization'] ?? ''
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null
      if (token) {
        const repo = yield* Repo
        const uid = yield* repo.liveTokenResolve(token)
        if (!uid) return HttpServerResponse.unsafeJson({ error: 'bad token' }, { status: 401 })
        yield* repo.claimOrphansIfSeedOwner(uid)
        return yield* withUser(uid, app)
      }
      const user = yield* sessionUser
      if (Option.isNone(user)) {
        return HttpServerResponse.unsafeJson({ error: 'unauthenticated' }, { status: 401 })
      }
      const repo = yield* Repo
      yield* repo.claimOrphansIfSeedOwner(user.value.id) // one-time: pre-multi-user data → the seed owner
      return yield* withUser(user.value.id, app) // every Repo query in `app` is now scoped to this user
    }
    return yield* app
  })
)

// Split across two pipes: HttpRouter.pipe is typed for at most 20 combinators.
const router1 = HttpRouter.empty.pipe(
  HttpRouter.get('/', serveStatic('index.html')),
  HttpRouter.get(
    '/assets/:name',
    Effect.gen(function* () {
      const p = yield* HttpRouter.params
      return yield* serveStatic(`assets/${p['name'] ?? ''}`)
    })
  ),
  HttpRouter.get(
    '/rewards/:name',
    Effect.gen(function* () {
      const p = yield* HttpRouter.params
      return yield* serveStatic(`rewards/${p['name'] ?? ''}`)
    })
  ),

  HttpRouter.get(
    '/api/state',
    Effect.gen(function* () {
      const repo = yield* Repo
      const discord = yield* Discord
      const enclos = yield* repo.all
      const stable = yield* repo.stable
      // Achievements (succès) are per-species — colours overlap across species, so the goal sets
      // must be keyed by species. The frontend pulls each species' colour/letter data from @dd/core.
      const achievements: Record<string, ReadonlyArray<string>> = {}
      for (const s of SPECIES_LIST) achievements[s] = yield* repo.getAchievements(s)
      const speciesConfig = yield* repo.getSpeciesConfig
      const webhookConfigured = yield* discord.isConfigured
      const webhookUrl = yield* repo.getWebhook // owner's own webhook, for their settings input
      const live = yield* repo.liveStatus()
      const tickMs = yield* Config.integer('TICK_MS').pipe(Config.withDefault(10000))
      return HttpServerResponse.unsafeJson({
        enclos,
        stable,
        achievements,
        settings: {
          webhookConfigured,
          webhookUrl,
          liveConfigured: live.linked,
          speciesConfig
        },
        meta: {
          fuelBars: BARS,
          focusable: FOCUSABLE,
          maxFocus: MAX_FOCUS,
          statMax: STAT_MAX,
          serenityMin: SERENITY_MIN,
          serenityMax: SERENITY_MAX,
          serenityGoal: SERENITY_GOAL,
          tickMs,
          maxEnclos: MAX_ENCLOS,
          maxMounts: MAX_DRAGODINDES,
          maxDragodindes: MAX_DRAGODINDES, // back-compat alias
          species: SPECIES_LIST.map((s) => ({
            species: s,
            label: SPECIES[s].label,
            icon: SPECIES[s].icon,
            accent: SPECIES[s].accent
          }))
        }
      })
    })
  ),
)

const router2 = router1.pipe(

  HttpRouter.patch(
    '/api/dragodinde/:id',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      // Only the keeper flag is the app's own; every other fact comes from the game reads.
      const body = (yield* readBody) as DragoPatch
      if (typeof body.keeper !== 'boolean')
        return HttpServerResponse.unsafeJson({ error: 'only keeper can be set' }, { status: 400 })
      const updated = yield* repo.patchDrago(id, { keeper: body.keeper })
      return Option.match(updated, {
        onNone: () => HttpServerResponse.unsafeJson({ error: 'Not found' }, { status: 404 }),
        onSome: (d) => HttpServerResponse.unsafeJson(d)
      })
    })
  ),

  HttpRouter.post(
    '/api/settings',
    Effect.gen(function* () {
      const repo = yield* Repo
      const discord = yield* Discord
      const body = (yield* readBody) as {
        webhookUrl?: unknown
        speciesConfig?: unknown
      }
      if (typeof body.webhookUrl === 'string') yield* repo.setWebhook(body.webhookUrl.trim())
      if (body.speciesConfig && typeof body.speciesConfig === 'object')
        yield* repo.setSpeciesConfig(body.speciesConfig as SpeciesConfig)
      const webhookConfigured = yield* discord.isConfigured
      const speciesConfig = yield* repo.getSpeciesConfig
      return HttpServerResponse.unsafeJson({ webhookConfigured, speciesConfig })
    })
  )
)


/**
 * Colour ids missing from the static table (a colour bred for the first time: its newborn has no
 * name to decode yet), named from the game's family label ("Dragodinde Turquoise") when that label
 * is exactly one known colour of the species. Without it the first Turquoise stayed unmatched and
 * the breeding run waited on it for good.
 */
const learnColourIds = (species: Species, state: BridgeState): ReadonlyMap<number, string> => {
  const label = SPECIES[species].label
  const out = new Map<number, string>()
  for (const r of state.rides) {
    if (colourIdToName(species, r.colourId) !== undefined || !rideOfSpecies(r, label)) continue
    const name = resolveColorOf(species, r.family.slice(label.length).trim())
    if (name) out.set(r.colourId, name)
  }
  return out
}

/** Fold reconcile events into the store one at a time, refreshing the live state after every
 *  event that changed something (later events must see rows earlier ones created). Shared by the
 *  packet ingest and the bridge ingest so there is exactly one reconcile path. */
const reconcileEvents = (
  species: Species,
  events: ReadonlyArray<LiveEvent>,
  calibration?: LiveCalibration,
  /** Colour ids the static table lacks, named from the game's own family label this read. */
  learned?: ReadonlyMap<number, string>
) =>
  Effect.gen(function* () {
    const repo = yield* Repo
    const stateNow = Effect.map(repo.liveStateFor(species), (s) =>
      calibration ? { ...s, calibration } : s
    )
    let state = yield* stateNow
    const unmatched: unknown[] = []
    const deviations: Deviation[] = []
    const unmapped: unknown[] = []
    const applied = { patches: 0, created: 0, sterilised: 0 }
    for (const event of events) {
      const res = reconcile(state, species, event, Date.now(), (id) => colourIdToName(species, id) ?? (id === undefined ? undefined : learned?.get(id)))
      unmatched.push(...res.unmatched)
      deviations.push(...res.deviations)
      unmapped.push(...res.unmapped)
      if (res.patches.length) {
        const done = yield* repo.applyLivePatches(species, res.patches)
        applied.patches += done.applied
        applied.created += done.created.length
        applied.sterilised += done.sterilised
        state = yield* stateNow
      }
    }
    // One line per distinct unmapped kind, not one per mount that carried it.
    const distinct = [...new Map(unmapped.map((u) => [JSON.stringify(u), u])).values()]
    return { applied, unmatched, deviations, unmapped: distinct }
  })

// Live-agent routes: bearer-token auth (see authGate), so they live outside the session-only chain.
const router3 = router2.pipe(
  HttpRouter.post(
    '/api/live/token',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { build?: string }
      const token = yield* repo.liveTokenCreate(body.build?.slice(0, 64))
      // Returned once; only its hash is stored.
      return HttpServerResponse.unsafeJson({ token })
    })
  ),

  HttpRouter.del(
    '/api/live/token',
    Effect.gen(function* () {
      const repo = yield* Repo
      yield* repo.liveTokenRevoke()
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),
  HttpRouter.get(
    '/api/cycle',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      return HttpServerResponse.unsafeJson({ cycle: yield* cycleStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/cycle',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string; steps?: unknown }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start') return HttpServerResponse.unsafeJson({ cycle: yield* startCycle(species) })
      if (body.action === 'stop') {
        yield* stopCycle(species)
        return HttpServerResponse.unsafeJson({ cycle: yield* cycleStatus(species) })
      }
      // hold: before the given steps (default breeding and cloning); release: before none.
      if (body.action === 'hold' || body.action === 'release') {
        const all = ['breed', 'clone', 'raise'] as const
        const steps =
          body.action === 'release'
            ? []
            : Array.isArray(body.steps)
              ? all.filter((s) => (body.steps as unknown[]).includes(s))
              : (['breed', 'clone'] as const)
        return HttpServerResponse.unsafeJson({ cycle: yield* holdCycle(species, steps) })
      }
      return HttpServerResponse.unsafeJson({ error: 'action must be start, stop, hold or release' }, { status: 400 })
    })
  ),
  // Renaming to the naming convention: on or off for a species.
  HttpRouter.post(
    '/api/naming',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { species?: string; rename?: unknown }
      const species = normalizeSpecies(body.species)
      if (typeof body.rename !== 'boolean')
        return HttpServerResponse.unsafeJson({ error: 'rename must be true or false' }, { status: 400 })
      const cfg = yield* repo.getSpeciesConfig
      yield* repo.setSpeciesConfig({ ...cfg, [species]: { ...cfg[species], rename: body.rename } })
      return HttpServerResponse.unsafeJson({ rename: (yield* repo.getSpeciesConfig)[species].rename })
    })
  ),
  HttpRouter.get(
    '/api/breeding',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      return HttpServerResponse.unsafeJson({ run: yield* breedingStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/breeding',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start') return HttpServerResponse.unsafeJson({ run: yield* startBreeding(species) })
      if (body.action === 'stop') {
        yield* stopBreeding(species)
        return HttpServerResponse.unsafeJson({ run: yield* breedingStatus(species) })
      }
      return HttpServerResponse.unsafeJson({ error: 'action must be start or stop' }, { status: 400 })
    })
  ),
  HttpRouter.get(
    '/api/live/status',
    Effect.gen(function* () {
      const repo = yield* Repo
      return HttpServerResponse.unsafeJson(yield* repo.liveStatus())
    })
  ),

  // Bridge ingest: the companion reads the client's own objects through the in-process bridge and
  // posts the flattened state. Same reconcile path as the packet ingest; a name off the naming
  // convention is queued as a rename back to it.
  HttpRouter.post(
    '/api/live/bridge',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { build?: string; species?: string; state?: BridgeState }
      const species = normalizeSpecies(body.species)
      const state = body.state
      if (!state || !Array.isArray(state.rides) || !Array.isArray(state.paddocks)) {
        return HttpServerResponse.unsafeJson({ error: 'state required' }, { status: 400 })
      }
      // Commands not yet confirmed: their mounts/paddocks keep the app's word until acked.
      const open = [...(yield* repo.listCommands('pending')), ...(yield* repo.listCommands('sent'))]
      const moving = new Set<string>()
      const barsOf = new Set<number>()
      const renaming = new Map<string, string>()
      // Only recent ones: with no companion executing, a pending command must not freeze a mount.
      const since = Date.now() - 120_000
      for (const c of open) {
        if (c.created_at < since) continue
        const p = JSON.parse(c.payload) as { uuid?: unknown; paddock?: unknown; name?: unknown }
        if (c.kind === 'move' && typeof p.uuid === 'string') moving.add(p.uuid)
        if (c.kind === 'focus' && typeof p.paddock === 'number') barsOf.add(p.paddock)
        if (c.kind === 'rename' && typeof p.uuid === 'string' && typeof p.name === 'string')
          renaming.set(p.uuid, p.name)
      }
      const events = holdIntents(bridgeEvents(state, SPECIES[species].label), {
        moving,
        barsOf,
        renaming
      })
      const result = yield* reconcileEvents(species, events, BRIDGE_CALIBRATION, learnColourIds(species, state))
      // A name off the convention is renamed back in the game. The expected name is rebuilt from
      // the facts just stored (the game's own colour, sex and parent colours, plus the app's
      // keeper flag), so a stale row never pushes a wrong name. One rename at a time per mount,
      // and none again for 10 minutes after one failed.
      // Only while renaming is on for the species (the loop itself never needs the names).
      const named = result.deviations.filter((d) => d.field === 'name')
      if (named.length && (yield* repo.getSpeciesConfig)[species].rename) {
        const fresh = (yield* repo.liveStateFor(species)).expectedNames
        const busy = new Set(
          open.filter((c) => c.kind === 'rename').map((c) => (JSON.parse(c.payload) as { uuid?: string }).uuid)
        )
        const failed = new Set(
          (yield* repo.listCommands('failed'))
            .filter((c) => c.kind === 'rename' && c.created_at > Date.now() - 600_000)
            .map((c) => c.payload)
        )
        const renames = named
          .map((d) => ({ uuid: d.uuid, name: fresh[d.uuid], observed: d.observed }))
          .filter((r): r is { uuid: string; name: string; observed: string } => !!r.name && r.name !== r.observed)
          .filter((r) => !busy.has(r.uuid))
          .map((r) => ({ kind: 'rename' as const, payload: { uuid: r.uuid, name: r.name } }))
          .filter((c) => !failed.has(JSON.stringify(c.payload)))
        if (renames.length) yield* repo.enqueueCommands(species, renames)
      }
      // The live feed shows the last read as posted.
      yield* rememberBridge(species, state)
      // Raising pipeline: remember what this read showed, then let the running wave take a step.
      // Its failure never fails the ingest.
      yield* observeRides(state.rides)
      // Moves and bar changes the game has not confirmed yet (any age: a command stuck in the
      // queue must hold the wave rather than let it decide on what the DB only intends).
      const inFlight = open.filter((c) => c.kind === 'move' || c.kind === 'focus').length
      // The same move or bar change failing again and again (3 times in 15 min) is not re-queued
      // until those failures age out: its mount or enclos is skipped, the rest of the wave goes on.
      const recent = Date.now() - 15 * 60_000
      const failures = new Map<string, number>()
      for (const c of yield* repo.listCommands('failed'))
        if ((c.kind === 'move' || c.kind === 'focus') && c.created_at > recent && !c.last_error?.startsWith('expired'))
          failures.set(`${c.kind} ${c.payload}`, (failures.get(`${c.kind} ${c.payload}`) ?? 0) + 1)
      const stuck = [...failures].filter(([, n]) => n >= 3).map(([k]) => k)
      yield* runWave(species, { unsure: result.unmatched.length > 0, inFlight, stuck }).pipe(
        Effect.catchAllCause((cause) => Effect.logError('pipeline step failed', cause))
      )
      const wave = yield* repo.getWave(species)
      const waveRunning = !!wave && wave.phase !== 'done'
      // Breeding run: give the last children their parents, then maybe queue the next cross.
      yield* repo.linkBreedChildren(Date.now() - 24 * 3600_000)
      const breeding = yield* breedingStatus(species)
      if (breeding?.on) {
        const recentBreeds = yield* repo.breedCommandsSince(breeding.startedAt)
        yield* runBreeding(species, { open, recent: recentBreeds, waveRunning }).pipe(
          Effect.catchAllCause((cause) => Effect.logError('breeding step failed', cause))
        )
      }
      // Cloning run: the kept ride's outcome is applied at the ack (trackClones, again here in case
      // that failed), then maybe queue the next cloning.
      yield* repo.trackClones(Date.now() - 24 * 3600_000).pipe(
        Effect.catchAllCause((cause) => Effect.logError('clone tracking failed', cause))
      )
      const cloning = yield* cloningStatus(species)
      if (cloning?.on) {
        const recentClones = yield* repo.cloneCommandsSince(cloning.startedAt)
        const breedingOn = !!(yield* breedingStatus(species))?.on
        yield* runCloning(species, { open, recent: recentClones, waveRunning, breedingOn }).pipe(
          Effect.catchAllCause((cause) => Effect.logError('cloning step failed', cause))
        )
      }
      // Autopilot: start the next step when the last one is over (breeding once the wave is done
      // and its mounts are out, a new wave once no cross is left).
      const openNow = [...(yield* repo.listCommands('pending')), ...(yield* repo.listCommands('sent'))]
      yield* runCycle(species, openNow.length).pipe(
        Effect.catchAllCause((cause) => Effect.logError('cycle step failed', cause))
      )
      const pipeline =
        waveRunning ||
        !!(yield* breedingStatus(species))?.on ||
        !!(yield* cloningStatus(species))?.on ||
        !!(yield* cycleStatus(species))?.on
      yield* repo.recordLiveEvents(body.build?.slice(0, 64) ?? null, [
        {
          kind: 'bridge',
          body: JSON.stringify({
            rides: state.rides.length,
            // A whole-herd read: the evidence purgeGone counts before deleting a stale row.
            complete: readIsComplete(state),
            open: state.openPaddock?.index ?? null,
            events: events.map((e) => e.kind)
          })
        }
      ])
      // Purge, at most hourly and only after a whole-herd read: delete gone rows a confirmed cloning
      // consumed. Stale rows wait for POST /api/live/purge {stale: true}.
      if (readIsComplete(state) && Date.now() - lastPurge >= PURGE_EVERY_MS) {
        lastPurge = Date.now()
        yield* repo.purgeGone(species, { dryRun: false }).pipe(
          Effect.tap((r) =>
            r.deleted > 0
              ? Effect.logInfo(`purge: deleted ${r.purge.map((p) => `#${p.id} ${p.name ?? ''} (${p.why})`).join(', ')}`)
              : Effect.void
          ),
          Effect.catchAllCause((cause) => Effect.logError('purge failed', cause))
        )
      }
      // `pipeline`: a wave is running, so the companion surveys the closed paddocks every minute.
      return HttpServerResponse.unsafeJson({ ...result, events: events.map((e) => e.kind), pipeline })
    }).pipe(Effect.tapErrorCause((cause) => Effect.logError('bridge ingest failed', cause)))
  ),

  // The agent drains the queue here, then acks each command with the verified outcome.
  HttpRouter.post(
    '/api/live/commands/lease',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { limit?: number }
      const commands = yield* repo.leaseCommands(typeof body.limit === 'number' ? body.limit : 5)
      return HttpServerResponse.unsafeJson({ commands })
    })
  ),

  // The companion lost the game (crash, restart) or just started: whatever is still queued was
  // planned on a state it can no longer vouch for. Expire it; the wave re-plans from the next read.
  HttpRouter.post(
    '/api/live/commands/expire',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { reason?: string }
      const expired = yield* repo.expireOpenCommands(body.reason?.slice(0, 120) || 'companion lost the game')
      if (expired) yield* Effect.logInfo(`live: expired ${expired} queued command(s) — ${body.reason ?? ''}`)
      return HttpServerResponse.unsafeJson({ expired })
    })
  ),

  HttpRouter.post(
    '/api/live/commands/:id/ack',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const body = (yield* readBody) as { ok?: boolean; error?: string; result?: unknown }
      yield* repo.ackCommand(id, body.ok === false ? 'failed' : 'done', body.error, body.result)
      // A confirmed cloning: settle which row the game kept now, before the read that confirmed it
      // is reconciled (the companion acks first, then uploads that read).
      const tracked = yield* repo.trackClones(Date.now() - 60_000).pipe(
        Effect.catchAllCause((cause) => Effect.as(Effect.logError('clone tracking failed', cause), []))
      )
      for (const t of tracked) yield* Effect.logInfo(`clone #${t.id}: ${JSON.stringify(t.outcome)}`)
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),

  // Queue one game action by hand (the UI's per-mount buttons, or a test from the shell).
  HttpRouter.post(
    '/api/live/commands',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        species?: string
        kind?: string
        payload?: { uuid?: unknown; destination?: unknown }
      }
      const p = body.payload ?? {}
      if (
        body.kind !== 'move' ||
        typeof p.uuid !== 'string' ||
        typeof p.destination !== 'number' ||
        !Number.isInteger(p.destination) ||
        p.destination < 0
      ) {
        return HttpServerResponse.unsafeJson(
          { error: 'only {kind: "move", payload: {uuid, destination}} is accepted' },
          { status: 400 }
        )
      }
      const ids = yield* repo.enqueueCommands(normalizeSpecies(body.species), [
        { kind: 'move', payload: { uuid: p.uuid, destination: p.destination } }
      ])
      return HttpServerResponse.unsafeJson({ queued: ids })
    })
  ),
)

const router4 = router3.pipe(
  // Live feed: one read-only snapshot of the bridge, the engine, the queue, the herd and the logs.
  HttpRouter.get(
    '/api/live/feed',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      return HttpServerResponse.unsafeJson(yield* liveFeed(species))
    })
  ),
  // What to buy to finish the current succès step faster: the pure purchase planner over the herd
  // still in the game, planned at the autopilot's assumptions (parents level 60, no optimakina).
  HttpRouter.get(
    '/api/purchase',
    Effect.gen(function* () {
      const repo = yield* Repo
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      const herd = (yield* repo.herd).filter((m) => m.species === species)
      const plan = purchasePlan(species, {
        mounts: herd.map((m) => ({ color: m.color, sex: m.sex, status: m.status, keeper: m.keeper })),
        achievements: yield* repo.getAchievements(species),
        level: PARENT_LEVEL,
        optimakina: false
      })
      // Gen-1 captures, as the next wave sees the enclos (bound ones empty): the plan's required
      // captures, then the ones that fill the slots its raise list leaves (core nextStep).
      const wave = yield* wavePlan(species)
      const enclos = (yield* repo.all).filter((e) => Number(e.gameId) > 0)
      const raised = wave.nextStep.raise.reduce((n, r) => n + r.mountIds.length, 0)
      const fill = {
        capacity: enclos.length * 10,
        raised,
        idleSlots: wave.nextStep.idleSlots,
        required: wave.nextStep.capture,
        fill: wave.nextStep.fillCaptures,
        where: SPECIES[species].capture
      }
      return HttpServerResponse.unsafeJson({ species, level: PARENT_LEVEL, optimakina: false, ...plan, enclosFill: fill })
    })
  ),
  // Delete the "gone" rows the game has proven are no longer in it (dry run unless dryRun: false;
  // stale rows only with stale: true).
  HttpRouter.post(
    '/api/live/purge',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { species?: string; dryRun?: boolean; stale?: boolean }
      const out = yield* repo.purgeGone(normalizeSpecies(body.species), {
        dryRun: body.dryRun !== false,
        stale: body.stale === true
      })
      if (out.deleted) yield* Effect.logInfo(`purge: deleted ${out.deleted} gone row(s): ${out.purge.map((p) => `#${p.id} ${p.name} (${p.why})`).join(', ')}`)
      return HttpServerResponse.unsafeJson(out)
    })
  ),
  HttpRouter.get(
    '/api/cloning',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      return HttpServerResponse.unsafeJson({ run: yield* cloningStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/cloning',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start') return HttpServerResponse.unsafeJson({ run: yield* startCloning(species) })
      if (body.action === 'stop') {
        yield* stopCloning(species)
        return HttpServerResponse.unsafeJson({ run: yield* cloningStatus(species) })
      }
      return HttpServerResponse.unsafeJson({ error: 'action must be start or stop' }, { status: 400 })
    })
  ),
  HttpRouter.post(
    '/api/test-notify',
    Effect.gen(function* () {
      const discord = yield* Discord
      const result = yield* discord.send('🔔 Test from Dragodinde Notif — the webhook works!')
      return HttpServerResponse.unsafeJson(result)
    })
  ),

  HttpRouter.post(
    '/api/achievements',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { species?: string; colors?: unknown }
      const colors = Array.isArray(body.colors)
        ? body.colors.filter((c): c is string => typeof c === 'string')
        : []
      const saved = yield* repo.setAchievements(normalizeSpecies(body.species), colors)
      return HttpServerResponse.unsafeJson({ achievements: saved })
    })
  ),
)

export const router = router4.pipe(
  // Better Auth owns everything under /api/auth/* (sign-in, callback, sign-out, get-session).
  HttpRouter.all('/api/auth/*', betterAuthApp),
  // Who am I? 401 when no session — the frontend uses this to show the login wall.
  HttpRouter.get(
    '/api/me',
    Effect.gen(function* () {
      const user = yield* sessionUser
      // A bearer (live-agent) caller was already scoped to its user by authGate: answer for it, so a
      // local UI behind the DEV_BEARER dev proxy works without a Discord app.
      const req = yield* HttpServerRequest.HttpServerRequest
      if (Option.isNone(user) && (req.headers['authorization'] ?? '').startsWith('Bearer ')) {
        const uid = yield* requireUserId
        return HttpServerResponse.unsafeJson({ id: uid, name: 'local (token)', image: null })
      }
      return Option.match(user, {
        onNone: () => HttpServerResponse.unsafeJson({ error: 'unauthenticated' }, { status: 401 }),
        onSome: (u) =>
          HttpServerResponse.unsafeJson({ id: u.id, name: u.name, image: u.image ?? null })
      })
    })
  )
)
