import { fileURLToPath } from 'node:url'
import {
  type AssistEnclos,
  type AssistMount,
  arbitrate,
  assistantPlan,
  BRIDGE_CALIBRATION,
  type BridgeState,
  type Deviation,
  bridgeEvents,
  holdIntents,
  readIsComplete,
  buildName,
  cheptelAccounting,
  expectationsFor,
  extractionCandidates,
  type LiveCalibration,
  type LiveEvent,
  normalizeSpecies,
  recommend,
  reconcile,
  resolveColor,
  SPECIES,
  SPECIES_LIST,
  type Species,
  type SpeciesConfig
} from '@dd/core'
import {
  classify,
  colourIdToName,
  decode,
  type GameEvent,
  type ObservedMount,
  unwrap
} from '@dd/protocol'
import {
  FileSystem,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse
} from '@effect/platform'
import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest'
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node'
import { Config, Effect, Option, Stream } from 'effect'
import { Ai, type AiActions, type ChatMessage } from './Ai.js'
import { auth } from './auth.js'
import { Discord } from './Discord.js'
import {
  BARS,
  FOCUSABLE,
  MAX_DRAGODINDES,
  MAX_ENCLOS,
  MAX_FOCUS,
  MAX_STABLE,
  type Mount,
  SERENITY_GOAL,
  SERENITY_MAX,
  SERENITY_MIN,
  STAT_MAX
} from './domain.js'
import {
  type CloneInput,
  type CrossInput,
  type DragoPatch,
  type EnclosPatch,
  type ImportRow,
  Repo,
  type SeedInput
} from './Repo.js'
import { breedingStatus, runBreeding, startBreeding, stopBreeding } from './Breeding.js'
import { cloningStatus, runCloning, startCloning, stopCloning } from './Cloning.js'
import { cycleStatus, runCycle, startCycle, stopCycle } from './Cycle.js'
import { observeRides, runWave, startWave, stopWave, waveStatus } from './Pipeline.js'
import { liveFeed, rememberBridge } from './LiveFeed.js'
import { requireUserId, withUser } from './tenant.js'

// Last automatic purge (in-memory: a restart purges again at the next whole-herd read).
const PURGE_EVERY_MS = 3600_000
let lastPurge = 0

/** The one projection from a stored Dragodinde to the planner's AssistMount. AssistMount is a
 *  superset of the recommender's InvMount, so this single adapter feeds /api/recommend,
 *  /api/assistant/plan, and the AI getState alike. */
const toAssistMount = (d: Mount): AssistMount => ({
  id: d.id,
  name: d.name,
  color: d.color,
  sex: d.sex,
  status: d.status,
  keeper: d.keeper,
  enclosId: d.enclosId,
  grandparents: [...d.grandparents]
})

/** Protocol event → reconciliation event. Only facts the game actually stated are carried over. */
const toLiveEvent = (e: GameEvent, enclosIndex?: number): LiveEvent | null => {
  const mount = (m: ObservedMount) => ({
    uuid: m.uuid,
    name: m.name,
    sex: m.sex,
    ...(m.colourId !== undefined ? { colourId: m.colourId } : {}),
    ...(m.parentColourIds !== undefined ? { parentColourIds: m.parentColourIds } : {}),
    ...(m.level !== undefined ? { level: m.level } : {}),
    ...(m.xp !== undefined ? { xp: m.xp } : {}),
    ...(m.serenity !== undefined ? { serenity: m.serenity } : {}),
    gauges: m.gauges,
    statusFlag: m.statusFlag
  })
  switch (e.kind) {
    case 'herd-snapshot':
      return { kind: 'snapshot', mounts: e.mounts.map(mount), enclos: e.enclos }
    case 'mount-tick':
      return {
        kind: 'tick',
        mount: mount(e.mount),
        bars: e.bars,
        checked: e.checked,
        ...(enclosIndex !== undefined ? { enclosIndex } : {})
      }
    case 'enclos-fuel':
      return {
        kind: 'fuel',
        bars: e.bars,
        checked: e.checked,
        ...(enclosIndex !== undefined ? { enclosIndex } : {})
      }
    case 'mount-moved':
      return { kind: 'moved', uuid: e.uuid, destination: e.destination }
    case 'enclos-set':
      return { kind: 'enclos-set', enclos: e.enclos }
    case 'mount-record':
      return null
  }
}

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
      const aiConfigured = yield* repo.hasAiKey
      const webhookUrl = yield* repo.getWebhook // owner's own webhook, for their settings input
      const live = yield* repo.liveStatus()
      const tickMs = yield* Config.integer('TICK_MS').pipe(Config.withDefault(10000))
      return HttpServerResponse.unsafeJson({
        enclos,
        stable,
        achievements,
        settings: {
          webhookConfigured,
          aiConfigured,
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

  HttpRouter.post(
    '/api/enclos',
    Effect.gen(function* () {
      const repo = yield* Repo
      const created = yield* repo.createEnclos
      return Option.match(created, {
        onNone: () =>
          HttpServerResponse.unsafeJson({ error: `Max ${MAX_ENCLOS} enclos` }, { status: 400 }),
        onSome: (e) => HttpServerResponse.unsafeJson(e)
      })
    })
  ),

  HttpRouter.del(
    '/api/enclos/:id',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const ok = yield* repo.removeEnclos(id)
      return ok
        ? HttpServerResponse.unsafeJson({ ok: true })
        : HttpServerResponse.unsafeJson({ error: 'Need at least 1 enclos' }, { status: 400 })
    })
  ),

  HttpRouter.patch(
    '/api/enclos/:id',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const body = (yield* readBody) as EnclosPatch
      const ok = yield* repo.patchEnclos(id, body)
      return ok
        ? HttpServerResponse.unsafeJson({ ok: true })
        : HttpServerResponse.unsafeJson({ error: 'Not found' }, { status: 404 })
    })
  ),

  HttpRouter.post(
    '/api/dragodinde',
    Effect.gen(function* () {
      const repo = yield* Repo
      const seed = (yield* readBody) as SeedInput
      const created = yield* repo.addDrago(seed)
      return Option.match(created, {
        onNone: () =>
          HttpServerResponse.unsafeJson(
            { error: `Stable pleine (max ${MAX_STABLE})` },
            { status: 400 }
          ),
        onSome: (d) => HttpServerResponse.unsafeJson(d)
      })
    })
  ),

  HttpRouter.post(
    '/api/dragodinde/:id/move',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const body = (yield* readBody) as { enclosId?: number | null }
      const enclosId = typeof body.enclosId === 'number' ? body.enclosId : null
      const moved = yield* repo.moveDrago(id, enclosId)
      return Option.match(moved, {
        onNone: () =>
          HttpServerResponse.unsafeJson(
            { error: `Introuvable ou enclos plein (max ${MAX_DRAGODINDES})` },
            { status: 400 }
          ),
        onSome: (d) => HttpServerResponse.unsafeJson(d)
      })
    })
  ),

  HttpRouter.post(
    '/api/recommend',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        species?: string
        targetGen?: number
        level?: number
        optimakina?: boolean
        freeSlots?: number
      }
      const species = normalizeSpecies(body.species)
      const enclos = yield* repo.all
      const all = yield* repo.herd // stable + enclos — the whole collection
      const emptySlots = enclos.reduce(
        (s, e) => s + Math.max(0, MAX_DRAGODINDES - e.mounts.length),
        0
      )
      const mounts = all.filter((m) => m.species === species).map(toAssistMount)
      const result = recommend(species, {
        mounts,
        targetGen: typeof body.targetGen === 'number' ? body.targetGen : 10,
        freeSlots: typeof body.freeSlots === 'number' ? body.freeSlots : Math.max(1, emptySlots),
        level: typeof body.level === 'number' ? body.level : 60,
        optimakina: body.optimakina === true,
        achievements: yield* repo.getAchievements(species)
      })
      return HttpServerResponse.unsafeJson(result)
    })
  ),

  HttpRouter.post(
    '/api/assistant/plan',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        species?: string
        targetGen?: number
        level?: number
        optimakina?: boolean
      }
      const species = normalizeSpecies(body.species)
      const enclos = yield* repo.all
      const all = yield* repo.herd
      const mounts = all.filter((m) => m.species === species).map(toAssistMount)
      // enclos count is the TOTAL (mixed-species) occupancy so free capacity is correct.
      const assistEnclos: AssistEnclos[] = enclos.map((e) => ({
        id: e.id,
        name: e.name,
        focus: [...e.focus],
        count: e.mounts.length
      }))
      const result = assistantPlan(species, {
        mounts,
        enclos: assistEnclos,
        targetGen: typeof body.targetGen === 'number' ? body.targetGen : 10,
        level: typeof body.level === 'number' ? body.level : 60,
        optimakina: body.optimakina === true,
        achievements: yield* repo.getAchievements(species)
      })
      // Live expectations: what to do in game, and what proves each step done. Empty when nothing is
      // linked yet — the UI then only shows the classic manual actions.
      const liveState = yield* repo.liveStateFor(species)
      const { expectations, unlinkable } = expectationsFor(result.nextStep, liveState, species, {
        now: Date.now(),
        stableDestination: 0,
        gameIdOf: (enclosId) => liveState.enclos.find((e) => e.id === enclosId)?.gameId ?? undefined
      })
      return HttpServerResponse.unsafeJson({ ...result, expectations, unlinkable })
    })
  ),

  // Extraction — sacrifice surplus "done" mounts for the species' reward item. The client sends
  // colour+count (per the per-colour stepper) plus the same plan params it computed the list with;
  // the SERVER rebuilds the cheptel, REVALIDATES surplus, resolves which mounts to delete
  // (steriles first so the plan's best breeders are kept), deletes them, and returns the reward.
  HttpRouter.post(
    '/api/extract',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        species?: string
        targetGen?: number
        level?: number
        optimakina?: boolean
        items?: { color?: string; count?: number }[]
      }
      const species = normalizeSpecies(body.species)
      const items = Array.isArray(body.items) ? body.items : []
      const all = yield* repo.herd
      const mounts = all.filter((m) => m.species === species).map(toAssistMount)
      const acc = cheptelAccounting(species, {
        mounts,
        achievements: yield* repo.getAchievements(species),
        targetGen: typeof body.targetGen === 'number' ? body.targetGen : 10,
        level: typeof body.level === 'number' ? body.level : 60,
        optima: body.optimakina === true
      })
      const byColor = new Map(extractionCandidates(species, mounts, acc).map((c) => [c.color, c]))

      // Resolve mounts to delete: steriles first, then fertile, then féconde — so the reserved best
      // breeders are the ones we keep. Revalidate every requested count against the live surplus.
      const STATUS_ORDER: Record<string, number> = { sterile: 0, fertile: 1, feconde: 2 }
      const ids: number[] = []
      let total = 0
      for (const it of items) {
        const color = resolveColor(species, it.color ?? '') ?? it.color ?? ''
        const cand = byColor.get(color)
        const count = Math.max(0, Math.floor(it.count ?? 0))
        if (!cand || count === 0) continue
        if (count > cand.surplus) {
          return HttpServerResponse.unsafeJson(
            { error: `Surplus insuffisant pour ${color} (${cand.surplus} disponible(s)).` },
            { status: 409 }
          )
        }
        const pool = mounts
          .filter((m) => m.color === color && !m.keeper)
          .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
          .slice(0, count)
        for (const m of pool) ids.push(m.id)
        total += count * cand.gen
      }
      if (ids.length === 0) {
        return HttpServerResponse.unsafeJson({ error: 'Rien à extraire.' }, { status: 400 })
      }
      const removed = yield* repo.removeMany(ids)
      return HttpServerResponse.unsafeJson({
        deletedCount: removed,
        deletedIds: ids,
        reward: { item: SPECIES[species].reward.item, total }
      })
    })
  ),

  HttpRouter.post(
    '/api/ai/chat',
    Effect.gen(function* () {
      const ai = yield* Ai
      const repo = yield* Repo
      const apiKey = yield* repo.getAiKey // BYOK — the current user's own OpenAI key
      if (!apiKey) {
        return HttpServerResponse.unsafeJson(
          { error: "Ajoute ta clé OpenAI dans les réglages (⚙︎) pour activer l'assistant IA." },
          { status: 400 }
        )
      }
      const body = (yield* readBody) as {
        messages?: ChatMessage[]
        species?: string
        targetGen?: number
        level?: number
        optimakina?: boolean
      }
      const species = normalizeSpecies(body.species)
      // Bridge the AI's plain-async tools to the (Effect) repo. The tools run on detached fibers
      // (Effect.runPromise) that don't inherit this request's user scope, so each re-pins the
      // current user via withUser — otherwise the Repo's requireUserId would die.
      const uid = yield* requireUserId
      const runScoped = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
        Effect.runPromise(withUser(uid, eff))
      const actions: AiActions = {
        getState: async () => {
          const enclos = await runScoped(repo.all)
          const all = await runScoped(repo.herd)
          return {
            mounts: all.map((m) => ({ ...toAssistMount(m), species: m.species })),
            enclos: enclos.map((e) => ({
              id: e.id,
              name: e.name,
              focus: [...e.focus],
              count: e.mounts.length
            }))
          }
        },
        moveMounts: async (mids, enclosId) => {
          const r = await runScoped(repo.moveMany(mids, enclosId))
          return { moved: r.movedIds.length, skipped: r.skipped }
        },
        setStatus: async (mids, st) => ({
          updated: await runScoped(repo.patchMany(mids, { status: st }))
        }),
        setKeeper: async (mids, keeper) => ({
          updated: await runScoped(repo.patchMany(mids, { keeper }))
        }),
        recordCross: async (p) =>
          Option.match(await runScoped(repo.recordCross(p)), {
            onNone: () => ({ ok: false, error: 'parents introuvables ou étable pleine' }),
            onSome: (d) => ({ ok: true, babyId: d.id })
          }),
        recordClone: async (p) =>
          Option.match(await runScoped(repo.recordClone(p)), {
            onNone: () => ({
              ok: false,
              error: 'clonage impossible (deux stériles de même génération requis)'
            }),
            onSome: (d) => ({ ok: true, cloneId: d.id })
          }),
        addMounts: async (p) => {
          // Normalise the colour to its canonical name for the active species and name each mount by
          // the in-game convention (e.g. "a-f"), not the raw colour string.
          const color = resolveColor(species, p.color) ?? p.color
          const name = buildName(species, { color, sex: p.sex, keeper: false })
          const rows = Array.from({ length: p.count }, () => ({
            name,
            color,
            sex: p.sex,
            status: p.status
          }))
          const r = await runScoped(repo.importMounts(rows, null, species))
          return { created: r.created.length }
        },
        addEnclos: async () =>
          Option.match(await runScoped(repo.createEnclos), {
            onNone: () => ({ ok: false }),
            onSome: (e) => ({ ok: true, id: e.id })
          }),
        removeEnclos: async (id) => ({ ok: await runScoped(repo.removeEnclos(id)) }),
        deleteMounts: async (mids) => ({ removed: await runScoped(repo.removeMany(mids)) })
      }
      const it = ai.reply(
        body.messages ?? [],
        {
          species,
          targetGen: typeof body.targetGen === 'number' ? body.targetGen : 10,
          level: typeof body.level === 'number' ? body.level : 60,
          optimakina: body.optimakina === true,
          achievements: yield* repo.getAchievements(species)
        },
        actions,
        apiKey
      )
      const enc = new TextEncoder()
      const sse = Stream.fromAsyncIterable(it, (e) => new Error(String(e))).pipe(
        Stream.map((t) => enc.encode(`data: ${JSON.stringify({ text: t })}\n\n`)),
        Stream.catchAll((e) =>
          Stream.succeed(enc.encode(`data: ${JSON.stringify({ error: String(e) })}\n\n`))
        ),
        Stream.concat(Stream.succeed(enc.encode('data: [DONE]\n\n')))
      )
      return HttpServerResponse.stream(sse, { contentType: 'text/event-stream' })
    })
  )
)

const router2 = router1.pipe(
  HttpRouter.post(
    '/api/breed',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as Partial<CrossInput>
      if (
        typeof body.parentAId !== 'number' ||
        typeof body.parentBId !== 'number' ||
        typeof body.color !== 'string' ||
        (body.sex !== 'M' && body.sex !== 'F')
      ) {
        return HttpServerResponse.unsafeJson(
          { error: 'breed requires parentAId, parentBId, color, sex' },
          { status: 400 }
        )
      }
      const baby = yield* repo.recordCross(body as CrossInput)
      return Option.match(baby, {
        onNone: () =>
          HttpServerResponse.unsafeJson(
            { error: 'Parents introuvables ou stable pleine' },
            { status: 400 }
          ),
        onSome: (d) => HttpServerResponse.unsafeJson(d)
      })
    })
  ),

  HttpRouter.post(
    '/api/dragodinde/bulk-move',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { ids?: unknown; enclosId?: number | null }
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((x): x is number => typeof x === 'number')
        : []
      const enclosId = typeof body.enclosId === 'number' ? body.enclosId : null
      const { movedIds, skipped } = yield* repo.moveMany(ids, enclosId)
      return HttpServerResponse.unsafeJson({ moved: movedIds.length, movedIds, skipped })
    })
  ),

  HttpRouter.post(
    '/api/dragodinde/bulk-patch',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { ids?: unknown; patch?: DragoPatch }
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((x): x is number => typeof x === 'number')
        : []
      const src = body.patch ?? {}
      const patch: DragoPatch = {
        ...(src.status === 'sterile' || src.status === 'fertile' || src.status === 'feconde'
          ? { status: src.status }
          : {}),
        ...(typeof src.keeper === 'boolean' ? { keeper: src.keeper } : {})
      }
      const patched = yield* repo.patchMany(ids, patch)
      return HttpServerResponse.unsafeJson({ patched })
    })
  ),

  HttpRouter.post(
    '/api/dragodinde/bulk-delete',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { ids?: unknown }
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((x): x is number => typeof x === 'number')
        : []
      const removed = yield* repo.removeMany(ids)
      return HttpServerResponse.unsafeJson({ removed })
    })
  ),

  HttpRouter.post(
    '/api/import',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        mounts?: ImportRow[]
        enclosId?: number | null
        species?: string
      }
      if (!Array.isArray(body.mounts)) {
        return HttpServerResponse.unsafeJson({ error: 'import requires mounts[]' }, { status: 400 })
      }
      const valid = body.mounts.filter(
        (m): m is ImportRow =>
          !!m && typeof m.color === 'string' && (m.sex === 'M' || m.sex === 'F')
      )
      const enclosId = typeof body.enclosId === 'number' ? body.enclosId : null
      const { created, skipped, toEnclos } = yield* repo.importMounts(
        valid,
        enclosId,
        normalizeSpecies(body.species)
      )
      return HttpServerResponse.unsafeJson({
        created: created.length,
        skipped,
        toEnclos,
        mounts: created
      })
    })
  ),

  HttpRouter.post(
    '/api/clone',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as Partial<CloneInput>
      if (typeof body.survivorId !== 'number' || typeof body.consumedId !== 'number') {
        return HttpServerResponse.unsafeJson(
          { error: 'clone requires survivorId, consumedId' },
          { status: 400 }
        )
      }
      const clone = yield* repo.recordClone(body as CloneInput)
      return Option.match(clone, {
        onNone: () =>
          HttpServerResponse.unsafeJson(
            { error: 'Need two distinct steriles of the same generation' },
            { status: 400 }
          ),
        onSome: (d) => HttpServerResponse.unsafeJson(d)
      })
    })
  ),

  HttpRouter.del(
    '/api/dragodinde/:id',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const ok = yield* repo.removeDrago(id)
      return ok
        ? HttpServerResponse.unsafeJson({ ok: true })
        : HttpServerResponse.unsafeJson({ error: 'Not found' }, { status: 404 })
    })
  ),

  HttpRouter.patch(
    '/api/dragodinde/:id',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const body = (yield* readBody) as DragoPatch
      const updated = yield* repo.patchDrago(id, body)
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
        aiKey?: unknown
        speciesConfig?: unknown
      }
      if (typeof body.webhookUrl === 'string') yield* repo.setWebhook(body.webhookUrl.trim())
      if (typeof body.aiKey === 'string') yield* repo.setAiKey(body.aiKey) // "" clears it
      if (body.speciesConfig && typeof body.speciesConfig === 'object')
        yield* repo.setSpeciesConfig(body.speciesConfig as SpeciesConfig)
      const webhookConfigured = yield* discord.isConfigured
      const aiConfigured = yield* repo.hasAiKey
      const speciesConfig = yield* repo.getSpeciesConfig
      return HttpServerResponse.unsafeJson({ webhookConfigured, aiConfigured, speciesConfig })
    })
  )
)

/** Fold reconcile events into the store one at a time, refreshing the live state after every
 *  event that changed something (later events must see rows earlier ones created). Shared by the
 *  packet ingest and the bridge ingest so there is exactly one reconcile path. */
const reconcileEvents = (
  species: Species,
  events: ReadonlyArray<LiveEvent>,
  calibration?: LiveCalibration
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
      const res = reconcile(state, species, event, Date.now(), (id) => colourIdToName(species, id))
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

  // Raising pipeline: the running wave and its last step; start (planner's picks) or stop it.
  HttpRouter.get(
    '/api/pipeline',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest
      const species = normalizeSpecies(new URL(req.url, 'http://x').searchParams.get('species') ?? undefined)
      return HttpServerResponse.unsafeJson(yield* waveStatus(species))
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
      const body = (yield* readBody) as { species?: string; action?: string }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start') return HttpServerResponse.unsafeJson({ cycle: yield* startCycle(species) })
      if (body.action === 'stop') {
        yield* stopCycle(species)
        return HttpServerResponse.unsafeJson({ cycle: yield* cycleStatus(species) })
      }
      return HttpServerResponse.unsafeJson({ error: 'action must be start or stop' }, { status: 400 })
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
  HttpRouter.post(
    '/api/pipeline',
    Effect.gen(function* () {
      const body = (yield* readBody) as { species?: string; action?: string; targetGen?: number; level?: number }
      const species = normalizeSpecies(body.species)
      if (body.action === 'start') {
        const started = yield* startWave(species, { targetGen: body.targetGen, level: body.level })
        return HttpServerResponse.unsafeJson(started)
      }
      if (body.action === 'stop') {
        yield* stopWave(species)
        return HttpServerResponse.unsafeJson({ stopped: true })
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

  // Observation ingest. The agent posts RAW frames (base64); decoding, classification and
  // reconciliation all happen server-side so the agent stays dumb and patch-proof.
  HttpRouter.post(
    '/api/live/events',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        build?: string
        species?: string
        frames?: Array<{ frame?: string; enclosIndex?: number }>
      }
      const species = normalizeSpecies(body.species)
      const frames = Array.isArray(body.frames) ? body.frames : []
      const audit: Array<{ kind: string | null; body: string }> = []
      const events: LiveEvent[] = []
      for (const f of frames) {
        if (typeof f.frame !== 'string') continue
        const env = unwrap(Buffer.from(f.frame, 'base64'))
        if (!env) continue
        const kind = classify(env.body)
        audit.push({ kind: kind ?? env.type, body: env.body.toString('base64') })
        const event = decode(env.body)
        if (!event) continue
        const mapped = toLiveEvent(event, f.enclosIndex)
        if (mapped) events.push(mapped)
      }
      const { applied, unmatched, deviations, unmapped } = yield* reconcileEvents(species, events)
      // A name deviation is auto-corrected by queuing a rename back to the convention.
      const renames = deviations
        .filter((d) => d.field === 'name')
        .map((d) => ({ kind: 'rename' as const, payload: { uuid: d.uuid, name: d.expected } }))

      yield* repo.recordLiveEvents(body.build?.slice(0, 64) ?? null, audit)
      if (renames.length) yield* repo.enqueueCommands(species, renames)
      return HttpServerResponse.unsafeJson({ applied, unmatched, deviations, unmapped })
    }).pipe(Effect.tapErrorCause((cause) => Effect.logError('live ingest failed', cause)))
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
      const result = yield* reconcileEvents(species, events, BRIDGE_CALIBRATION)
      // A name off the convention is renamed back in the game. The expected name is rebuilt from
      // the facts just stored (the game's own colour, sex and parent colours, plus the app's
      // keeper flag), so a stale row never pushes a wrong name. One rename at a time per mount,
      // and none again for 10 minutes after one failed.
      const named = result.deviations.filter((d) => d.field === 'name')
      if (named.length) {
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
      // The same move or bar change failing again and again (3 times in 15 min) holds the wave
      // instead of re-queueing it forever; it resumes once those failures age out.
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

  // Manual identity link / unlink (unmatched panel, onboarding binding).
  HttpRouter.post(
    '/api/live/link',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { mountId?: number; uuid?: string }
      if (typeof body.mountId !== 'number' || typeof body.uuid !== 'string') {
        return HttpServerResponse.unsafeJson({ error: 'mountId + uuid required' }, { status: 400 })
      }
      yield* repo.linkMountUuid(body.mountId, body.uuid)
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),

  HttpRouter.post(
    '/api/live/unlink',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { mountId?: number }
      if (typeof body.mountId !== 'number') {
        return HttpServerResponse.unsafeJson({ error: 'mountId required' }, { status: 400 })
      }
      yield* repo.unlinkMountUuid(body.mountId)
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),

  HttpRouter.post(
    '/api/live/enclos/:id/game',
    Effect.gen(function* () {
      const repo = yield* Repo
      const id = yield* idParam
      const body = (yield* readBody) as { gameId?: string | null }
      yield* repo.setEnclosGameId(id, body.gameId ?? null)
      return HttpServerResponse.unsafeJson({ ok: true })
    })
  ),

  // Recompute the plan and queue the in-game commands it implies. Idempotent: identical pending
  // commands are not duplicated, and pending commands older than 30 min are expired first.
  HttpRouter.post(
    '/api/live/commands/sync',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as {
        species?: string
        targetGen?: number
        level?: number
        optimakina?: boolean
      }
      const species = normalizeSpecies(body.species)
      const enclos = yield* repo.all
      const all = yield* repo.herd
      const liveState = yield* repo.liveStateFor(species)
      const plan = assistantPlan(species, {
        mounts: all.filter((m) => m.species === species).map(toAssistMount),
        enclos: enclos.map((e) => ({
          id: e.id,
          name: e.name,
          focus: [...e.focus],
          count: e.mounts.length
        })),
        targetGen: typeof body.targetGen === 'number' ? body.targetGen : 10,
        level: typeof body.level === 'number' ? body.level : 60,
        optimakina: body.optimakina === true,
        achievements: yield* repo.getAchievements(species)
      })
      const { expectations, unlinkable } = expectationsFor(plan.nextStep, liveState, species, {
        now: Date.now(),
        stableDestination: 0,
        gameIdOf: (enclosId) => liveState.enclos.find((e) => e.id === enclosId)?.gameId ?? undefined
      })
      const ids = yield* repo.enqueueCommands(
        species,
        expectations.map((e) => ({ kind: e.command.kind, payload: e.command }))
      )
      return HttpServerResponse.unsafeJson({
        queued: ids.length,
        unlinkable,
        summary: plan.nextStep.summary
      })
    })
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

  HttpRouter.get(
    '/api/live/commands',
    Effect.gen(function* () {
      const repo = yield* Repo
      const p = yield* HttpRouter.params
      const state =
        (['pending', 'sent', 'done', 'failed'] as const).find((s) => s === p['state']) ?? 'pending'
      return HttpServerResponse.unsafeJson({ commands: yield* repo.listCommands(state) })
    })
  )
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

  // Cross-species next-step: run the per-species recommender, then allocate the shared enclos slot
  // pool across all enabled species into one ranked action list.
  HttpRouter.post(
    '/api/arbiter',
    Effect.gen(function* () {
      const repo = yield* Repo
      const body = (yield* readBody) as { freeSlots?: number }
      const enclos = yield* repo.all
      const all = yield* repo.herd
      const emptySlots = enclos.reduce(
        (s, e) => s + Math.max(0, MAX_DRAGODINDES - e.mounts.length),
        0
      )
      const config = yield* repo.getSpeciesConfig
      const mountsBySpecies: Partial<Record<Species, AssistMount[]>> = {}
      const achievementsBySpecies: Partial<Record<Species, ReadonlyArray<string>>> = {}
      for (const s of SPECIES_LIST) {
        if (!config[s]?.enabled) continue
        mountsBySpecies[s] = all.filter((m) => m.species === s).map(toAssistMount)
        achievementsBySpecies[s] = yield* repo.getAchievements(s)
      }
      const result = arbitrate({
        config,
        mountsBySpecies,
        achievementsBySpecies,
        freeSlots: typeof body.freeSlots === 'number' ? body.freeSlots : Math.max(1, emptySlots)
      })
      return HttpServerResponse.unsafeJson(result)
    })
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
