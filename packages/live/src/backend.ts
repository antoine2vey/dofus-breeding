// Backend client. Every call is token-scoped; nothing here knows about the game protocol.

import type { BridgeState } from '@dd/core'

export interface Backend {
  upload(frames: ReadonlyArray<{ frame: string; enclosIndex?: number }>): Promise<IngestResult>
  lease(limit: number): Promise<LeasedCommand[]>
  /** `result`: what the game gave back (a breeding's children), stored with the command. */
  ack(id: number, ok: boolean, error?: string, result?: unknown): Promise<void>
  /** Expire every command not yet confirmed (the game was lost or the companion restarted). */
  expire(reason: string): Promise<number>
  status(): Promise<unknown>
  bridge(species: string, state: BridgeState): Promise<IngestResult & { events?: string[]; pipeline?: boolean }>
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
    if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text()}`)
    return res
  }
  return {
    async upload(frames) {
      const res = await call('/api/live/events', { method: 'POST', body: JSON.stringify({ frames }) })
      return (await res.json()) as IngestResult
    },
    async lease(limit) {
      const res = await call('/api/live/commands/lease', {
        method: 'POST',
        body: JSON.stringify({ limit })
      })
      return ((await res.json()) as { commands: LeasedCommand[] }).commands
    },
    async ack(id, ok, error, result) {
      await call(`/api/live/commands/${id}/ack`, {
        method: 'POST',
        body: JSON.stringify({ ok, ...(error ? { error } : {}), ...(result !== undefined ? { result } : {}) })
      })
    },
    async expire(reason) {
      const res = await call('/api/live/commands/expire', { method: 'POST', body: JSON.stringify({ reason }) })
      return ((await res.json()) as { expired: number }).expired
    },
    async status() {
      return (await call('/api/live/status')).json()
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
