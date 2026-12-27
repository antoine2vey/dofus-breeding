// What the desktop app offers when the page runs inside it (packages/desktop). On the hosted version
// there is no `__TAURI__`, and the page talks to the server it came from.

import type { DesktopOptions, DesktopStatus } from './types'

interface Tauri {
  core: { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T> }
}
const tauri = (window as unknown as { __TAURI__?: Tauri }).__TAURI__

export const isDesktop = !!tauri

const invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  tauri ? tauri.core.invoke<T>(command, args) : Promise.reject(new Error('hors de l’application'))

export const desktop = {
  info: () => invoke<{ url: string; token: string; version: string }>('info'),
  status: () => invoke<DesktopStatus>('status'),
  setOptions: (options: DesktopOptions) => invoke<void>('set_options', { options }),
  restart: (service: 'engine' | 'companion') => invoke<void>('restart', { service }),
  /** Close the game if it hangs, and start it again. */
  relaunchGame: () => invoke<void>('relaunch_game'),
  openDataDir: () => invoke<void>('open_data_dir')
}
