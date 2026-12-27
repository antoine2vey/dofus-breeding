import type { Species } from '@dd/core'
import { desktop, isDesktop } from './desktop'
import type { AppState, LiveDetail, LiveFeed, Me } from './types'

// A 401 from any API call means the session is gone — let the app flip to the login wall.
let onUnauthorized: () => void = () => {}
export const setUnauthorizedHandler = (fn: () => void): void => {
  onUnauthorized = fn
}

/** Where the engine is, and the key to it: in the desktop app its own, else the page's server and
 *  the session cookie. */
const target: Promise<{ url: string; headers: Record<string, string> }> = isDesktop
  ? desktop.info().then((i) => ({ url: i.url, headers: { authorization: `Bearer ${i.token}` } }))
  : Promise.resolve({ url: '', headers: {} })

const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const { url, headers } = await target
  return fetch(url + path, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), ...headers }
  })
}

async function json<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    onUnauthorized()
    throw new Error('unauthenticated')
  }
  if (res.status >= 500) throw new Error(`HTTP ${res.status}`)
  return res.json() as Promise<T>
}

const post = (path: string, body: unknown): Promise<Response> =>
  request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })

export const api = {
  getState: () => request('/api/state').then((r) => json<AppState>(r)),

  /** The current user, or null when signed out (200/401 — never throws to the global handler). */
  me: (): Promise<Me | null> =>
    request('/api/me').then((r) => (r.ok ? (r.json() as Promise<Me>) : null)),
  signInDiscord: (): Promise<void> =>
    post('/api/auth/sign-in/social', { provider: 'discord', callbackURL: window.location.origin })
      .then((r) => r.json() as Promise<{ url?: string }>)
      .then((d) => {
        if (d.url) window.location.href = d.url
      }),
  signOut: (): Promise<void> =>
    request('/api/auth/sign-out', { method: 'POST' }).then(() => {
      window.location.reload()
    }),

  setAchievements: (species: Species, colors: string[]) =>
    post('/api/achievements', { species, colors }).then((r) => json<{ achievements: string[] }>(r)),
  setWebhook: (webhookUrl: string) =>
    post('/api/settings', { webhookUrl }).then((r) => json<unknown>(r)),
  testNotify: () =>
    request('/api/test-notify', { method: 'POST' }).then((r) =>
      json<{ ok: boolean; reason?: string }>(r)
    ),

  /** The autopilot. `release`: go on with the steps it was held before. */
  cycle: (species: Species, action: 'start' | 'stop' | 'release') =>
    post('/api/cycle', { species, action }).then((r) => json<{ cycle: LiveFeed['cycle'] }>(r)),
  /**
   * The live feed, pushed on every change. Connects again by itself; `onLost` on every failure.
   * Returns how to stop.
   */
  liveStream: (
    species: Species,
    onFeed: (feed: LiveFeed) => void,
    onLost: () => void
  ): (() => void) => {
    let stopped = false
    let current: AbortController | undefined
    const read = async () => {
      const ctl = new AbortController()
      current = ctl
      // The engine sends at least every 15 s: longer silence is a dead connection.
      let quiet = window.setTimeout(() => ctl.abort(), 40_000)
      try {
        const res = await request(`/api/live/stream?species=${encodeURIComponent(species)}`, {
          signal: ctl.signal
        })
        if (!res.ok || !res.body) await json(res).then(() => Promise.reject(new Error('no stream')))
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
        let buf = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) throw new Error('closed')
          clearTimeout(quiet)
          quiet = window.setTimeout(() => ctl.abort(), 40_000)
          buf += value
          for (let end = buf.indexOf('\n\n'); end >= 0; end = buf.indexOf('\n\n')) {
            const event = buf.slice(0, end)
            buf = buf.slice(end + 2)
            if (event.startsWith('data: ')) onFeed(JSON.parse(event.slice(6)) as LiveFeed)
          }
        }
      } finally {
        clearTimeout(quiet)
        ctl.abort()
      }
    }
    void (async () => {
      while (!stopped) {
        await read().catch(() => {
          if (!stopped) onLost()
        })
        await new Promise((r) => setTimeout(r, 1500))
      }
    })()
    return () => {
      stopped = true
      current?.abort()
    }
  },
  liveDetail: (species: Species) =>
    request(`/api/live/detail?species=${encodeURIComponent(species)}`).then((r) =>
      json<LiveDetail>(r)
    ),
  liveToken: () =>
    request('/api/live/token', { method: 'POST' }).then((r) => json<{ token: string }>(r)),
  liveTokenRevoke: () =>
    request('/api/live/token', { method: 'DELETE' }).then((r) => json<{ ok: boolean }>(r))
}
