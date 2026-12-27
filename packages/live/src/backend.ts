// Backend client. Every call is token-scoped; nothing here knows about the game protocol.

import type { BridgeState, Idle, TripPreview } from '@dd/core'
import type { Notices } from './notice.js'

export interface Backend {
  lease(limit: number): Promise<LeasedCommand[]>
  /** `result`: what the game gave back (a breeding's children), stored with the command. */
  ack(id: number, ok: boolean, error?: string, result?: unknown): Promise<void>
  /** Expire every command not yet confirmed (the game was lost or the companion restarted). */
  expire(reason: string): Promise<number>
  status(): Promise<unknown>
  /** Tell the player about a problem only the companion sees; null: it is over. */
  notice: Notices
  /** Average prices of the fuels and their ingredients, and what a trip would do, when `bridge` asked. */
  prices(prices: Prices): Promise<void>
  /** `pipeline`: something is running, survey more often. `soon`: it waits on the next read.
   *  `prices`: it wants the average prices. `restock`: the player asked for a supply trip now.
   *  `idle`: nothing to do in the game but wait for this. */
  bridge(
    species: string,
    state: BridgeState
  ): Promise<
    IngestResult & {
      events?: string[]
      pipeline?: boolean
      soon?: boolean
      prices?: boolean
      restock?: boolean
      idle?: Idle | null
    }
  >
}

export interface Prices {
  readonly averages: ReadonlyArray<readonly [itemId: number, price: number]>
  readonly jobLevel: number | null
  readonly preview: TripPreview | null
}

export interface IngestResult {
  applied?: { patches: number; created: number; sterilised: number }
  unmatched?: unknown[]
  deviations?: unknown[]
  unmapped?: unknown[]
}

export interface LeasedCommand {
  id: number
  species: string
  kind: string
  payload: Record<string, unknown>
}

export const createBackend = (base: string, token: string): Backend => {
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(init.headers ?? {})
      }
    })
    if (!res.ok)
      throw Object.assign(new Error(`${path} → ${res.status} ${await res.text()}`), {
        status: res.status
      })
    return res
  }
  // Acks the backend did not get (down, restarting) wait here and go first on the next call:
  // a lost ack left its command "sent" for good, and the backend plans nothing while a command is
  // in flight. 2026-12-21: a backend restart swallowed the ack of an observed move and held the
  // wave until it was set done by hand. A 4xx (unknown or expired command) is dropped, not retried.
  type Ack = { id: number; body: string }
  const outbox: Ack[] = []
  const send = (a: Ack) => call(`/api/live/commands/${a.id}/ack`, { method: 'POST', body: a.body })
  const flush = async () => {
    while (outbox.length) {
      try {
        await send(outbox[0]!)
      } catch (e) {
        const status = (e as { status?: number }).status
        if (status === undefined || status >= 500) throw e
      }
      outbox.shift()
    }
  }
  return {
    async lease(limit) {
      await flush()
      const res = await call('/api/live/commands/lease', {
        method: 'POST',
        body: JSON.stringify({ limit })
      })
      return ((await res.json()) as { commands: LeasedCommand[] }).commands
    },
    async ack(id, ok, error, result) {
      outbox.push({
        id,
        body: JSON.stringify({
          ok,
          ...(error ? { error } : {}),
          ...(result !== undefined ? { result } : {})
        })
      })
      await flush()
    },
    async expire(reason) {
      const res = await call('/api/live/commands/expire', {
        method: 'POST',
        body: JSON.stringify({ reason })
      })
      return ((await res.json()) as { expired: number }).expired
    },
    async status() {
      return (await call('/api/live/status')).json()
    },
    async notice(key, text, level, about) {
      await call('/api/live/notice', {
        method: 'POST',
        body: JSON.stringify({ key, text, level, about })
      })
    },
    async prices(prices) {
      await call('/api/live/prices', { method: 'POST', body: JSON.stringify(prices) })
    },
    async bridge(species, state) {
      const res = await call('/api/live/bridge', {
        method: 'POST',
        body: JSON.stringify({ species, state })
      })
      return (await res.json()) as IngestResult & { events?: string[] }
    }
  }
}
