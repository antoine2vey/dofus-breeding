import type { Species, SpeciesConfig } from '@dd/core'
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

/** GET /api/live/feed: one read-only snapshot of bridge, engine, queue, herd and logs. */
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
  crosses: { color: string; gen: number; parents: [string, string]; chance: number; expected: number }[]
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

export interface LiveFeed {
  now: number
  species: string
  live: LiveStatus
  bridge: {
    at: number
    state: {
      rides: FeedRide[]
      openPaddock: FeedBars | null
      paddocks: { index: number; enabled: boolean }[]
      paddockCounts?: { index: number; count: number }[]
      surveyed?: FeedBars[]
      readAt: number
    }
  } | null
  reads: { at: number; rides?: number; complete?: boolean; open?: number | null; events?: string[] }[]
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
  /** The naming convention: whether the loop renames mounts, and each base colour's letter. */
  naming?: { rename: boolean; letters: Record<string, string> }
  wave: {
    wave: { phase: string; mountIds: number[]; startedAt: number; phaseAt: number } | null
    progress: { id: number; needs: boolean; fresh: boolean }[]
    waiting: string | null
    lastMoves: unknown[]
    lastFocus: unknown[]
  }
  breeding: { on: boolean; startedAt: number; bred: number; message: string; halted?: string } | null
  cloning: { on: boolean; startedAt: number; cloned: number; message: string } | null
  commands: FeedCommand[]
  enclos: { id: number; name: string; gameId: string | null; fuel: Record<string, number>; focus: string[]; mountIds: number[] }[]
  mounts: FeedMount[]
  gone: number
  logs: { companion: string[]; errors: string[]; backend: string[] } | null
}

// A 401 from any API call means the session is gone — let the app flip to the login wall.
let onUnauthorized: () => void = () => {}
export const setUnauthorizedHandler = (fn: () => void): void => {
  onUnauthorized = fn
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
  getState: () => fetch('/api/state').then((r) => json<AppState>(r)),

  // ── auth (Better Auth) ──────────────────────────────────────────────
  /** The current user, or null when signed out (200/401 — never throws to the global handler). */
  me: (): Promise<Me | null> =>
    fetch('/api/me').then((r) => (r.ok ? (r.json() as Promise<Me>) : null)),
  signInDiscord: (): Promise<void> =>
    fetch('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'discord', callbackURL: window.location.origin })
    })
      .then((r) => r.json() as Promise<{ url?: string }>)
      .then((d) => {
        if (d.url) window.location.href = d.url
      }),
  signOut: (): Promise<void> =>
    fetch('/api/auth/sign-out', { method: 'POST' }).then(() => {
      window.location.reload()
    }),


  patchDragodinde: (id: number, body: DragoPatch) =>
    fetch(`/api/dragodinde/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<Dragodinde | { error: string }>(r)),


  setAchievements: (species: Species, colors: string[]) =>
    fetch('/api/achievements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, colors })
    }).then((r) => json<{ achievements: string[] }>(r)),
  setSpeciesConfig: (speciesConfig: SpeciesConfig) =>
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speciesConfig })
    }).then((r) => json<SettingsResult>(r)),
  setWebhook: (webhookUrl: string) =>
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookUrl })
    }).then((r) => json<SettingsResult>(r)),
  // BYOK: save ("" clears) the current user's OpenAI key. Never returns the key.
  testNotify: () =>
    fetch('/api/test-notify', { method: 'POST' }).then((r) =>
      json<{ ok: boolean; reason?: string }>(r)
    ),

  // ── live agent (read-only until the write path lands) ────────────────────
  purchase: (species: Species) =>
    fetch(`/api/purchase?species=${encodeURIComponent(species)}`).then((r) => json<PurchasePlan>(r)),
  /** Autopilot: start / stop it, or hold it before the given steps (none: release). */
  cycle: (species: Species, action: 'start' | 'stop' | 'hold' | 'release', steps?: CycleStep[]) =>
    fetch('/api/cycle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, action, ...(steps ? { steps } : {}) })
    }).then((r) => json<{ cycle: LiveFeed['cycle'] }>(r)),
  /** Turn renaming to the naming convention on or off for a species. */
  setRename: (species: Species, rename: boolean) =>
    fetch('/api/naming', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, rename })
    }).then((r) => json<{ rename: boolean }>(r)),
  liveFeed: (species: Species) =>
    fetch(`/api/live/feed?species=${encodeURIComponent(species)}`).then((r) => json<LiveFeed>(r)),
  liveToken: () =>
    fetch('/api/live/token', { method: 'POST' }).then((r) => json<{ token: string }>(r)),
  liveTokenRevoke: () =>
    fetch('/api/live/token', { method: 'DELETE' }).then((r) => json<{ ok: boolean }>(r)),
}
