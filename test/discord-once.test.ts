import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeRide, BridgeState, Species } from '@dd/core'
import { HttpClient, HttpClientResponse } from '@effect/platform'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { SqliteClient } from '@effect/sql-sqlite-node'
import Database from 'better-sqlite3'
import { Effect, Layer, ManagedRuntime, TestClock, TestContext } from 'effect'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nameToColourId } from '../packages/protocol/src/colors.js'

// The engine on a database file, stopped and started again on that same file with its modules loaded
// anew, so nothing survives in memory. The webhook records every body it is sent.

const UID = 'u-once'
const URL_ = 'http://127.0.0.1:9/hook'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MORNING = new Date(2026, 11, 23, 7, 0).getTime()

const shown: string[] = []
afterAll(() => {
  if (process.env.SHOW_MESSAGES) console.log([...new Set(shown)].join('\n\n'))
})

/** What Discord got, and how it answers: a status, or nothing at all. */
class Webhook {
  bodies: string[] = []
  answer: number | 'never' = 204
  readonly layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((req) =>
      Effect.suspend(() => {
        const body = (req.body as unknown as { body: Uint8Array }).body
        const text = (JSON.parse(new TextDecoder().decode(body)) as { content: string }).content
        this.bodies.push(text)
        shown.push(text)
        return this.answer === 'never'
          ? Effect.never
          : Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response(null, { status: this.answer }))
            )
      })
    )
  )
}

/** `alone`: AlertsLive is started by the test, with what it does first. */
const boot = async (file: string, http: Layer.Layer<HttpClient.HttpClient>, alone = false) => {
  vi.resetModules()
  // One after the other: loaded together, modules that import each other wait for each other.
  const alerts = await import('../src/Alerts.js')
  const cycle = await import('../src/Cycle.js')
  const discord = await import('../src/Discord.js')
  const engine = await import('../src/Engine.js')
  const outbox = await import('../src/Outbox.js')
  const repo = await import('../src/Repo.js')
  const tenant = await import('../src/tenant.js')
  const services = discord.Discord.Default.pipe(
    Layer.provideMerge(repo.Repo.Default),
    Layer.provideMerge(SqliteClient.layer({ filename: file })),
    Layer.provide(http)
  )
  const runtime = ManagedRuntime.make(services)
  type R = ManagedRuntime.ManagedRuntime.Context<typeof runtime>
  const run = <A, E>(self: Effect.Effect<A, E, R>) => runtime.runPromise(tenant.withUser(UID, self))
  const store = await run(repo.Repo)
  if (!alone) await run(outbox.loseUnsettled)
  return {
    ...alerts,
    ...cycle,
    services,
    store,
    run,
    pass: () => run(alerts.alertsPass(Date.now())),
    read: (rides: BridgeRide[], species: Species = 'muldo') =>
      run(engine.ingest(species, herdOf(rides), null)),
    stop: () => runtime.dispose()
  }
}
type App = Awaited<ReturnType<typeof boot>>

const ride = (uuid: string, color: string, sex: 'M' | 'F', over: Partial<BridgeRide> = {}) =>
  ({
    uuid,
    name: uuid,
    family: `Muldo ${color}`,
    sex,
    level: 1,
    xp: 0,
    serenity: 0,
    colourId: nameToColourId('muldo', color)!,
    parentColourIds: [],
    gauges: [0, 1, 2].map((kind) => ({ kind, value: 0 })),
    fertile: true,
    location: { kind: 'stable' },
    ...over
  }) as BridgeRide
const herdOf = (rides: BridgeRide[]) =>
  ({
    rides,
    openPaddock: { index: 1, bars: [], checked: [] },
    surveyed: [],
    paddocks: [{ index: 1, enabled: true }],
    paddockCounts: [{ index: 1, count: 0 }],
    readAt: Date.now()
  }) as unknown as BridgeState

let dir = ''
let file = ''
let hook: Webhook
let app: App
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
/** The app closed, then opened again on the same database. */
const restart = async (http = hook.layer, alone = false) => {
  await app.stop()
  later(1000)
  app = await boot(file, http, alone)
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: MORNING })
  dir = mkdtempSync(join(tmpdir(), 'dd-once-'))
  file = join(dir, 'live.db')
  hook = new Webhook()
  app = await boot(file, hook.layer)
  await app.run(app.store.setWebhook(URL_))
  for (const species of ['muldo', 'dragodinde', 'volkorne'] as const) {
    await app.run(app.startCycle(species))
    await app.run(app.stopCycle(species))
  }
})
afterEach(async () => {
  await app.stop()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

const owned = [ride('old-1', 'Doré', 'F'), ride('old-2', 'Indigo', 'M')]
describe('what the companion says', () => {
  const TRIP = 'Ravitaillement en carburant en cours'

  it('tells an event once, not once per species, though it is over before the next pass', async () => {
    await app.run(app.setNotice('supply-trip', TRIP, 'info'))
    await app.run(app.setNotice('supply-trip', TRIP, 'info'))
    await app.run(app.setNotice('supply-trip', null))
    await app.pass()
    expect(hook.bodies).toEqual([`ℹ️ ${TRIP}`])
    await restart()
    await app.pass()
    expect(hook.bodies).toEqual([`ℹ️ ${TRIP}`])
  })

  it('tells the same event again when it happens again within 6 h', async () => {
    for (let i = 0; i < 2; i++) {
      await app.run(app.setNotice('supply-done', 'Ravitaillement : acheté 3 × X.', 'info'))
      await app.pass()
      later(HOUR / 2)
      await app.run(app.setNotice('supply-done', null))
      await app.pass()
    }
    expect(hook.bodies).toEqual(Array(2).fill('ℹ️ Ravitaillement : acheté 3 × X.'))
  })

  it('tells a problem that lasts once for all species, and not again after a restart', async () => {
    const text = 'Extraits manquants, jauges ralenties : maturité −3'
    await app.run(app.setNotice('extracts', text))
    await app.pass()
    await app.pass()
    expect(hook.bodies).toEqual([`⚠️ ${text}`])
    // The companion starts by clearing what was said, then finds the problem again.
    await restart()
    await app.pass()
    await app.run(app.setNotice('extracts', null))
    later(2 * MINUTE)
    await app.pass()
    await app.run(app.setNotice('extracts', text))
    later(HOUR)
    await app.pass()
    expect(hook.bodies).toEqual([`⚠️ ${text}`])
    expect(await app.run(app.problemsOf('volkorne'))).toEqual([
      { key: 'extracts', level: 'problem', text }
    ])
  })
})

it('a game lost before a restart is neither said to answer again, nor lost twice', async () => {
  await app.run(app.startCycle('muldo'))
  later(4 * MINUTE)
  await app.pass()
  const lost =
    "🐦 ⚠️ Aucune lecture du jeu depuis 4 min : le jeu est-il lancé, fenêtre d'élevage ouverte ?"
  expect(hook.bodies).toEqual([lost])
  await restart()
  for (let i = 0; i < 20; i++) {
    await app.pass()
    later(MINUTE / 2)
  }
  expect(hook.bodies).toEqual([lost])
  await app.read(owned)
  await app.pass()
  await app.pass()
  expect(hook.bodies).toEqual([lost, '🐦 ✅ Le jeu répond de nouveau'])
})

describe('the sender', () => {
  const say = (text: string) => app.run(app.setNotice('test', text, 'info'))
  const stateOf = () => {
    const db = new Database(file, { readonly: true })
    const rows = db.prepare('SELECT state FROM discord_outbox ORDER BY rowid').pluck().all()
    db.close()
    return rows
  }

  it('sends after a restart what was queued before it', async () => {
    await say('un')
    await restart()
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ un'])
  })

  it('never sends again a message the app was cut in the middle of', async () => {
    await say('un')
    await say('deux')
    hook.answer = 'never'
    void app.pass().catch(() => {})
    await vi.waitFor(() => expect(hook.bodies).toEqual(['ℹ️ un']))
    hook.answer = 204
    await restart()
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ un', 'ℹ️ deux'])
    expect(stateOf()).toEqual(['lost', 'sent'])
  })

  it('tries again after a 500, in order, until it goes through once', async () => {
    await say('un')
    await say('deux')
    hook.answer = 500
    await app.pass()
    await restart()
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ un', 'ℹ️ un'])
    hook.answer = 204
    await app.pass()
    await app.pass()
    expect(hook.bodies.slice(2)).toEqual(['ℹ️ un', 'ℹ️ deux'])
  })

  it('does not hold the others behind a message Discord refuses', async () => {
    await say('un')
    await say('deux')
    hook.answer = 400
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ un', 'ℹ️ deux'])
  })

  it('keeps messages until there is a webhook, 24 h at most', async () => {
    await app.run(app.store.setWebhook(''))
    vi.setSystemTime(new Date(2026, 11, 23, 9, 0))
    await say('vieux')
    later(23 * HOUR)
    await say('récent')
    later(HOUR + 1)
    await app.run(app.store.setWebhook(URL_))
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ récent'])
  })

  describe('over a real connection', () => {
    let server: Server | undefined
    const real = NodeHttpClient.layer
    /** Answers with this status, or cuts the connection once it has the message. */
    const listen = async (port: number, answer: number | 'cut') => {
      server = createServer((req, res) => {
        let body = ''
        req.on('data', (d) => {
          body += d
        })
        req.on('end', () => {
          hook.bodies.push((JSON.parse(body) as { content: string }).content)
          if (answer === 'cut') req.socket.destroy()
          else res.writeHead(answer).end()
        })
      })
      await new Promise<void>((ok) => server!.listen(port, '127.0.0.1', ok))
      return (server.address() as AddressInfo).port
    }
    const hangUp = async () => {
      const s = server
      server = undefined
      s?.closeAllConnections()
      if (s) await new Promise((ok) => s.close(ok))
    }
    afterEach(hangUp)

    it('waits while there is no connection, then arrives once', async () => {
      const port = await listen(0, 204)
      await hangUp()
      await restart(real)
      await say('un')
      await app.run(app.store.setWebhook('http://nowhere.invalid/hook'))
      await app.pass()
      for (const host of ['127.0.0.1', 'localhost']) {
        await app.run(app.store.setWebhook(`http://${host}:${port}/hook`))
        await app.pass()
      }
      await app.run(app.store.setWebhook('not a url'))
      await app.pass()
      expect(stateOf()).toEqual(['queued'])
      await listen(port, 204)
      await app.run(app.store.setWebhook(`http://127.0.0.1:${port}/hook`))
      await app.pass()
      await app.pass()
      expect(hook.bodies).toEqual(['ℹ️ un'])
    })

    it('does not send again when the connection is cut after the message left', async () => {
      const port = await listen(0, 'cut')
      await restart(real)
      await app.run(app.store.setWebhook(`http://127.0.0.1:${port}/hook`))
      await say('un')
      await app.pass()
      await app.pass()
      await restart(real)
      await app.pass()
      expect(hook.bodies).toEqual(['ℹ️ un'])
      expect(stateOf()).toEqual(['lost'])
    })
  })

  it('runs by itself: gives up a silent webhook, drops what a crash left, sends every 30 s', async () => {
    await say('coupé')
    hook.answer = 'never'
    void app.pass().catch(() => {})
    await vi.waitFor(() => expect(hook.bodies).toEqual(['ℹ️ coupé']))
    await restart(hook.layer, true)
    await say('muet')
    const live = Layer.build(app.AlertsLive.pipe(Layer.provideMerge(app.services)))
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const until = (n: number) =>
            Effect.promise(() => vi.waitFor(() => expect(hook.bodies).toHaveLength(n)))
          yield* live
          yield* until(2)
          hook.answer = 204
          yield* TestClock.adjust('30 seconds') // no answer
          yield* Effect.promise(() => vi.waitFor(() => expect(stateOf()).toEqual(['lost', 'lost'])))
          yield* Effect.promise(() => say('suivant'))
          yield* TestClock.adjust('30 seconds')
          yield* until(3)
        })
      ).pipe(Effect.provide(TestContext.TestContext))
    )
    expect(hook.bodies).toEqual(['ℹ️ coupé', 'ℹ️ muet', 'ℹ️ suivant'])
  })
})
