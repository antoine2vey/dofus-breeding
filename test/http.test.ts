import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpServer } from '@effect/platform'
import * as NodeContext from '@effect/platform-node/NodeContext'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { liveFeed } from '../src/LiveFeed.js'

// The routes over a real socket, for one user and an empty database.

let base = ''
let stop = async () => {}
beforeAll(async () => {
  vi.stubEnv('DD_DESKTOP', '1')
  const { router } = await import('../src/Http.js')
  const { Discord } = await import('../src/Discord.js')
  const { Repo } = await import('../src/Repo.js')
  const { withUser } = await import('../src/tenant.js')
  const server = createServer()
  const runtime = ManagedRuntime.make(
    HttpServer.serve(router, (app) => withUser('u-http', app)).pipe(
      Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: '127.0.0.1' })),
      Layer.provide(Discord.Default),
      Layer.provide(Repo.Default),
      Layer.provide(SqliteClient.layer({ filename: ':memory:' })),
      Layer.provide(NodeHttpClient.layer),
      Layer.provide(NodeContext.layer)
    )
  )
  await runtime.runPromise(Effect.void)
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  stop = () => runtime.dispose()
})
afterAll(async () => {
  await stop()
  vi.unstubAllEnvs()
})

type Feed = Effect.Effect.Success<ReturnType<typeof liveFeed>>
const feed = async () => (await (await fetch(`${base}/api/live/feed?species=muldo`)).json()) as Feed

describe('a notice of the companion', () => {
  const say = (body: object) =>
    fetch(`${base}/api/live/notice`, { method: 'POST', body: JSON.stringify(body) })
  const problems = async () => (await feed()).problems

  it('reaches the page with what it is about, until it is over', async () => {
    const about = { kind: 'budget', short: 500, retryAt: 1_800_000_000_000 }
    await say({ key: 'supply', text: 'Limite atteinte', about })
    expect(await problems()).toEqual([
      { key: 'supply', level: 'problem', text: 'Limite atteinte', about }
    ])
    await say({ key: 'supply', text: null })
    expect(await problems()).toEqual([])
  })

  it('keeps its text when what it is about makes no sense', async () => {
    await say({ key: 'supply', text: 'Limite atteinte', about: { kind: 'budget', short: '5' } })
    expect(await problems()).toEqual([{ key: 'supply', level: 'problem', text: 'Limite atteinte' }])
    await say({ key: 'supply', text: null })
  })
})

describe('the kamas spent yesterday', () => {
  it('are those of the calendar day before, up to midnight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dd-http-'))
    const file = join(dir, 'spending.json')
    const at = (day: number, hour: number, minute = 0) =>
      new Date(2026, 11, day, hour, minute).getTime()
    const spent = [
      { at: at(22, 23, 59), kamas: 1 },
      { at: at(23, 0), kamas: 20 },
      { at: at(23, 23, 59), kamas: 300 },
      { at: at(24, 0), kamas: 4000 }
    ]
    vi.useFakeTimers({ toFake: ['Date'], now: at(24, 0) })
    try {
      vi.stubEnv('SPENDING_FILE', file)
      expect((await feed()).spentYesterday).toBeNull()
      writeFileSync(file, JSON.stringify({ ledger: { nextId: 5, spent } }))
      expect((await feed()).spentYesterday).toBe(320)
      vi.setSystemTime(at(24, 23, 59))
      expect((await feed()).spentYesterday).toBe(320)
      vi.setSystemTime(at(25, 0))
      expect((await feed()).spentYesterday).toBe(4000)
      vi.setSystemTime(at(26, 0))
      expect((await feed()).spentYesterday).toBe(0)
    } finally {
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
