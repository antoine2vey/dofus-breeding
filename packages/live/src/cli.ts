#!/usr/bin/env node
// dd-live — the local agent.
//
// Transport: the in-process bridge (packages/bridge, JSON-line RPC on 127.0.0.1:47777).
//   --bridge [--every 10000]        poll the in-process bridge (read-only: objdump only) and post
//                                   the herd + open enclosure to /api/live/bridge
//   --bridge --print                read once and print the state (no backend, no token)
//   --bridge --execute              also carry out queued `move` commands through the client's own
//                                   double-click handler, one at a time, verified on later reads
//                                   (add --dry-run to log the plan without calling anything)
//   --bridge --inject <dofus-host.exe>  load the bridge into the game by itself whenever the game
//                                   runs (90 s or more) and the bridge does not answer
//   --bridge --execute --refuel     also refuel: a bar read at or below --refuel-at (140000) is filled
//                                   back to --refuel-to (180000) with the extracts carried, cheapest
//                                   cap first. Spends items. Closed paddocks are seen through --survey.
//   --bridge --execute --optimakina  put an Optimakina (+20% target generation) on the crosses the
//                                   backend ranks high enough for the stock (highest target
//                                   generation first; every cross when the backend does not say) while
//                                   the inventory has one the game accepts; the Animakina (sex) after.
//                                   Spends items.

import { type FuelKey, parseOptimakinaAsk, readIsComplete } from '@dd/core'
import { createBackend, type LeasedCommand } from './backend.js'
import { createInjector } from './inject.js'
import { createKeepAlive } from './keepalive.js'
import {
  breedRides,
  cloneRides,
  type CloneResult,
  createBridgeClient,
  focusIsAt,
  newRides,
  GAUGE_OF,
  moveRide,
  nameIsAt,
  renameRide,
  readBridgeState,
  REFUEL_AT,
  REFUEL_TO,
  refuelPaddock,
  rideIsAt,
  setFocus,
  surveyBars,
  surveyPaddocks
} from './bridge.js'


const args = process.argv.slice(2)
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const flag = (name: string): boolean => args.includes(`--${name}`)

const backendUrl = process.env.DD_LIVE_BACKEND ?? 'http://localhost:3000'
const token = process.env.DD_LIVE_TOKEN ?? ''
const verifyMs = Number(opt('verify', '20000'))
const minGapMs = Number(opt('gap', '900'))
const dryRun = flag('dry-run')
const bridgeMode = flag('bridge')
const printOnly = flag('print')
const species = opt('species', 'dragodinde')
const everyMs = Number(opt('every', '10000'))
// Bridge: open every paddock in turn this often to read its bars and mounts (0 = never). Only with
// --execute, since it clicks paddock tabs.
const surveyMs = Number(opt('survey', '600000'))
// Bridge: read every other paddock's bars this often (0 = never) — a light pass (bars only), so the
// closed enclos stay in step between full surveys. Only with --execute.
const barSurveyMs = Number(opt('bar-survey', '60000'))
const execute = flag('execute')
const refuel = flag('refuel')
// Optimakinas may be used: on the crosses the backend's ranking leaves a stack for (highest target
// generation first, core optimakina.ts), else the Animakina.
const optimakina = flag('optimakina')
const refuelAt = Number(opt('refuel-at', String(REFUEL_AT)))
const refuelTo = Number(opt('refuel-to', String(REFUEL_TO)))
const injectWith = opt('inject', process.env.DD_BRIDGE_HOST ?? '')

if (!token && !(bridgeMode && printOnly)) {
  console.error('DD_LIVE_TOKEN is required')
  process.exit(1)
}
if (!bridgeMode) {
  console.error('--bridge is required (the packet transports were removed)')
  process.exit(1)
}

const backend = createBackend(backendUrl, token)

// ── bridge mode ────────────────────────────────────────────────────────────
const runBridge = async () => {
  // The desktop app closes our stdin to ask for the stop. Nothing is under way before the loop runs.
  let onStop: () => void = () => process.exit(0)
  if (process.env.DD_SUPERVISED) process.stdin.resume().on('end', () => onStop())
  let client = createBridgeClient()
  const injector = injectWith && !printOnly ? createInjector(injectWith) : undefined
  // Down means nobody listens (ECONNREFUSED). Any other failure (a timeout while the game is busy,
  // local ports exhausted) says nothing about the bridge, and must never lead to a second injection.
  const bridgeUp = () =>
    client.ping().then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code !== 'ECONNREFUSED'
    )
  // A one-shot print needs the bridge now; the long-running companion waits for the game to be
  // (re)injected instead of exiting — and injects it itself with --inject — so a game restart
  // never takes the sync down.
  for (let warned = false; ; ) {
    if (await bridgeUp()) break
    if (printOnly)
      throw new Error('bridge not answering on 127.0.0.1:47777 — inject it (dofus-host.exe inject)')
    if (!warned) console.error('bridge not answering on 127.0.0.1:47777 — waiting for an injected game')
    warned = true
    await injector?.maybeInject()
    await new Promise((r) => setTimeout(r, 5000))
  }
  if (printOnly) {
    console.log(JSON.stringify(await readBridgeState(client), null, 2))
    return
  }
  console.log(
    `bridge → ${backendUrl} every ${everyMs} ms (${species})` +
      (execute ? ` · executing moves, bars and renames${dryRun ? ' (dry run)' : ''}` : ' · read-only') +
      (execute && refuel ? ` · refuelling bars ≤ ${refuelAt} to ${refuelTo}` : '') +
      (execute && optimakina ? ' · Optimakinas on the highest generations first' : '')
  )
  // Whatever is queued was planned before this companion could see the game: expire it, and let
  // the wave re-plan from the first read. Same again each time the bridge comes back.
  // Until that went through (the backend may still be starting) nothing is read or run.
  let expireFor: string | null = execute ? 'companion started' : null
  let expireError = ''
  const queueIsFresh = async (): Promise<boolean> => {
    if (!expireFor) return true
    try {
      const n = await backend.expire(expireFor)
      if (n) console.log(`  ${n} queued command(s) expired (${expireFor})`)
      expireFor = null
      expireError = ''
      return true
    } catch (err) {
      const msg = (err as Error).message
      if (msg !== expireError) console.error(`backend not answering yet, waiting: ${msg}`)
      expireError = msg
      return false
    }
  }
  let bridgeLost = false
  let lastTickError = ''
  let stopping = false
  type ReadState = Awaited<ReturnType<typeof readBridgeState>>
  // One action in flight at a time; acked once a later read shows its effect.
  let inFlight: {
    cmd: LeasedCommand
    label: string
    observed: (state: ReadState) => boolean | undefined
    /** Sent with the ack once observed (a breeding's children). */
    report?: (state: ReadState) => unknown
    deadline: number
  } | null = null
  let lastCall = 0

  const settle = async (state: ReadState) => {
    if (!inFlight) return
    if (inFlight.observed(state) === true) {
      const report = inFlight.report?.(state)
      console.log(`✓ ${inFlight.label} observed${report !== undefined ? ` ${JSON.stringify(report)}` : ''}`)
      await backend.ack(inFlight.cmd.id, true, undefined, report).catch(() => {})
      inFlight = null
    } else if (Date.now() > inFlight.deadline) {
      const uuid = (inFlight.cmd.payload as { uuid?: string }).uuid
      const seen = uuid ? state.rides.find((r) => r.uuid === uuid)?.location : undefined
      console.warn(
        `✗ ${inFlight.label} not observed in time` +
          (uuid ? ` (last read: ${seen ? JSON.stringify(seen) : 'not listed'})` : '')
      )
      await backend.ack(inFlight.cmd.id, false, 'not observed in time').catch(() => {})
      inFlight = null
    }
  }

  /** Say it to the player through the app and Discord; the backend may be away, so never throws. */
  const said = new Map<string, string | null>([
    // A companion before this one may have left these up.
    ['keep-alive', ''],
    ['extracts', '']
  ])
  const notice = async (key: string, text: string | null) => {
    if ((said.get(key) ?? null) === text) return
    await backend.notice(key, text).then(
      () => said.set(key, text),
      (err: Error) => console.error(`notice failed: ${err.message}`)
    )
  }

  /** Parse a leased command into what to run and how to see it landed; null = unsupported.
   *  `proven`: the action itself waits until the client shows it done, so no later read is needed. */
  const plan = (cmd: LeasedCommand) => {
    const p = cmd.payload as Record<string, unknown>
    if (cmd.kind === 'move' && typeof p.uuid === 'string' && typeof p.destination === 'number') {
      const { uuid, destination } = p as { uuid: string; destination: number }
      const from = typeof p.from === 'number' ? p.from : undefined
      return {
        label: `move #${cmd.id} ${uuid.slice(0, 8)} → ${destination || 'stable'}`,
        proven: true,
        run: () => moveRide(client, uuid, destination, { dryRun, ...(from !== undefined ? { from } : {}) }),
        observed: (state: ReadState) => rideIsAt(state, uuid, destination)
      }
    }
    if (cmd.kind === 'rename' && typeof p.uuid === 'string' && typeof p.name === 'string') {
      const { uuid, name } = p as { uuid: string; name: string }
      return {
        label: `rename #${cmd.id} ${uuid.slice(0, 8)} → ${name}`,
        run: () => renameRide(client, uuid, name, { dryRun }),
        observed: (state: ReadState) => nameIsAt(state, uuid, name)
      }
    }
    if (cmd.kind === 'breed' && typeof p.a === 'string' && typeof p.b === 'string') {
      const { a, b } = p as { a: string; b: string }
      // With an Animakina the engine asks for the child's sex.
      const sex = p.sex === 'M' || p.sex === 'F' ? p.sex : undefined
      // The backend's ranking of this cross for the Optimakina stock; a backend that sends none
      // (older) gets one tried on every cross, as before.
      const ask = parseOptimakinaAsk(p.optimakina)
      const opti = optimakina && ask !== false ? (ask ?? true) : false
      // The children are the rides the game lists after the breeding that it did not list before.
      let before: ReadonlySet<string> = new Set()
      let makina: unknown
      return {
        label: `breed #${cmd.id} ${a.slice(0, 8)} × ${b.slice(0, 8)}${sex ? ` (♂♀ ${sex})` : ''}`,
        run: async () => {
          try {
            before = new Set((await readBridgeState(client)).rides.map((r) => r.uuid))
            const out = await breedRides(client, a, b, { dryRun, optimakina: opti, ...(sex ? { sex } : {}) })
            makina = out.makina
            if (out.result) console.log(`  mating result: ${JSON.stringify(out.result)}`)
            if (out.makina !== undefined) console.log(`  makina: ${JSON.stringify(out.makina)}`)
            return out
          } catch (err) {
            return { ok: false, error: (err as Error).message, calls: [] }
          }
        },
        observed: (state: ReadState) => newRides(state, before).length > 0,
        report: (state: ReadState) => {
          const children = newRides(state, before)
          return {
            children,
            ...(sex ? { asked: sex } : {}),
            ...(sex || makina !== undefined ? { makina: makina ?? null } : {}),
            sexes: children.map((u) => state.rides.find((r) => r.uuid === u)?.sex ?? null)
          }
        }
      }
    }
    if (cmd.kind === 'clone' && typeof p.a === 'string' && typeof p.b === 'string') {
      const { a, b } = p as { a: string; b: string }
      // The game keeps one ride under the same name and drops the other: landed once a read no
      // longer lists both. The ack says which uuids are still listed and what the cloning window
      // showed as the kept ride, so the backend keeps the right row (names do not tell them apart).
      let result: CloneResult | undefined
      const listed = (state: ReadState) => [a, b].filter((u) => state.rides.some((r) => r.uuid === u))
      return {
        label: `clone #${cmd.id} ${a.slice(0, 8)} × ${b.slice(0, 8)}`,
        run: async () => {
          try {
            const out = await cloneRides(client, a, b, { dryRun })
            result = out.result
            if (out.result) console.log(`  cloning result: ${JSON.stringify(out.result)}`)
            return out
          } catch (err) {
            return { ok: false, error: (err as Error).message, calls: [] }
          }
        },
        observed: (state: ReadState) => listed(state).length < 2,
        report: (state: ReadState) => ({
          listed: listed(state),
          ...(result ? { result } : {}),
          // The kept ride, when the read agrees with the window: the window's uuid is still listed.
          ...(result && state.rides.some((r) => r.uuid === result?.uuid) ? { kept: result.uuid } : {})
        })
      }
    }
    const bars = Array.isArray(p.bars) ? p.bars.filter((b): b is FuelKey => b in GAUGE_OF) : null
    if (cmd.kind === 'focus' && typeof p.paddock === 'number' && bars) {
      const paddock = p.paddock
      return {
        label: `bars #${cmd.id} enclos ${paddock} → [${bars.join(', ')}]`,
        proven: true,
        run: () => setFocus(client, paddock, bars, { dryRun }),
        observed: (state: ReadState) => focusIsAt(state, paddock, bars)
      }
    }
    return null
  }

  for (const key of [...said.keys()]) await notice(key, null)

  // Keep the character out of the inactive state ("Vous êtes en état inactif"): our calls are not
  // player input, so the client's idle detector is reset from inside the game (keepalive.ts) — in
  // a random 0.2–1 s pause before every game action, and every 5 min while nothing else happens
  // (waiting on the enclos). Fail closed: when the reset cannot be identified or does not take,
  // no game action runs any more (reads go on) until the companion restarts.
  const keep = execute && !dryRun ? createKeepAlive(() => client, (m) => console.log(m)) : undefined
  const KEEP_ALIVE_MS = 5 * 60_000
  let lastKeep = 0
  let keepWarned = false
  const alive = async (): Promise<boolean> => {
    if (!keep) return true
    if (!keep.dead) await new Promise((r) => setTimeout(r, 200 + Math.random() * 800))
    const ok = await keep.ping()
    if (ok) lastKeep = Date.now()
    else if (!keepWarned) {
      keepWarned = true
      await notice('keep-alive', "Anti-inactivité indisponible : l'automate n'agit plus en jeu. Redémarre le compagnon.")
      console.error('✗ keep-alive unavailable — game actions stopped (fail closed); reads go on. Restart the companion once fixed.')
    }
    return ok
  }

  /** Run the next queued action. 'idle': nothing to run, or one still waits for a read. */
  const act = async (): Promise<'idle' | 'done' | 'failed'> => {
    if (!execute || inFlight || keep?.dead) return 'idle'
    const rest = minGapMs - (Date.now() - lastCall)
    if (rest > 0) await new Promise((r) => setTimeout(r, rest))
    const [cmd] = await backend.lease(1)
    if (!cmd) return 'idle'
    const job = plan(cmd)
    if (!job) {
      console.warn(`✗ ${cmd.kind} #${cmd.id}: not supported by the bridge transport`)
      await backend.ack(cmd.id, false, 'not supported by the bridge transport').catch(() => {})
      return 'failed'
    }
    if (!(await alive())) {
      await backend.ack(cmd.id, false, 'keep-alive unavailable').catch(() => {})
      return 'failed'
    }
    const out = await job.run()
    lastCall = Date.now()
    for (const c of out.calls) console.log(`  call ${c.what} → ${JSON.stringify(c.result)}`)
    if (!out.ok) {
      console.warn(`✗ ${job.label}: ${out.error}`)
      await backend.ack(cmd.id, false, out.error).catch(() => {})
      return 'failed'
    }
    if ('proven' in job && !out.already && !dryRun) {
      console.log(`✓ ${job.label}`)
      await backend.ack(cmd.id, true).catch(() => {})
    } else if (out.already || dryRun) {
      console.log(`· ${job.label} ${out.already ? 'already so' : 'dry run'}`)
      await backend.ack(cmd.id, true).catch(() => {})
    } else {
      console.log(`→ ${job.label}`)
      inFlight = {
        cmd,
        label: job.label,
        observed: job.observed,
        ...('report' in job ? { report: job.report } : {}),
        deadline: Date.now() + verifyMs
      }
    }
    return 'done'
  }

  // The queue runs back to back between two reads: one action per 5 s read made a wave's 50
  // withdrawals take 6 min. Bounded, so the reads and surveys the engine decides on stay close; two
  // failures in a row also hand over to a read, since something is not as the queue assumed.
  const DRAIN_MS = 20_000
  const drain = async (): Promise<boolean> => {
    const until = Date.now() + DRAIN_MS
    let ran = false
    for (let failed = 0; failed < 2 && !stopping && Date.now() < until; ) {
      const r = await act()
      if (r === 'idle') break
      ran = true
      failed = r === 'failed' ? failed + 1 : 0
    }
    return ran
  }

  // Survey pacing: never while an action is in flight, and not right after the player switched
  // paddocks themselves (an open paddock that changed with no call of ours in the last 15 s).
  let lastSurvey = 0
  let lastBarSurvey = 0
  let lastOpen: number | undefined
  let lastPlayerSwitch = 0
  const quiet = (state: ReadState) => {
    const open = state.openPaddock?.index
    if (lastOpen !== undefined && open !== lastOpen && Date.now() - lastCall > 15_000)
      lastPlayerSwitch = Date.now()
    lastOpen = open
    return execute && !dryRun && !inFlight && !keep?.dead && Date.now() - lastPlayerSwitch >= 30_000
  }
  // While the backend runs a raising wave, every paddock is read every 30 s: the engine decides
  // on observed stats only, so the enclos must stay close to real time.
  const WAVE_SURVEY_MS = 30_000
  let waveRunning = false
  const surveyEvery = () => (waveRunning ? Math.min(surveyMs || WAVE_SURVEY_MS, WAVE_SURVEY_MS) : surveyMs)
  const surveyDue = (calm: boolean) =>
    calm && surveyEvery() > 0 && Date.now() - lastSurvey >= surveyEvery()
  const barSurveyDue = (calm: boolean) =>
    calm && barSurveyMs > 0 && Date.now() - Math.max(lastBarSurvey, lastSurvey) >= barSurveyMs

  // Refuel: one paddock at a time, never with an action in flight. After an attempt the paddock rests
  // (10 min; 60 min when the stock could not cover it; 1 min after a failed fill; 3 min when the panel
  // could not be read) so a bar we cannot fill is not retried every tick. A failed fill retries soon:
  // a 60-min rest let a bar drain from 140000 to 132720. The retry re-reads the bars first and only
  // fills those still at or below the threshold, so a fill that did land is never paid twice. A game
  // restart clears the rests.
  const refuelRest = new Map<number, number>()
  /** Bars each enclos lacks extracts for: they run on at a slower step, or stop. */
  const lacking = new Map<number, string[]>()
  const BAR_NAMES = ['Sérénité −', 'Sérénité +', 'Endurance', 'Maturité', 'Amour', 'XP']
  const sayLacking = () => {
    const byBar = new Map<string, number[]>()
    for (const [paddock, bars] of [...lacking].sort(([a], [b]) => a - b))
      for (const b of bars) byBar.set(b, [...(byBar.get(b) ?? []), paddock])
    const list = [...byBar].map(([bar, ps]) => `${bar} (enclos ${ps.join(', ')})`).join(' · ')
    return notice('extracts', list ? `Extraits manquants, jauges ralenties : ${list}` : null)
  }
  const refuelDue = (state: ReadState): number | undefined => {
    if (!execute || !refuel || dryRun || inFlight || keep?.dead) return undefined
    const seen = [...(state.surveyed ?? []), ...(state.openPaddock ? [state.openPaddock] : [])]
    const low = seen.find(
      (p) => (refuelRest.get(p.index) ?? 0) <= Date.now() && p.bars.some((b) => b.value <= refuelAt && b.value < refuelTo)
    )
    return low?.index
  }
  const runRefuel = async (paddock: number) => {
    if (!(await alive())) return
    const out = await refuelPaddock(client, paddock, { to: refuelTo, at: refuelAt })
    lastCall = Date.now()
    const shortBars = Object.entries(out.short)
    if (out.ok) {
      if (shortBars.length) lacking.set(paddock, shortBars.map(([k]) => BAR_NAMES[Number(k)] ?? k))
      else lacking.delete(paddock)
      await sayLacking()
    }
    const restMin = out.unreadable ? 3 : shortBars.length ? 60 : !out.ok ? 1 : 10
    refuelRest.set(paddock, Date.now() + restMin * 60_000)
    if (!out.ok) {
      const before = out.before ? ` · bars before ${JSON.stringify(out.before)}` : ''
      console.warn(`✗ refuel enclos ${paddock}: ${out.error}${before} · retry in ${restMin} min`)
      for (const c of out.calls.slice(-6)) console.warn(`  call ${c.what} → ${JSON.stringify(c.result)}`)
      return
    }
    const filled = out.filled.map((f) => `bar ${f.kind} ${f.from}→${f.to}`).join(', ')
    console.log(
      `⛽ refuel enclos ${paddock}: ${filled || 'nothing to fill'}` +
        (shortBars.length ? ` · short of extracts: ${shortBars.map(([k, n]) => `bar ${k} −${n}`).join(', ')}` : '')
    )
  }

  // One line per read made 5 MB of log a day: say it when it changes, and every 10 min.
  let lastReadLine = ''
  let lastReadLogged = 0

  /** One read and what follows from it. Returns how long to wait before the next. */
  const tick = async (): Promise<number> => {
    const begun = Date.now()
    try {
      if (bridgeLost) {
        // The game went away (crash, restart): wait for the bridge (injecting it when allowed),
        // then start clean — a fresh client (the old object addresses died with the process), no
        // action in flight, and nothing queued from before.
        if (!(await bridgeUp())) {
          await injector?.maybeInject()
          return everyMs
        }
        console.log('bridge back')
        client = createBridgeClient()
        keep?.reset() // a new game process: find its idle detector again
        keepWarned = false
        await notice('keep-alive', null)
        refuelRest.clear() // attempts made on the old process prove nothing about this one
        inFlight = null
        bridgeLost = false
        if (execute) expireFor = 'bridge lost and back'
      }
      if (!(await queueIsFresh())) return 1000
      let state = await readBridgeState(client)
      const readMs = Date.now() - begun
      if (lastTickError) console.log('bridge reads back')
      lastTickError = ''
      // Settle the action in flight first: checking for a survey while it is still marked in
      // flight starved the surveys during a run of moves (each move leased right after the last).
      await settle(state)
      const calm = quiet(state)
      // Nothing to do for a while (waiting on the enclos): reset the idle timers anyway.
      if (keep && !keep.dead && !inFlight && Date.now() - lastKeep >= KEEP_ALIVE_MS) await alive()
      if (!surveyDue(calm) && barSurveyDue(calm) && (await alive())) {
        lastBarSurvey = Date.now()
        const out = await surveyBars(client, state.paddocks)
        lastCall = Date.now()
        if (out.surveyed) state = { ...state, surveyed: out.surveyed }
        else console.warn(`  bar survey abandoned: ${out.error}`)
      }
      if (surveyDue(calm) && (await alive())) {
        lastSurvey = Date.now()
        const out = await surveyPaddocks(client)
        lastCall = Date.now()
        lastOpen = out.state?.openPaddock?.index ?? lastOpen
        if (out.state) {
          state = out.state
          console.log(`  survey: ${out.state.surveyed?.length ?? 0} other paddocks read`)
        } else console.warn(`  survey abandoned: ${out.error}`)
      }
      const res = await backend.bridge(species, state)
      if (!!res.pipeline !== waveRunning) {
        waveRunning = !!res.pipeline
        console.log(waveRunning ? '  raising wave running: surveying every 30 s' : '  raising wave over')
      }
      const open = state.openPaddock ? ` · enclos ${state.openPaddock.index} open` : ''
      const seen = readIsComplete(state) ? 'whole herd' : 'partial herd'
      const line =
        `${state.rides.length} rides (${seen})${open} · ${res.applied?.created ?? 0} new` +
        (res.unmatched?.length ? ` · ${res.unmatched.length} unmatched` : '') +
        (res.unmapped?.length ? ` · ${res.unmapped.length} unmapped` : '')
      if (line !== lastReadLine || Date.now() - lastReadLogged > 600_000) {
        lastReadLine = line
        lastReadLogged = Date.now()
        console.log(`${new Date().toLocaleTimeString()} ${line} · read in ${readMs} ms`)
      }
      if (stopping) return 0
      // A survey that is due goes before the next action: an action leased now would block it
      // again on the next tick.
      const ran = surveyDue(execute && !dryRun && Date.now() - lastPlayerSwitch >= 30_000) ? false : await drain()
      const low = refuelDue(state)
      if (low !== undefined && !stopping) await runRefuel(low)
      // Something waits on what the game shows next (an action to confirm, a run to go on, a queue
      // just emptied): read again soon.
      if (inFlight || ran || (execute && res.soon)) return 1000
    } catch (err) {
      // The same failure every 5 s (the breeding window closed) is logged once, until it changes.
      const msg = `bridge tick failed: ${(err as Error).message}`
      if (msg !== lastTickError) console.error(msg)
      lastTickError = msg
      if (!bridgeLost && !(await bridgeUp())) {
        bridgeLost = true
        console.error('bridge lost — waiting for the game to come back')
      }
    }
    return Math.max(250, everyMs - (Date.now() - begun))
  }

  // Asked to stop: end the action under way, and for up to 20 s wait for the read that confirms it
  // (a cross cut there would leave its child without parents).
  let wake = () => {}
  let stopBy = Number.POSITIVE_INFINITY
  const stop = () => {
    stopping = true
    stopBy = Math.min(stopBy, Date.now() + 20_000)
    wake()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  onStop = stop
  while (!stopping || (inFlight && Date.now() < stopBy)) {
    const wait = await tick()
    if (stopping && !inFlight) break
    await new Promise<void>((r) => {
      const timer = setTimeout(r, stopping ? 1000 : wait)
      wake = () => {
        clearTimeout(timer)
        r()
      }
    })
  }
  console.log('companion stopped')
}

await runBridge()
process.exit(0)
