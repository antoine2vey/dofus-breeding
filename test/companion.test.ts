import { type ChildProcess, spawn } from 'node:child_process'
import { createServer as createHttp, type Server } from 'node:http'
import { createServer, type Server as TcpServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

// The companion as the desktop app runs it (from its sources), against a bridge that answers pings
// and nothing else, and a backend that only records what it is asked.

const root = fileURLToPath(new URL('..', import.meta.url))
let child: ChildProcess | undefined
let backend: Server | undefined
let bridge: TcpServer | undefined
afterEach(() => {
  child?.kill()
  backend?.closeAllConnections()
  backend?.close()
  bridge?.close()
  child = backend = bridge = undefined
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
const start = (backendPort: number, bridgePort: number) => {
  let out = ''
  child = spawn(
    process.execPath,
    ['--import', 'tsx', 'packages/live/src/cli.ts', '--bridge', '--execute', '--every', '300'],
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
