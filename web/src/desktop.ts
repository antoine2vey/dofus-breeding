// What the desktop app offers when the page runs inside it (packages/desktop). On the hosted version
// there is no `__TAURI__`, and the page talks to the server it came from.

import type { FuelSteps } from '@dd/core'

interface Tauri {
  core: { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T> }
}
const tauri = (window as unknown as { __TAURI__?: Tauri }).__TAURI__

export const isDesktop = !!tauri

const invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  tauri ? tauri.core.invoke<T>(command, args) : Promise.reject(new Error('hors de l’application'))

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
export interface DesktopStatus {
  options: DesktopOptions
  game: { running: boolean; bridge: boolean; note: string | null; restart: string | null }
  engine: ServiceStatus
  engineAnswers: boolean
  companion: ServiceStatus
  dataDir: string
}

export const desktop = {
  info: () => invoke<{ url: string; token: string; version: string }>('info'),
  status: () => invoke<DesktopStatus>('status'),
  setOptions: (options: DesktopOptions) => invoke<void>('set_options', { options }),
  restart: (service: 'engine' | 'companion') => invoke<void>('restart', { service }),
  openDataDir: () => invoke<void>('open_data_dir')
}
