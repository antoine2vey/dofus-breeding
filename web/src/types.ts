// What the engine and the desktop app send, as far as the page reads it. Types only: the tests at the
// repo's root read this file without a browser.

import type { Forecast, FuelKey, FuelSteps, NoticeAbout } from '@dd/core'

/** Time left in the phase, and until the mounts are féconde. `measured`: from the pace of this phase;
 *  else how long it usually takes. The phases after this one always count for what they usually take. */
export interface WaveEta {
  phaseMs: number
  waveMs: number
  measured: boolean
}

/** `total`: null until the first of them is chosen. `enclos`: by game index. */
export type Doing =
  | {
      kind: 'breed'
      done: number
      total: number | null
      pair: readonly [string, string] | null
      /** Clonings will follow. */
      clones: boolean
    }
  | { kind: 'clone'; done: number; total: number | null }
  | { kind: 'fill'; enclos: readonly number[] }

/** One snapshot of the engine, pushed by /api/live/stream on every change. */
export interface LiveFeed {
  now: number
  species: string
  /** The character is out of the game until then (Unix ms). */
  pausedUntil: number | null
  problems: { key: string; level: 'problem' | 'info'; text: string; about?: NoticeAbout }[]
  /** Kamas spent yesterday by the supply trips; null where the accounts are not known. */
  spentYesterday: number | null
  cycle: {
    on: boolean
    message: string
    /** Nothing left to cross or raise: it goes on by itself once there is. */
    dry?: boolean
    /** Stopped by a problem only a fix can solve. */
    halted?: boolean
    /** Steps the autopilot does not start until released. */
    holdSteps?: string[]
    /** Older form of holdSteps: breeding and cloning. */
    hold?: boolean
  } | null
  /** What the herd as it stands will give, and when: the engine's last games; null before the
   *  first ones. */
  forecast: Forecast | null
  wave: {
    /** Each enclos goes through the phases by itself. */
    enclos: {
      enclosId: number
      phase: string
      eta: WaveEta | null
      /** What the mounts that come after these will usually take. */
      roundMs: number
      mountIds: readonly number[]
    }[]
  }
  /** What the app does in the game right now. */
  doing: Doing | null
  /** The last colour born for the first time, for a few minutes. */
  born: { color: string; at: number } | null
  enclos: { id: number; gameId: string | null; focus: FuelKey[]; mountIds: number[] }[]
  mounts: { id: number; color: string; status: string; stats: { endurance: number } }[]
}

/** GET /api/live/detail: the ends of the logs; null where they are not kept. */
export interface LiveDetail {
  logs: { companion: string[]; errors: string[] } | null
}

export interface AppState {
  achievements: Record<string, string[]>
  settings: {
    webhookUrl: string
    /** An agent token exists. */
    liveConfigured: boolean
  }
}

export interface Me {
  id: string
}

export interface DesktopOptions {
  species: string
  automate: boolean
  refuel: boolean
  /** The step of each bar, by bridge bar kind. */
  fuelSteps: FuelSteps
  restock: boolean
  craft: boolean
  dailyBudget: number
  kamasReserve: number
  optimakina: boolean
  autoInject: boolean
  autoRestart: boolean
  autoPause: boolean
}
export interface ServiceStatus {
  running: boolean
  startedAt: number | null
  crashes: number
  lastError: string | null
}
/** What the app does to bring the game back. */
export interface GameRestart {
  /** `frozen`: closed and started again after a freeze. `returning`: after a planned pause. `asked`:
   *  from the page. `will-not-close`, `failed`: only the player can help. `return-failed`: tried
   *  again 30 min after `since`. */
  kind: 'frozen' | 'returning' | 'asked' | 'will-not-close' | 'failed' | 'return-failed'
  /** When the game stopped answering, or this began (Unix ms). */
  since: number
}
export interface DesktopStatus {
  options: DesktopOptions
  game: { running: boolean; bridge: boolean; note: string | null; restart: GameRestart | null }
  engine: ServiceStatus
  engineAnswers: boolean
  companion: ServiceStatus
  dataDir: string
}
