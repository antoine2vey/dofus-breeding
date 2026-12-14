// Local proxy transport. The proxy owns the game socket; the agent only talks to its control port:
// it taps both directions and writes injected requests. Nothing here knows about WinDivert.

export interface TapEntry {
  seq: number
  t: number
  type: string
  /** body only (the envelope is rebuilt on injection) */
  hex: string
}

const call = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) }
  })
  if (!res.ok) throw new Error(`${path} → ${res.status}`)
  return res.json() as Promise<unknown>
}

let BASE = 'http://127.0.0.1:5599'

export const setProxy = (url: string): void => {
  BASE = url.replace(/\/$/, '')
}

export interface Tap {
  log: TapEntry[]
  next: number
}

export const tapS2c = (after: number): Promise<Tap> => call(`/s2c?after=${after}`) as Promise<Tap>
export const tapC2s = (after: number): Promise<Tap> => call(`/c2s?after=${after}`) as Promise<Tap>

export const inject = (type: string, bodyHex: string): Promise<unknown> =>
  call('/inject-body', { method: 'POST', body: JSON.stringify({ type, body_hex: bodyHex }) })

export const proxyStatus = (): Promise<{ injected: number; discovered?: string }> =>
  call('/status') as Promise<{ injected: number; discovered?: string }>
