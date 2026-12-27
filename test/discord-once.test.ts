import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
/** Local time, before the recap of the day. */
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
  const breeding = await import('../src/Breeding.js')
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
    ...breeding,
    ...cycle,
    services,
    store,
    run,
    pass: () => run(alerts.alertsPass(Date.now())),
    read: (rides: BridgeRide[], species: Species = 'muldo') =>
      run(engine.ingest(species, herdOf(rides), null)),
    /** The game did this cross: `children` as the companion reports them. */
    cross: async (result: object, species: Species = 'muldo') => {
      const payload = { a: 'x', b: 'y', aId: 901, bId: 902, intended: 'Doré et Indigo' }
      await run(store.enqueueCommands(species, [{ kind: 'breed', payload }]))
      const [cmd] = await run(store.leaseCommands(1))
      await run(store.ackCommand(cmd!.id, 'done', undefined, result))
    },
    stop: () => runtime.dispose()
  }
}
type App = Awaited<ReturnType<typeof boot>>

const full = [0, 1, 2].map((kind) => ({ kind, value: 20_000 }))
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
  // No renames in the queue beside the crosses.
  const config = await app.run(app.store.getSpeciesConfig)
  await app.run(
    app.store.setSpeciesConfig({ ...config, muldo: { ...config.muldo, rename: false } })
  )
  for (const species of ['muldo', 'dragodinde', 'volkorne'] as const) {
    await app.run(app.startCycle(species))
    await app.run(app.stopCycle(species))
  }
})
afterEach(async () => {
  await app.stop()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const owned = [ride('old-1', 'Doré', 'F'), ride('old-2', 'Indigo', 'M')]
const FIRST = '🐦 🏆 Nouvelle couleur : **Doré et Indigo** ♀ (génération 2) · 3/120'

describe('a colour born for the first time', () => {
  const child = ride('kid', 'Doré et Indigo', 'F')

  it('is told once, the child read before the cross is confirmed', async () => {
    await app.read(owned)
    await app.read([...owned, child])
    await app.pass()
    expect(hook.bodies).toEqual([])
    await app.cross({ children: ['kid'] })
    await app.read([...owned, child])
    await app.pass()
    expect(hook.bodies).toEqual([FIRST])

    await restart()
    await app.read([...owned, child])
    await app.pass()
    expect(hook.bodies).toEqual([FIRST])
  })

  it('is told once, the cross confirmed first and the app restarted in between', async () => {
    await app.read(owned)
    await app.cross({ children: ['kid'] })
    await restart()
    await app.read([...owned, child])
    await restart()
    await app.read([...owned, child])
    await app.pass()
    await app.pass()
    expect(hook.bodies).toEqual([FIRST])
  })

  it('is not told for a mount that was captured, nor for a colour already owned', async () => {
    await app.read([...owned, ride('wild', 'Pourpre', 'M')])
    await app.cross({ children: ['kid'] })
    await app.read([...owned, ride('wild', 'Pourpre', 'M'), ride('kid', 'Doré', 'F')])
    await app.pass()
    expect(hook.bodies).toEqual([])
  })

  it('counts twins of two new colours one after the other', async () => {
    await app.read(owned)
    await app.cross({ children: ['kid', 'twin'] })
    await app.read([...owned, child, ride('twin', 'Pourpre', 'M')])
    await app.pass()
    expect(hook.bodies).toEqual([
      FIRST,
      '🐦 🏆 Nouvelle couleur : **Pourpre** ♂ (génération 1) · 4/120'
    ])
  })

  it('says nothing of the colours owned before this version', async () => {
    await app.read([...owned, child])
    await app.cross({ children: ['kid'] })
    await app.read([...owned, child])
    await app.stop()
    const db = new Database(file)
    db.exec('ALTER TABLE achievement DROP COLUMN uuid; DROP TABLE discord_outbox')
    db.close()
    app = await boot(file, hook.layer)
    await app.read([...owned, child])
    await app.pass()
    expect(hook.bodies).toEqual([])
  })

  it('is still told when the succès are ticked by hand before the cross is confirmed', async () => {
    await app.read([...owned, child])
    await app.run(app.store.setAchievements('muldo', ['Doré', 'Indigo', 'Doré et Indigo']))
    await app.cross({ children: ['kid'] })
    await app.read([...owned, child])
    await app.pass()
    expect(hook.bodies).toEqual([FIRST])
  })
})

describe('a finished round of births', () => {
  const ready = (sterile: boolean) =>
    [ride('mum', 'Doré', 'F'), ride('dad', 'Indigo', 'M')].map((r) => ({
      ...r,
      level: 100,
      gauges: sterile ? r.gauges : full,
      fertile: !sterile
    }))
  /** Reads the herd until the run queues its cross, then confirms it with these children. */
  const breed = async (result: object) => {
    await app.read(ready(false))
    await app.run(app.startBreeding('muldo'))
    later(1000)
    await app.read(ready(false))
    const cmds = await app.run(app.store.leaseCommands(10))
    expect(cmds.map((c) => c.kind)).toEqual(['breed'])
    later(1000)
    await app.run(app.store.ackCommand(cmds[0]!.id, 'done', undefined, result))
    return cmds[0]!.payload
  }
  const born = [ride('kid', 'Doré et Indigo', 'F'), ride('twin', 'Doré', 'M')]
  const rounds = () => hook.bodies.filter((b) => b.includes('🍼'))
  const ROUND = [
    '🐦 🍼 Accouplements terminés : 2 naissances, 1 de la couleur visée',
    '• 1 × Doré et Indigo',
    '• 1 × Doré'
  ].join('\n')

  it('is told once, twins counted, even cut just before the run is stored as over', async () => {
    expect((await breed({ children: ['kid', 'twin'] })).intended).toBe('Doré et Indigo')
    await app.cross({ children: ['other'] }, 'volkorne') // none of this run's
    const running = (await app.run(app.breedingStatus('muldo')))!
    expect(running.total).toBe(1)
    later(1000)
    await app.read([...ready(true), ...born])
    expect(await app.run(app.breedingStatus('muldo'))).toMatchObject({ on: false, bred: 1 })
    await app.pass()
    await app.run(app.store.setRun('muldo', 'breed', running))
    await restart()
    await app.read([...ready(true), ...born])
    expect(await app.run(app.breedingStatus('muldo'))).toMatchObject({ on: false, bred: 1 })
    await app.pass()
    await restart()
    await app.read([...ready(true), ...born])
    await app.pass()
    expect(rounds()).toEqual([ROUND])
  })

  it('is told when the run halts, a child not read yet included', async () => {
    const wrong = { children: ['kid'], asked: 'M', makina: { sex: 'M' }, sexes: ['F'] }
    await breed(wrong)
    later(1000)
    await app.read(ready(true))
    expect((await app.run(app.breedingStatus('muldo')))?.halted).toMatch(/animakina/)
    await app.pass()
    expect(rounds()).toEqual([
      '🐦 🍼 Accouplements terminés : 1 naissance, aucune de la couleur visée\n• 1 × couleur pas encore lue'
    ])
  })

  it('ends the run even when its message cannot be stored', async () => {
    await breed({ children: ['kid', 'twin'] })
    const db = new Database(file)
    db.exec('DROP TABLE discord_outbox')
    db.close()
    later(1000)
    await app.read([...ready(true), ...born])
    expect(await app.run(app.breedingStatus('muldo'))).toMatchObject({ on: false, bred: 1 })
  })

  it('says nothing of a run stopped by hand, nor of one without a birth', async () => {
    await breed({ children: ['kid', 'twin'] })
    await app.run(app.stopBreeding('muldo'))
    later(1000)
    await app.read([...ready(true), ...born])
    await app.run(app.startBreeding('muldo'))
    later(1000)
    await app.read([...ready(true), ...born])
    expect((await app.run(app.breedingStatus('muldo')))?.on).toBe(false)
    await app.pass()
    expect(rounds()).toEqual([])
  })
})

describe('the daily recap', () => {
  const at = (day: number, hour: number, minute = 0) =>
    vi.setSystemTime(new Date(2026, 11, day, hour, minute))
  const NOTHING = '☀️ Récap des dernières 24 h : rien de nouveau'

  it('goes at 9:00 local, once a day, whatever restarts', async () => {
    const spending = join(dir, 'spending.json')
    const yesterday = new Date(2026, 11, 22, 9, 0).getTime()
    const spent = [
      { at: yesterday - 1, kamas: 5_000_000 },
      { at: yesterday, kamas: 1_200_000 },
      { at: MORNING, kamas: 34_567 }
    ]
    writeFileSync(spending, JSON.stringify({ ledger: { nextId: 4, spent } }))
    vi.stubEnv('SPENDING_FILE', spending)
    await app.read(owned)
    await app.cross({ children: ['kid', 'twin'] })
    await app.cross({ children: ['third'] })
    await app.run(
      app.store.enqueueCommands('volkorne', [{ kind: 'clone', payload: { a: 'c', b: 'd' } }])
    )
    const [clone] = await app.run(app.store.leaseCommands(1))
    await app.run(app.store.ackCommand(clone!.id, 'done', undefined, { listed: ['c'] }))
    await app.read([...owned, ride('kid', 'Doré et Indigo', 'F'), ride('twin', 'Pourpre', 'M')])
    const recaps = () => hook.bodies.filter((b) => b.includes('☀️'))

    at(23, 8, 59)
    await app.pass()
    expect(recaps()).toEqual([])
    at(23, 9)
    await app.pass()
    const first = [
      '☀️ Récap des dernières 24 h',
      '• 3 naissances',
      '• 1 clonage',
      '• 2 nouvelles couleurs : 🐦 Doré et Indigo, 🐦 Pourpre',
      '• 1 234 567 kamas dépensés'
    ].join('\n')
    expect(recaps()).toEqual([first])
    await app.pass()
    await restart()
    at(23, 22)
    await app.pass()
    expect(recaps()).toEqual([first])

    at(24, 8, 59)
    await app.pass()
    expect(recaps()).toEqual([first])
    at(24, 11)
    await restart()
    await app.pass()
    expect(recaps()).toEqual([first, NOTHING])
  })

  it('leaves the kamas out when the accounts cannot be read', async () => {
    await app.cross({ children: ['kid'] })
    for (const [day, text] of [
      [23, null],
      [24, 'not json'],
      [25, '{}']
    ] as const) {
      const spending = join(dir, `spending-${day}.json`)
      if (text) writeFileSync(spending, text)
      vi.stubEnv('SPENDING_FILE', spending)
      at(day, 9)
      await app.pass()
    }
    expect(hook.bodies).toEqual(['☀️ Récap des dernières 24 h\n• 1 naissance', NOTHING, NOTHING])
  })
})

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

  it('does not tell Discord of a recharge, which the page alone shows', async () => {
    const about = { kind: 'refuel', paddock: 3 } as const
    await app.run(app.setNotice('refuel', 'Recharge des jauges', 'info', about))
    await app.pass()
    expect(hook.bodies).toEqual([])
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

describe('a dry herd', () => {
  const DRY =
    "🐦 ℹ️ Plus rien à accoupler, cloner ou élever : l'élevage reprendra seul après une capture"
  const grown = (uuid: string, color: string, sex: 'M' | 'F') =>
    ride(uuid, color, sex, { gauges: full, level: 100 })
  const spent = ride('spent', 'Doré', 'F', { fertile: false })
  const cycle = () => app.run(app.cycleStatus('muldo'))

  it('is told once, and the player may close the game', async () => {
    await app.run(app.startCycle('muldo'))
    for (let i = 0; i < 3; i++) {
      await app.read([spent])
      await app.pass()
      later(MINUTE)
    }
    expect(await cycle()).toMatchObject({ on: true, dry: true })
    await restart()
    for (let i = 0; i < 5; i++) {
      later(20 * MINUTE)
      await app.pass()
    }
    expect(hook.bodies).toEqual([DRY])
    expect(await app.run(app.problemsOf('muldo'))).toHaveLength(1)
  })

  it('is told again when it runs dry after a capture', async () => {
    await app.run(app.startCycle('muldo'))
    await app.read([spent])
    await app.pass()
    later(MINUTE)
    await app.read([spent, grown('mum', 'Doré', 'F'), grown('dad', 'Indigo', 'M')])
    expect(await cycle()).toMatchObject({ on: true, last: { step: 'breed' } })
    expect((await cycle())?.dry).toBeUndefined()
    await app.pass()
    // The player gives them away.
    for (let i = 0; i < 6; i++) {
      later(MINUTE)
      await app.read([spent])
      await app.run(app.store.expireOpenCommands('the game was closed'))
      await app.pass()
    }
    expect(hook.bodies).toEqual([DRY, DRY])
  })

  it('goes on with an autopilot that stopped for want of anything to do', async () => {
    await app.stop()
    const db = new Database(file)
    const state = {
      on: false,
      startedAt: MORNING,
      message: 'terminé : plus rien à accoupler, cloner ou élever',
      rounds: 7,
      last: { step: 'breed', at: MORNING, productive: false }
    }
    db.prepare("UPDATE pipeline_cycle SET state = ? WHERE species = 'muldo'").run(
      JSON.stringify(state)
    )
    db.close()
    app = await boot(file, hook.layer)
    expect(await cycle()).toEqual({
      on: true,
      dry: true,
      startedAt: MORNING,
      message: 'plus rien à accoupler, cloner ou élever',
      rounds: 7
    })
    expect(await app.run(app.cycleStatus('volkorne'))).toMatchObject({ on: false })
    await app.read([grown('mum', 'Doré', 'F'), grown('dad', 'Indigo', 'M')])
    expect(await cycle()).toMatchObject({ on: true, last: { step: 'breed' } })
  })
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
    await app.pass() // the recap
    await say('vieux')
    later(23 * HOUR)
    await say('récent')
    later(HOUR + 1)
    await app.run(app.store.setWebhook(URL_))
    await app.pass()
    expect(hook.bodies).toEqual(['ℹ️ récent', '☀️ Récap des dernières 24 h : rien de nouveau'])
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

it('covers 9:00 to 9:00 on every day of the year, clock changes included', async () => {
  const { recapWindow } = await import('../src/News.js')
  for (let day = 1; day <= 365; day++) {
    const w = recapWindow(new Date(2026, 0, day, 9, 0).getTime())!
    const [from, to] = [new Date(w.from), new Date(w.to)]
    expect([from.getHours(), to.getHours(), to.getDate()]).toEqual([
      9,
      9,
      new Date(2026, 0, day).getDate()
    ])
    expect(new Date(2026, 0, day - 1, 9, 0).getTime()).toBe(w.from)
    expect(recapWindow(new Date(2026, 0, day, 8, 59, 59).getTime())).toBeNull()
  }
})
