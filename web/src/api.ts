import type { ArbiterResult, AssistantPlan, Recommendation, Species, SpeciesConfig } from '@dd/core'
import type {
  AppState,
  CloneInput,
  CrossInput,
  Dragodinde,
  DragoPatch,
  Enclos,
  EnclosPatch,
  ImportRow,
  ReproStatus,
  SeedInput
} from './types'

export interface RecommendBody {
  species: Species
  targetGen?: number
  level?: number
  optimakina?: boolean
  freeSlots?: number
}

export interface SettingsResult {
  webhookConfigured: boolean
  aiConfigured: boolean
  speciesConfig?: SpeciesConfig
}

export interface LiveStatus {
  linked: boolean
  lastSeenAt: number | null
  lastEventAt: number | null
  unmatched: number
  pendingCommands: number
}

export interface LiveCommand {
  id: number
  kind: string
  payload: string
  state: string
  last_error: string | null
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
  cycle: { on: boolean; startedAt: number; message: string; rounds: number; last?: { step: string; at: number; productive?: boolean } } | null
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

  addEnclos: () =>
    fetch('/api/enclos', { method: 'POST' }).then((r) => json<Enclos | { error: string }>(r)),
  removeEnclos: (id: number) =>
    fetch(`/api/enclos/${id}`, { method: 'DELETE' }).then((r) =>
      json<{ ok?: boolean; error?: string }>(r)
    ),
  patchEnclos: (id: number, body: EnclosPatch) =>
    fetch(`/api/enclos/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<{ ok?: boolean; error?: string }>(r)),

  addDragodinde: (seed?: SeedInput) =>
    fetch(`/api/dragodinde`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(seed ?? {})
    }).then((r) => json<Dragodinde | { error: string }>(r)),
  moveDragodinde: (id: number, enclosId: number | null) =>
    fetch(`/api/dragodinde/${id}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enclosId })
    }).then((r) => json<Dragodinde | { error: string }>(r)),
  bulkMove: (ids: number[], enclosId: number | null) =>
    fetch('/api/dragodinde/bulk-move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, enclosId })
    }).then((r) => json<{ moved: number; movedIds: number[]; skipped: number }>(r)),
  bulkPatch: (ids: number[], patch: { status?: ReproStatus; keeper?: boolean }) =>
    fetch('/api/dragodinde/bulk-patch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, patch })
    }).then((r) => json<{ patched: number }>(r)),
  bulkDelete: (ids: number[]) =>
    fetch('/api/dragodinde/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    }).then((r) => json<{ removed: number }>(r)),
  breed: (input: CrossInput) =>
    fetch('/api/breed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    }).then((r) => json<Dragodinde | { error: string }>(r)),
  importMounts: (mounts: ImportRow[], enclosId: number | null, species: Species) =>
    fetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mounts, enclosId, species })
    }).then((r) =>
      json<
        | { created: number; skipped: number; toEnclos: number; mounts: Dragodinde[] }
        | { error: string }
      >(r)
    ),
  clone: (input: CloneInput) =>
    fetch('/api/clone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    }).then((r) => json<Dragodinde | { error: string }>(r)),
  removeDragodinde: (id: number) =>
    fetch(`/api/dragodinde/${id}`, { method: 'DELETE' }).then((r) =>
      json<{ ok?: boolean; error?: string }>(r)
    ),
  patchDragodinde: (id: number, body: DragoPatch) =>
    fetch(`/api/dragodinde/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<Dragodinde | { error: string }>(r)),

  recommend: (body: RecommendBody) =>
    fetch('/api/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<Recommendation>(r)),
  /** Cross-species next-step: one ranked action list over the shared enclos slot pool. */
  arbiter: (body: { freeSlots?: number } = {}) =>
    fetch('/api/arbiter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<ArbiterResult>(r)),
  assistantPlan: (body: {
    species: Species
    targetGen: number
    level: number
    optimakina: boolean
  }) =>
    fetch('/api/assistant/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<AssistantPlan>(r)),
  /** Extract (sacrifice) surplus done mounts for the species' reward. Server revalidates surplus. */
  extract: (body: {
    species: Species
    targetGen: number
    level: number
    optimakina: boolean
    items: { color: string; count: number }[]
  }) =>
    fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) =>
      json<
        | { deletedCount: number; deletedIds: number[]; reward: { item: string; total: number } }
        | { error: string }
      >(r)
    ),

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
  setAiKey: (aiKey: string) =>
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aiKey })
    }).then((r) => json<SettingsResult>(r)),
  testNotify: () =>
    fetch('/api/test-notify', { method: 'POST' }).then((r) =>
      json<{ ok: boolean; reason?: string }>(r)
    ),

  // ── live agent (read-only until the write path lands) ────────────────────
  liveStatus: () => fetch('/api/live/status').then((r) => json<LiveStatus>(r)),
  liveFeed: (species: Species) =>
    fetch(`/api/live/feed?species=${encodeURIComponent(species)}`).then((r) => json<LiveFeed>(r)),
  pipeline: (species: Species) =>
    fetch(`/api/pipeline?species=${encodeURIComponent(species)}`).then((r) => json<PipelineStatus>(r)),
  pipelineAction: (species: Species, action: 'start' | 'stop') =>
    fetch('/api/pipeline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ species, action })
    }).then((r) => json<{ wave: PipelineWave; picked: number } | { stopped: true }>(r)),
  liveToken: () =>
    fetch('/api/live/token', { method: 'POST' }).then((r) => json<{ token: string }>(r)),
  liveTokenRevoke: () =>
    fetch('/api/live/token', { method: 'DELETE' }).then((r) => json<{ ok: boolean }>(r)),
  liveLink: (mountId: number, uuid: string) =>
    fetch('/api/live/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mountId, uuid })
    }).then((r) => json<{ ok?: boolean; error?: string }>(r)),
  liveUnlink: (mountId: number) =>
    fetch('/api/live/unlink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mountId })
    }).then((r) => json<{ ok?: boolean; error?: string }>(r)),
  setEnclosGameId: (id: number, gameId: string | null) =>
    fetch(`/api/live/enclos/${id}/game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId })
    }).then((r) => json<{ ok?: boolean; error?: string }>(r)),
  liveSync: (body: { species: Species; targetGen: number; level: number; optimakina: boolean }) =>
    fetch('/api/live/commands/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => json<{ queued: number; unlinkable: number[]; summary: string }>(r)),
  liveCommands: (state = 'pending') =>
    fetch(`/api/live/commands?state=${state}`).then((r) => json<{ commands: LiveCommand[] }>(r))
}

/** The raising wave the backend drives (core/pipeline.ts). */
export interface PipelineWave {
  phase: 'calm' | 'build' | 'warm' | 'love' | 'done'
  mountIds: number[]
  startedAt: number
  phaseAt: number
}
export interface PipelineStatus {
  wave: PipelineWave | null
  progress: { id: number; name: string; needs: boolean; fresh: boolean; enclosId: number | null }[]
  waiting: string | null
}
