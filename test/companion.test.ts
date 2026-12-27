import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp, type Server } from 'node:http'
import { createServer, type Server as TcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { FAST, FakeGame } from './fake-game.js'

// The companion as the desktop app runs it (from its sources), against a bridge that answers pings
// and nothing else, and a backend that only records what it is asked.

const root = fileURLToPath(new URL('..', import.meta.url))
let child: ChildProcess | undefined
let backend: Server | undefined
let bridge: TcpServer | undefined
let game: FakeGame | undefined
afterEach(() => {
  game?.close()
  child?.kill()
  backend?.closeAllConnections()
  backend?.close()
  bridge?.close()
  child = backend = bridge = game = undefined
})

const portOf = (s: Server | TcpServer) => (s.address() as { port: number }).port
const listen = <S extends Server | TcpServer>(s: S, port = 0) =>
  new Promise<S>((r) => s.listen(port, '127.0.0.1', () => r(s)))
/** A port nobody listens on. */
const freePort = async () => {
  const s = await listen(createServer())
  const port = portOf(s)
  await new Promise((r) => s.close(r))
  return port
}
const start = (backendPort: number, bridgePort: number, more: string[] = []) => {
  let out = ''
  child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'packages/live/src/cli.ts',
      '--bridge',
      '--execute',
      '--every',
      '300',
      ...more
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        DD_LIVE_BACKEND: `http://127.0.0.1:${backendPort}`,
        DD_LIVE_TOKEN: 'x',
        DD_BRIDGE_PORT: String(bridgePort),
        DD_SUPERVISED: '1'
      }
    }
  )
  child.stdout!.on('data', (d) => (out += d))
  child.stderr!.on('data', (d) => (out += d))
  const exited = new Promise<number | null>((r) => child!.on('exit', r))
  const until = async (re: RegExp) => {
    for (let i = 0; i < 200 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 50))
    expect(out).toMatch(re)
  }
  return { exited, until }
}

it('reads nothing until the actions queued before it started are expired', async () => {
  let reads = 0
  bridge = await listen(
    createServer((s) => {
      s.on('error', () => {})
      s.on('data', (d) => {
        for (const line of d.toString().split('\n').filter(Boolean)) {
          const m = JSON.parse(line) as { id?: number; cmd: string }
          if (m.cmd !== 'ping') reads++
          s.write(`${JSON.stringify({ id: m.id, ok: m.cmd === 'ping' })}\n`)
        }
      })
    })
  )
  const port = await freePort()
  const c = start(port, portOf(bridge))
  await c.until(/backend not answering yet/)
  await new Promise((r) => setTimeout(r, 1500))
  expect(reads).toBe(0)

  const asked: string[] = []
  backend = await listen(
    createHttp((req, res) => {
      asked.push(req.url ?? '')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ expired: 2, commands: [] }))
    }),
    port
  )
  await c.until(/2 queued command\(s\) expired/)
  await c.until(/bridge tick failed/) // now it tries to read
  expect(reads).toBeGreaterThan(0)
  expect(asked[0]).toBe('/api/live/commands/expire')

  child!.stdin!.end()
  expect(await c.exited).toBe(0)
}, 30_000)

it('stops at once when asked while it waits for the game', async () => {
  const c = start(await freePort(), await freePort())
  await c.until(/waiting for an injected game/)
  const asked = Date.now()
  child!.stdin!.end()
  expect(await c.exited).toBe(0)
  expect(Date.now() - asked).toBeLessThan(2000)
}, 30_000)

it('refuses to start on a fuel step it cannot read, rather than spend at the default', async () => {
  for (const more of [
    ['--fuel-step', '5'],
    ['--fuel-step', '2,2,2'],
    ['--fuel-step'],
    ['--fuel-step=2']
  ]) {
    const c = start(1, 1, ['--refuel', ...more])
    await c.until(/--fuel-step takes 1, 2, 3 or 4/)
    expect(await c.exited).toBe(1)
  }
}, 30_000)

type Cmd = { id: number; kind: string; payload: Record<string, unknown> }
type Ack = { id: number; ok: boolean; error?: string; result?: Record<string, unknown> }
/** A backend with these jobs to lease, one after the other. */
const serve = async (jobs: Cmd[][], idle: unknown = null) => {
  const acks: Ack[] = []
  backend = await listen(
    createHttp((req, res) => {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', () => {
        const m = body ? JSON.parse(body) : {}
        res.setHeader('content-type', 'application/json')
        const id = /commands\/(\d+)\/ack/.exec(req.url ?? '')?.[1]
        if (id) acks.push({ id: Number(id), ...m })
        res.end(
          JSON.stringify(
            req.url?.endsWith('/lease')
              ? { commands: jobs.shift() ?? [] }
              : { ok: true, expired: 0, idle }
          )
        )
      })
    })
  )
  return acks
}

it('confirms each move of a group and gives each cross its own child', async () => {
  game = new FakeGame()
  const rides = game.many(12)
  const [lost] = rides.splice(0, 1)
  const asks = Array.from({ length: 3 }, () => ({
    a: game!.add({ sex: 'M' }).uuid,
    b: game!.add({ sex: 'F' }).uuid
  }))
  game.rides.delete(lost!) // sold since the backend planned
  const moved = [lost!, ...rides.slice(0, 5)]
  const acks = await serve([
    moved.map((uuid, i) => ({ id: i + 1, kind: 'move', payload: { uuid, destination: 2 } })),
    asks.map((p, i) => ({ id: i + 11, kind: 'breed', payload: { ...p, optimakina: false } }))
  ])
  const c = start(portOf(backend!), await game.listen())
  await c.until(/3 of 3 cross/)
  child!.stdin!.end()
  expect(await c.exited).toBe(0)

  expect(game.in(2).sort()).toEqual(rides.slice(0, 5).sort())
  expect(acks.filter((a) => a.id < 10 && a.ok).map((a) => a.id)).toEqual([2, 3, 4, 5, 6])
  expect(acks.find((a) => a.id === 1)).toMatchObject({ ok: false })
  const born = [...game.rides.keys()].filter((u) => u.endsWith('c111'))
  expect(acks.filter((a) => a.id > 10)).toMatchObject(
    born.map((u, i) => ({ id: i + 11, ok: true, result: { children: [u] } }))
  )
  expect(game.validated.map(({ a, b }) => ({ a, b }))).toEqual(asks)
  expect(game.idleResets).toBeGreaterThan(0)
}, 40_000)

it('sends nothing after a child of the wrong sex, and gives the later crosses back', async () => {
  game = new FakeGame()
  game.switchWorks = false
  game.makinas = [{ id: 7, qty: 5, gen: 1, sexChoice: true }]
  const asks = Array.from({ length: 3 }, () => ({
    a: game!.add({ sex: 'M' }).uuid,
    b: game!.add({ sex: 'F' }).uuid
  }))
  const acks = await serve([
    asks.map((p, i) => ({
      id: i + 1,
      kind: 'breed',
      payload: { ...p, sex: 'F', optimakina: false }
    }))
  ])
  const c = start(portOf(backend!), await game.listen())
  await c.until(/1 of 3 cross/)
  child!.stdin!.end()
  expect(await c.exited).toBe(0)
  expect(game.validated).toHaveLength(1)
  expect(acks).toMatchObject([
    { id: 1, ok: true, result: { asked: 'F', sexes: ['M'] } },
    { id: 2, ok: false, error: expect.stringMatching(/^expired: /) },
    { id: 3, ok: false, error: expect.stringMatching(/^expired: /) }
  ])
  expect(game.shown).toBe('paddock')
}, 40_000)

it('asked to stop in a session, ends the cross under way and leaves the later ones', async () => {
  game = new FakeGame(5, { ...FAST, result: 1500 })
  const asks = Array.from({ length: 3 }, () => ({
    a: game!.add({ sex: 'M' }).uuid,
    b: game!.add({ sex: 'F' }).uuid
  }))
  const acks = await serve([asks.map((p, i) => ({ id: i + 1, kind: 'breed', payload: p }))])
  const c = start(portOf(backend!), await game.listen())
  for (let i = 0; i < 400 && !game.validated.length; i++)
    await new Promise((r) => setTimeout(r, 50))
  child!.stdin!.end()
  expect(await c.exited).toBe(0)
  expect(game.validated).toHaveLength(1)
  const born = [...game.rides.keys()].filter((u) => u.endsWith('c111'))
  expect(born).toHaveLength(1)
  expect(acks).toMatchObject([
    { id: 1, ok: true, result: { children: born } },
    { id: 2, ok: false, error: expect.stringMatching(/^expired: /) },
    { id: 3, ok: false, error: expect.stringMatching(/^expired: /) }
  ])
  expect(game.shown).toBe('paddock')
}, 40_000)

it('leaves until the first enclos ends its phase, and comes back when the game does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dd-pause-'))
  const file = join(dir, 'paused-until')
  try {
    game = new FakeGame(2)
    for (const pen of [1, 2]) {
      game.many(3, { at: pen })
      for (const gauge of [3, 4]) game.bars.get(pen)!.add(gauge)
    }
    const wait = (paddock: number, points: number) => ({
      paddock,
      bars: [2, 3].map((kind) => ({ kind, points }))
    })
    await serve([], { enclos: [wait(1, 20_000), wait(2, 6000)] })
    const port = await game.listen()
    const from = Date.now()
    const c = start(portOf(backend!), port, ['--fuel-step', '1', '--pause-file', file, '--pause'])
    await c.until(/pause: leaving until/)
    // 6000 points at 20 a tick (the fake game's bars hold 100000): 50 min.
    const until = Number(readFileSync(file, 'utf8'))
    expect(until - from).toBeGreaterThanOrEqual(50 * 60_000)
    expect(until - from).toBeLessThan(51 * 60_000)

    game.close() // as the desktop app does
    await c.until(/pause: the game is closed/)
    expect(existsSync(file)).toBe(true)

    // The player comes by before the date, window closed then open, and leaves: the date stands.
    game = new FakeGame(2)
    game.many(3, { at: 1 })
    game.windowOpen = false
    await game.listen(port)
    await c.until(/bridge back/)
    await c.until(/the breeding window is closed: nothing is read/)
    game.windowOpen = true
    await c.until(/bridge back[\s\S]* rides \(/)
    expect(Number(readFileSync(file, 'utf8'))).toBe(until)
    game.close()
    await c.until(/bridge lost/)

    writeFileSync(file, String(Date.now() - 1000)) // the date passes
    game = new FakeGame(2)
    game.many(3, { at: 1 })
    await game.listen(port)
    await c.until(/bridge back[\s\S]*bridge back/)
    for (let i = 0; i < 100 && existsSync(file); i++) await new Promise((r) => setTimeout(r, 50))
    expect(existsSync(file)).toBe(false)
    child!.stdin!.end()
    expect(await c.exited).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 40_000)
