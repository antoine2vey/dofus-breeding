// Keeps the in-process bridge loaded without anyone stepping in: when the game runs but the bridge
// does not answer (a fresh launch, a crash and relaunch), inject it with the host tool
// (packages/bridge: `dofus-host.exe inject`). Windows only.
//
// Guards: the game must have been running for a while (no injection into a client still loading),
// and attempts are spaced out so a host that keeps failing is not hammered.

import { execFile } from 'node:child_process'
import { dirname } from 'node:path'

const run = (file: string, args: string[], cwd?: string, timeout = 30_000) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile(file, args, { cwd, timeout, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ''}${stderr ?? ''}`.trim() })
    )
  })

/** Seconds since the oldest running Dofus.exe started, or undefined when the game is not running. */
export async function gameUptime(): Promise<number | undefined> {
  const r = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    '$p = Get-Process Dofus -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1; if ($p) { [int]((Get-Date) - $p.StartTime).TotalSeconds }'
  ])
  const n = Number.parseInt(r.out, 10)
  return r.ok && Number.isFinite(n) ? n : undefined
}

export interface Injector {
  /** Inject if due: the game is up long enough, the bridge is down, and no attempt is recent. */
  maybeInject(): Promise<void>
}

export function createInjector(
  hostExe: string,
  opts: { minUptimeS?: number; retryMs?: number } = {}
): Injector {
  const minUptime = opts.minUptimeS ?? 90
  const retryMs = opts.retryMs ?? 120_000
  let lastAttempt = 0
  let lastSkip = ''
  const skip = (why: string) => {
    if (why !== lastSkip) console.error(`bridge down — not injecting yet: ${why}`)
    lastSkip = why
  }
  return {
    async maybeInject() {
      if (Date.now() - lastAttempt < retryMs) return
      const up = await gameUptime()
      if (up === undefined) return skip('the game is not running')
      if (up < minUptime) return skip(`the game started less than ${minUptime} s ago`)
      lastAttempt = Date.now()
      lastSkip = ''
      console.log(`bridge down, game up ${up} s — injecting with ${hostExe}`)
      const r = await run(hostExe, ['inject'], dirname(hostExe), 90_000)
      console[r.ok ? 'log' : 'error'](
        `  inject ${r.ok ? 'done' : 'failed'}: ${r.out.split('\n').slice(-2).join(' | ')}`
      )
    }
  }
}
