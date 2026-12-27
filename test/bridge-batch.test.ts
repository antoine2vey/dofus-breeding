import { createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createBridgeClient, LAYOUT, openPaddock } from '../packages/live/src/bridge.js'

type Msg = Record<string, unknown>
let server: Server | undefined
const sockets: Socket[] = []
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy()
  server?.close()
  server = undefined
})

/** A bridge that answers line-delimited JSON the way the DLL does. */
const listen = (answer: (m: Msg) => Msg): Promise<number> =>
  new Promise((resolve) => {
    server = createServer((s) => {
      sockets.push(s)
      let buf = ''
      s.on('error', () => {})
      s.on('data', (d) => {
        buf += d
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const m = JSON.parse(buf.slice(0, i)) as Msg
          buf = buf.slice(i + 1)
          s.write(`${JSON.stringify({ id: m.id, ...answer(m) })}\n`)
        }
      })
    }).listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port))
  })
const dumped = (m: Msg) => ({ ok: true, objects: [{ $addr: m.addr }] })
const addrs = Array.from({ length: 250 }, (_, i) => `0x${i}`)

describe('dumpMany', () => {
  it('reads many objects in a few calls, in order', async () => {
    const seen: string[] = []
    const port = await listen((m) => {
      seen.push(String(m.cmd))
      return { ok: true, results: (m.cmds as Msg[]).map(dumped) }
    })
    const out = await createBridgeClient({ port }).dumpMany(addrs, 1)
    expect(out.map((o) => o.$addr)).toEqual(addrs)
    expect(seen).toEqual(['batch', 'batch', 'batch'])
  })

  it('falls back to one call each on a bridge without batch, and asks it only once', async () => {
    const seen: string[] = []
    const port = await listen((m) => {
      seen.push(String(m.cmd))
      return m.cmd === 'batch' ? { ok: false, error: 'unknown cmd batch' } : dumped(m)
    })
    const client = createBridgeClient({ port })
    expect((await client.dumpMany(addrs.slice(0, 3), 1)).map((o) => o.$addr)).toEqual(
      addrs.slice(0, 3)
    )
    await client.dumpMany(addrs.slice(0, 2), 1)
    expect(seen.filter((c) => c === 'batch')).toHaveLength(1)
    expect(seen).toHaveLength(6)
  })

  it('throws when one of the objects cannot be read', async () => {
    const port = await listen((m) => ({
      ok: true,
      results: (m.cmds as Msg[]).map((c, i) => (i === 1 ? { ok: false, error: 'gone' } : dumped(c)))
    }))
    await expect(createBridgeClient({ port }).dumpMany(addrs.slice(0, 3), 1)).rejects.toThrow(
      /0x1.*gone/
    )
  })
})

describe('openPaddock', () => {
  const fake = (openSeq: number[]) => {
    let n = 0
    return {
      liveInstance: async () => '0xui',
      dump: async ({ addr }: { addr: string }) =>
        addr === '0xui'
          ? { [LAYOUT.ui.service]: { $addr: '0xsvc' } }
          : { [LAYOUT.service.openPaddock]: openSeq[Math.min(n++, openSeq.length - 1)] },
      rpc: async () => ({ ok: true })
    } as unknown as Parameters<typeof openPaddock>[0]
  }

  it('waits for a paddock that is slow to open', async () => {
    expect((await openPaddock(fake([1, 1, 3]), 3, { settleMs: 1 })).ok).toBe(true)
  })

  it('gives up after the wait, saying which one is open', async () => {
    expect(await openPaddock(fake([1]), 3, { settleMs: 1, waitMs: 300 })).toMatchObject({
      ok: false,
      open: 1
    })
  })
})
