import type { Forecast, Species, SpeciesConfig, TripPreview } from '@dd/core'
import { desktop, isDesktop } from './desktop'
import type { AppState, Dragodinde, DragoPatch } from './types'

export interface SettingsResult {
  webhookConfigured: boolean
  speciesConfig?: SpeciesConfig
}

export interface LiveStatus {
  linked: boolean
  lastSeenAt: number | null
  lastEventAt: number | null
  unmatched: number
  pendingCommands: number
}

/** One read-only snapshot of bridge, engine, queue and herd, pushed by /api/live/stream. */
export interface FeedCommand {
  id: number
  kind: string
  state: 'pending' | 'sent' | 'done' | 'failed'
  attempts: number
  error: string | null
  createdAt: number
  leasedAt: number | null
  ackedAt: number | null
  payload: Record<string, unknown> | null
  result: Record<string, unknown> | null
}
export interface FeedBars {
  index: number
  bars: { kind: number; value: number }[]
  checked: number[]
}
export interface FeedRide {
  uuid: string
  name: string
  family: string
  sex: string
  level: number
  xp: number
  serenity: number
  gauges: { kind: number; value: number }[]
  fertile: boolean
  location: { kind: 'stable' } | { kind: 'paddock'; index?: number }
}
export interface FeedMount {
  id: number
  name: string
  color: string
  sex: 'M' | 'F'
  status: string
  keeper: boolean
  enclosId: number | null
  stats: { endurance: number; maturite: number; amour: number; serenity: number }
  level: number | null
  xp: number | null
  gameUuid: string | null
}
/** GET /api/purchase — what to buy to finish the current succès step (core purchasePlan). */
export interface PurchaseCount {
  color: string
  gen: number
  qty: number
  male: number
  female: number
  either: number
}
export interface PurchaseOption {
  depth: number | null
  buys: PurchaseCount[]
  captures: PurchaseCount[]
  crosses: {
    color: string
    gen: number
    parents: [string, string]
    chance: number
    expected: number
  }[]
  bought: number
  expectedCrosses: number
  fromStock: Record<string, number>
}
export interface PurchasePlan {
  species: Species
  level: number
  optimakina: boolean
  gen: number | null
  done: number
  total: number
  missing: string[]
  options: PurchaseOption[]
  /** Gen-1 captures to fill the enclos for the next wave (core assistantPlan nextStep). */
  enclosFill: {
    capacity: number
    raised: number
    idleSlots: number
    required: { color: string; count: number; sex?: 'M' | 'F' }[]
    fill: { color: string; count: number }[]
    where: { label: string; location: string; item: string }
  }
}

export type CycleStep = 'breed' | 'clone' | 'raise'

/** Time left in the phase, and until the mounts are féconde. `measured`: from the pace of this phase;
 *  else how long it usually takes. */
export interface WaveEta {
  phaseMs: number
  waveMs: number
  measured: boolean
}

export interface LiveFeed {
  now: number
  species: string
  live: LiveStatus
  bridge: {
    at: number
    rides: number
    /** The read saw the whole herd. */
    whole: boolean
    openPaddock: FeedBars | null
    surveyed: FeedBars[]
  } | null
  /** The character is out of the game until then (Unix ms). */
  pausedUntil: number | null
  problems: { key: string; level: 'problem' | 'info'; text: string }[]
  /** Copies of the database; null where they are not made. */
  backup: { last: number | null; count: number } | null
  cycle: {
    on: boolean
    startedAt: number
    message: string
    rounds: number
    last?: { step: string; at: number; productive?: boolean }
    /** Steps the autopilot does not start until released. */
    holdSteps?: CycleStep[]
    /** Older form of holdSteps: breeding and cloning. */
    hold?: boolean
  } | null
  /** What the herd as it stands will give, and when: the engine's last games; null before the
   *  first ones. */
  forecast: Forecast | null
  /** New games under way: how many are over. */
  playing: { done: number; of: number } | null
  /** The naming convention: whether the loop renames mounts, and each base colour's letter. */
  naming?: { rename: boolean; letters: Record<string, string> }
  wave: {
    wave: {
      phase: string
      mountIds: number[]
      startedAt: number
      phaseAt: number
    } | null
    label: string | null
    /** Of the last enclos of the wave. */
    eta: WaveEta | null
    /** Each enclos goes through the phases by itself. */
    enclos: {
      enclosId: number
      phase: string
      label: string
      phaseAt: number
      mounts: number
      eta: WaveEta | null
      waiting: string | null
    }[]
    progress: { id: number; needs: boolean; fresh: boolean }[]
    waiting: string | null
    lastMoves: unknown[]
    lastFocus: unknown[]
  }
  breeding: {
    on: boolean
    startedAt: number
    bred: number
    message: string
    halted?: string
  } | null
  cloning: { on: boolean; startedAt: number; cloned: number; message: string } | null
  commands: FeedCommand[]
  enclos: {
    id: number
    name: string
    gameId: string | null
    fuel: Record<string, number>
    focus: string[]
    mountIds: number[]
  }[]
  mounts: FeedMount[]
  gone: number
}

/** GET /api/live/prices: the game's averages for the fuels and their ingredients. */
export interface LivePrices {
  at: number
  averages: [itemId: number, price: number][]
  jobLevel: number | null
  /** What a supply trip would do now, from these averages. */
  preview: TripPreview | null
}

/** GET /api/live/detail: the long parts, for the Diagnostic tab. */
export interface LiveDetail {
  bridge: {
    at: number
    state: {
      rides: FeedRide[]
      paddockCounts?: { index: number; count: number }[]
      readAt: number
    }
  } | null
  reads: {
    at: number
    rides?: number
    complete?: boolean
    open?: number | null
    events?: string[]
  }[]
  logs: { companion: string[]; errors: string[]; backend: string[] } | null
}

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

export interface Me {
  id: string
  name?: string
  image?: string | null
}

export const api = {
  getState: () => request('/api/state').then((r) => json<AppState>(r)),

  // ── auth (Better Auth) ──────────────────────────────────────────────
  /** The current user, or null when signed out (200/401 — never throws to the global handler). */
  me: (): Promise<Me | null> =>
    request('/api/me').then((r) => (r.ok ? (r.json() as Promise<Me>) : null)),
  signInDiscord: (): Promise<void> =>
    request('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'discord', callbackURL: window.location.origin })
    })
      .then((r) => r.json() as Promise<{ url?: string }>)
      .then((d) => {
        if (d.url) window.location.href = d.url
      }),
  signOut: (): Promise<void> =>
    request('/api/auth/sign-out', { method: 'POST' }).then(() => {
      window.location.reload()
    }),

  patchDragodinde: (id: number, body: DragoPatch) =>
    request(`/api/dragodinde/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<Dragodinde | { error: string }>(r)),

  setAchievements: (species: Species, colors: string[]) =>
    request('/api/achievements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, colors })
    }).then((r) => json<{ achievements: string[] }>(r)),
  setSpeciesConfig: (speciesConfig: SpeciesConfig) =>
    request('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speciesConfig })
    }).then((r) => json<SettingsResult>(r)),
  setWebhook: (webhookUrl: string) =>
    request('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookUrl })
    }).then((r) => json<SettingsResult>(r)),
  testNotify: () =>
    request('/api/test-notify', { method: 'POST' }).then((r) =>
      json<{ ok: boolean; reason?: string }>(r)
    ),

  // ── live agent (read-only until the write path lands) ────────────────────
  purchase: (species: Species) =>
    request(`/api/purchase?species=${encodeURIComponent(species)}`).then((r) =>
      json<PurchasePlan>(r)
    ),
  /** Autopilot: start / stop it, or hold it before the given steps (none: release). */
  cycle: (species: Species, action: 'start' | 'stop' | 'hold' | 'release', steps?: CycleStep[]) =>
    request('/api/cycle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, action, ...(steps ? { steps } : {}) })
    }).then((r) => json<{ cycle: LiveFeed['cycle'] }>(r)),
  /** Turn renaming to the naming convention on or off for a species. */
  setRename: (species: Species, rename: boolean) =>
    request('/api/naming', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, rename })
    }).then((r) => json<{ rename: boolean }>(r)),
  /**
   * The live feed, pushed on every change. Connects again by itself; `onLost` says why while it
   * cannot. Returns how to stop.
   */
  liveStream: (
    species: Species,
    onFeed: (feed: LiveFeed) => void,
    onLost: (why: string) => void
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
        if (!res.ok || !res.body) await json(res).then(() => Promise.reject(new Error('flux')))
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
        let buf = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) throw new Error('connexion fermée')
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
        await read().catch((e: Error) => {
          if (!stopped) onLost(e.name === 'AbortError' ? 'pas de réponse' : e.message)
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
  /** `watch`: kept fresh by the companion while they are on screen. */
  livePrices: (watch: boolean) =>
    request(`/api/live/prices${watch ? '?watch=1' : ''}`).then((r) => json<LivePrices | null>(r)),
  /** A supply trip now, as when a refuel runs short. */
  restockNow: () =>
    request('/api/live/restock', { method: 'POST' }).then((r) => json<{ ok: boolean }>(r)),
  liveToken: () =>
    request('/api/live/token', { method: 'POST' }).then((r) => json<{ token: string }>(r)),
  liveTokenRevoke: () =>
    request('/api/live/token', { method: 'DELETE' }).then((r) => json<{ ok: boolean }>(r))
}
