import { fileURLToPath } from 'node:url'
import {
  type BridgeState,
  normalizeSpecies,
  parseNoticeAbout,
  purchasePlan,
  SPECIES,
  SPECIES_LIST,
  type SpeciesConfig
} from '@dd/core'
import {
  FileSystem,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse
} from '@effect/platform'
import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest'
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node'
import { Config, Duration, Effect, Option, Schedule, Stream } from 'effect'
import { setNotice } from './Alerts.js'
import { breedingStatus, startBreeding, stopBreeding } from './Breeding.js'
import { publish, subscribe } from './Bus.js'
import { cloningStatus, startCloning, stopCloning } from './Cloning.js'
import { cycleStatus, holdCycle, startCycle, stopCycle } from './Cycle.js'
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
import { ingest } from './Engine.js'
import { liveDetail, liveFeed } from './LiveFeed.js'
import { wavePlan } from './Pipeline.js'
import { parsePrices, pricesNow, pricesWanted, rememberPrices, watchPrices } from './Prices.js'
import { type DragoPatch, Repo } from './Repo.js'
import { askRestock, takeRestock } from './Restock.js'
import { requireUserId, withUser } from './tenant.js'

/** Started by the desktop app: one user, known by the app's key; no sign-in, no Better Auth. */
export const DESKTOP = process.env.DD_DESKTOP === '1'
const auth = DESKTOP ? null : (await import('./auth.js')).auth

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
  '.webp': 'image/webp',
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

/** One file of a folder, by its plain name. */
const serveFrom = (dir: string) =>
  Effect.gen(function* () {
    const { name = '' } = yield* HttpRouter.params
    if (!/^[\w-][\w.-]*$/.test(name)) return HttpServerResponse.text('Not found', { status: 404 })
    return yield* serveStatic(`${dir}/${name}`)
  })

const readBody = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((req) => req.json),
  Effect.catchAll(() => Effect.succeed<unknown>({}))
)

const idParam = HttpRouter.params.pipe(Effect.map((p) => Number(p.id)))

// ── Better Auth (Discord OAuth + sessions) ───────────────────────────────────
const baNodeHandler = auth && toNodeHandler(auth)

/** Bridge Better Auth's Node handler into the Effect router by handing it the raw Node req/res.
 *  Better Auth writes + ends the response itself (incl. its Set-Cookies); Effect's server detects
 *  the already-ended socket (writableEnded) and won't double-write, so the returned value is moot. */
const betterAuthApp = Effect.gen(function* () {
  if (!baNodeHandler)
    return HttpServerResponse.unsafeJson({ error: 'no sign-in here' }, { status: 404 })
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
  if (!auth) return Option.none()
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
      const header = req.headers.authorization ?? ''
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

/** Tell the page once a request that changed something is done. */
const publishAfter = <E, R>(self: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.tap(self, () => Effect.map(requireUserId, publish))

/** The window's own origin, the only page besides ours that may call the engine. */
export const desktopCors = HttpMiddleware.cors({
  allowedOrigins: ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'],
  allowedMethods: ['GET', 'POST', 'PATCH', 'DELETE'],
  allowedHeaders: ['authorization', 'content-type'],
  maxAge: 600
})

const speciesParam = Effect.map(HttpServerRequest.HttpServerRequest, (req) =>
  normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
)

// Split across two pipes: HttpRouter.pipe is typed for at most 20 combinators.
const router1 = HttpRouter.empty.pipe(
  HttpRouter.get('/', serveStatic('index.html')),
  HttpRouter.get('/assets/:name', serveFrom('assets')),
  HttpRouter.get('/rewards/:name', serveFrom('rewards')),
  HttpRouter.get('/mounts/:name', serveFrom('mounts')),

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
  )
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
    }).pipe(publishAfter)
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
      const species = yield* speciesParam
      return HttpServerResponse.unsafeJson({ cycle: yield* cycleStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/cycle',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string; steps?: unknown }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start')
        return HttpServerResponse.unsafeJson({ cycle: yield* startCycle(species) })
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
      return HttpServerResponse.unsafeJson(
        { error: 'action must be start, stop, hold or release' },
        { status: 400 }
      )
    }).pipe(publishAfter)
  ),
  // Renaming to the naming convention: on or off for a species.
  HttpRouter.post(
    '/api/naming',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { species?: string; rename?: unknown }
      const species = normalizeSpecies(body.species)
      if (typeof body.rename !== 'boolean')
        return HttpServerResponse.unsafeJson(
          { error: 'rename must be true or false' },
          { status: 400 }
        )
      const cfg = yield* repo.getSpeciesConfig
      yield* repo.setSpeciesConfig({ ...cfg, [species]: { ...cfg[species], rename: body.rename } })
      return HttpServerResponse.unsafeJson({
        rename: (yield* repo.getSpeciesConfig)[species].rename
      })
    }).pipe(publishAfter)
  ),
  HttpRouter.get(
    '/api/breeding',
    Effect.gen(function* () {
      const species = yield* speciesParam
      return HttpServerResponse.unsafeJson({ run: yield* breedingStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/breeding',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start')
        return HttpServerResponse.unsafeJson({ run: yield* startBreeding(species) })
      if (body.action === 'stop') {
        yield* stopBreeding(species)
        return HttpServerResponse.unsafeJson({ run: yield* breedingStatus(species) })
      }
      return HttpServerResponse.unsafeJson(
        { error: 'action must be start or stop' },
        { status: 400 }
      )
    }).pipe(publishAfter)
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
      const body = (yield* readBody) as { build?: string; species?: string; state?: BridgeState }
      const species = normalizeSpecies(body.species)
      const state = body.state
      if (!state || !Array.isArray(state.rides) || !Array.isArray(state.paddocks)) {
        return HttpServerResponse.unsafeJson({ error: 'state required' }, { status: 400 })
      }
      const out = yield* ingest(species, state, body.build?.slice(0, 64) ?? null)
      return HttpServerResponse.unsafeJson({
        ...out,
        prices: yield* pricesWanted,
        restock: yield* takeRestock(Date.now())
      })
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
    }).pipe(publishAfter)
  ),

  // The companion lost the game (crash, restart) or just started: whatever is still queued was
  // planned on a state it can no longer vouch for. Expire it; the wave re-plans from the next read.
  HttpRouter.post(
    '/api/live/commands/expire',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { reason?: string }
      const expired = yield* repo.expireOpenCommands(
        body.reason?.slice(0, 120) || 'companion lost the game'
      )
      if (expired)
        yield* Effect.logInfo(`live: expired ${expired} queued command(s) — ${body.reason ?? ''}`)
      return HttpServerResponse.unsafeJson({ expired })
    }).pipe(publishAfter)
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
      const tracked = yield* repo
        .trackClones(Date.now() - 60_000)
        .pipe(
          Effect.catchAllCause((cause) =>
            Effect.as(Effect.logError('clone tracking failed', cause), [])
          )
        )
      for (const t of tracked) yield* Effect.logInfo(`clone #${t.id}: ${JSON.stringify(t.outcome)}`)
      return HttpServerResponse.unsafeJson({ ok: true })
    }).pipe(publishAfter)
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
  )
)

const router4 = router3.pipe(
  // Live feed: one read-only snapshot of the engine, the queue, the enclos and the herd.
  HttpRouter.get(
    '/api/live/feed',
    Effect.gen(function* () {
      return HttpServerResponse.unsafeJson(yield* liveFeed(yield* speciesParam))
    })
  ),
  HttpRouter.get(
    '/api/live/detail',
    Effect.gen(function* () {
      return HttpServerResponse.unsafeJson(yield* liveDetail(yield* speciesParam))
    })
  ),
  // The same feed as server-sent events: now, on every change, and every 15 s so a dead connection
  // shows. Changes that come together make one event.
  HttpRouter.get(
    '/api/live/stream',
    Effect.gen(function* () {
      const uid = yield* requireUserId
      const species = yield* speciesParam
      const context = yield* Effect.context<Repo>()
      const changes = Stream.async<void>(
        (emit) => {
          void emit.single()
          const stop = subscribe(uid, () => void emit.single())
          return Effect.sync(stop)
        },
        { bufferSize: 1, strategy: 'sliding' }
      )
      const events = changes.pipe(
        Stream.merge(Stream.fromSchedule(Schedule.spaced(Duration.seconds(15)))),
        Stream.buffer({ capacity: 1, strategy: 'sliding' }),
        Stream.mapEffect(() =>
          withUser(uid, liveFeed(species)).pipe(
            Effect.map((feed) => `data: ${JSON.stringify(feed)}\n\n`),
            // The sleep comes after: what changes meanwhile goes out together, next.
            Effect.zipLeft(Effect.sleep(Duration.millis(300))),
            Effect.catchAllCause((cause) =>
              Effect.as(Effect.logError('live stream failed', cause), ': error\n\n')
            )
          )
        ),
        Stream.encodeText,
        Stream.provideContext(context)
      )
      return HttpServerResponse.stream(events, {
        contentType: 'text/event-stream',
        headers: { 'cache-control': 'no-cache' }
      })
    })
  ),
  // Average prices of the fuels and their ingredients, for the cost of the fuel shown in the app.
  // `watch`: the page showing them is open, keep them fresh.
  HttpRouter.get(
    '/api/live/prices',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      if (new URL(req.url, 'http://x').searchParams.has('watch')) yield* watchPrices
      return HttpServerResponse.unsafeJson(yield* pricesNow)
    })
  ),
  HttpRouter.post(
    '/api/live/prices',
    Effect.gen(function* () {
      const prices = parsePrices(yield* readBody, Date.now())
      if (!prices)
        return HttpServerResponse.unsafeJson({ error: 'averages required' }, { status: 400 })
      yield* rememberPrices(prices)
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),
  // The player wants a supply trip now: the companion hears it with its next read.
  HttpRouter.post(
    '/api/live/restock',
    Effect.as(
      Effect.suspend(() => askRestock(Date.now())),
      HttpServerResponse.unsafeJson({ ok: true })
    )
  ),
  // The companion reports a problem only it can see (extracts missing…), or, with no text, its end.
  HttpRouter.post(
    '/api/live/notice',
    Effect.gen(function* () {
      const body = (yield* readBody) as {
        key?: unknown
        text?: unknown
        level?: unknown
        about?: unknown
      }
      if (typeof body.key !== 'string' || !/^[a-z-]{1,40}$/.test(body.key))
        return HttpServerResponse.unsafeJson({ error: 'key required' }, { status: 400 })
      yield* setNotice(
        body.key,
        typeof body.text === 'string' ? body.text.slice(0, 400) : null,
        body.level === 'info' ? 'info' : 'problem',
        parseNoticeAbout(body.about)
      )
      return HttpServerResponse.unsafeJson({ ok: true })
    }).pipe(publishAfter)
  ),
  // What to buy to finish the current succès step faster: the pure purchase planner over the herd
  // still in the game, planned at the autopilot's assumptions (parents level 60, no optimakina).
  HttpRouter.get(
    '/api/purchase',
    Effect.gen(function* () {
      const repo = yield* Repo
      const species = yield* speciesParam
      const herd = (yield* repo.herd).filter((m) => m.species === species)
      const plan = purchasePlan(species, {
        mounts: herd.map((m) => ({
          color: m.color,
          sex: m.sex,
          status: m.status,
          keeper: m.keeper,
          ...(m.received ? { received: true } : {})
        })),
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
      return HttpServerResponse.unsafeJson({
        species,
        level: PARENT_LEVEL,
        optimakina: false,
        ...plan,
        enclosFill: fill
      })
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
      if (out.deleted)
        yield* Effect.logInfo(
          `purge: deleted ${out.deleted} gone row(s): ${out.purge.map((p) => `#${p.id} ${p.name} (${p.why})`).join(', ')}`
        )
      return HttpServerResponse.unsafeJson(out)
    })
  ),
  HttpRouter.get(
    '/api/cloning',
    Effect.gen(function* () {
      const species = yield* speciesParam
      return HttpServerResponse.unsafeJson({ run: yield* cloningStatus(species) })
    })
  ),
  HttpRouter.post(
    '/api/cloning',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start')
        return HttpServerResponse.unsafeJson({ run: yield* startCloning(species) })
      if (body.action === 'stop') {
        yield* stopCloning(species)
        return HttpServerResponse.unsafeJson({ run: yield* cloningStatus(species) })
      }
      return HttpServerResponse.unsafeJson(
        { error: 'action must be start or stop' },
        { status: 400 }
      )
    }).pipe(publishAfter)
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
    }).pipe(publishAfter)
  )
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
      if (Option.isNone(user) && (req.headers.authorization ?? '').startsWith('Bearer ')) {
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
