import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBackend } from '../packages/live/src/backend.js'

// 2026-12-21: a backend restart swallowed the ack of an observed move; the command stayed "sent"
// and the backend planned nothing until it was set done by hand.
describe('companion backend client — acks survive a backend outage', () => {
  afterEach(() => vi.unstubAllGlobals())

  const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 })

  it('keeps an undelivered ack and sends it before the next lease', async () => {
    const calls: string[] = []
    let down = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (down) throw new TypeError('fetch failed')
        calls.push(new URL(url).pathname)
        return ok(url.endsWith('/lease') ? { commands: [] } : {})
      })
    )
    const b = createBackend('http://x', 't')
    await expect(b.ack(7, true)).rejects.toThrow('fetch failed')
    down = false
    await b.lease(5)
    expect(calls).toEqual(['/api/live/commands/7/ack', '/api/live/commands/lease'])
    await b.lease(5) // delivered once only
    expect(calls.filter((c) => c.endsWith('/ack'))).toHaveLength(1)
  })

  it('drops an ack the backend refuses (4xx) instead of retrying it forever', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(new URL(url).pathname)
        if (url.endsWith('/ack')) return new Response('gone', { status: 404 })
        return ok({ commands: [] })
      })
    )
    const b = createBackend('http://x', 't')
    await b.ack(9, false, 'x')
    await b.lease(5)
    expect(calls).toEqual(['/api/live/commands/9/ack', '/api/live/commands/lease'])
  })
})
