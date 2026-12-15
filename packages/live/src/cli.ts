#!/usr/bin/env node
// dd-live — the local agent.
//
// Transports:
//   --proxy http://127.0.0.1:5599   talk to the WinDivert proxy (real game session, can inject)
//   --dir <reassembled streams dir> replay a capture (read-only, no injection)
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
//
// In proxy mode the loop taps both directions: server frames are decoded and uploaded, leased
// commands are encoded, injected and acknowledged once the server's own events prove them done.
// Nothing leaves the machine except mount/enclos/succès events.

import { createFrameReader, decode, unwrap, wrapAny, type GameEvent } from '@dd/protocol'
import { type Command, type FuelKey, readIsComplete } from '@dd/core'
import { createBackend, type IngestResult, type LeasedCommand } from './backend.js'
import { encode, TYPES } from './execute.js'
import { inject, proxyStatus, setProxy, tapC2s, tapS2c } from './proxy.js'
import { replaySource } from './replay.js'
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

interface Pending {
  cmd: LeasedCommand
  deadline: number
}

const args = process.argv.slice(2)
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const flag = (name: string): boolean => args.includes(`--${name}`)

const backendUrl = process.env.DD_LIVE_BACKEND ?? 'http://localhost:3000'
const token = process.env.DD_LIVE_TOKEN ?? ''
const proxyUrl = opt('proxy', '')
const dir = opt('dir', '')
const pollMs = Number(opt('poll', '2500'))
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
const refuelAt = Number(opt('refuel-at', String(REFUEL_AT)))
const refuelTo = Number(opt('refuel-to', String(REFUEL_TO)))
const injectWith = opt('inject', process.env.DD_BRIDGE_HOST ?? '')

if (!token && !(bridgeMode && printOnly)) {
  console.error('DD_LIVE_TOKEN is required')
  process.exit(1)
}
if (!proxyUrl && !dir && !bridgeMode) {
  console.error('one of --proxy <control url>, --dir <streams dir> or --bridge is required')
  process.exit(1)
}

const backend = createBackend(backendUrl, token)
const upcoming = new Map<string, Pending>()
const outbox: Array<{ frame: string }> = []
let quietUntil = 0
let lastSend = 0
let lastEnclos: number | undefined

const verify = (e: GameEvent): string[] => {
  const done: string[] = []
  for (const [key, p] of upcoming) {
    const payload = p.cmd.payload as Record<string, unknown>
    const uuid = String(payload.uuid ?? '')
    if (e.kind === 'mount-moved' && p.cmd.kind === 'move') {
      if (e.uuid === uuid && e.destination === Number(payload.destination)) done.push(key)
    } else if ((e.kind === 'mount-tick' || e.kind === 'herd-snapshot') && p.cmd.kind === 'rename') {
      const seen = e.kind === 'mount-tick' ? [e.mount] : e.mounts
      if (seen.some((m) => m.uuid === uuid && m.name === payload.name)) done.push(key)
    }
  }
  return done
}

const observe = (type: string, body: Buffer) => {
  const event = decode(body)
  if (!event) return
  for (const key of verify(event)) {
    const p = upcoming.get(key)
    if (!p) continue
    upcoming.delete(key)
    console.log(`✓ ${p.cmd.kind} #${p.cmd.id} observed`)
    void backend.ack(p.cmd.id, true)
  }
}

// ── upload ─────────────────────────────────────────────────────────────────
const flush = async () => {
  if (!outbox.length) return
  const batch = outbox.splice(0, outbox.length)
  try {
    const res: IngestResult = await backend.upload(batch)
    if (res.unmapped?.length) console.log(`! ${res.unmapped.length} kinds unmapped — recalibrate`)
    if (res.unmatched?.length) console.log(`! ${res.unmatched.length} unmatched — review in web`)
    if (res.applied?.created) console.log(`+ ${res.applied.created} new mount(s)`)
  } catch (err) {
    outbox.unshift(...batch)
    console.error(`upload failed: ${(err as Error).message}`)
  }
}

// ── command execution ──────────────────────────────────────────────────────
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const run = async (cmd: LeasedCommand) => {
  const command = cmd.payload as unknown as Command
  const out = encode(command)
  if (!out) {
    console.warn(`✗ ${cmd.kind} not encodable yet`)
    await backend.ack(cmd.id, false, 'no encoder').catch(() => {})
    return
  }
  if (dryRun) {
    console.log(`→ ${cmd.kind} ${JSON.stringify(cmd.payload)} (dry)`)
    return
  }
  try {
    // Respect a human acting right now, and the inter-write gap.
    while (Date.now() < quietUntil) await wait(120)
    const gap = lastSend + minGapMs - Date.now()
    if (gap > 0) await wait(gap)

    if (out.selectEnclos !== undefined && out.selectEnclos !== lastEnclos) {
      await inject(TYPES.roster, `10${out.selectEnclos.toString(16).padStart(2, '0')}`)
      lastEnclos = out.selectEnclos
      await wait(250)
    }
    await inject(out.type, out.bodyHex)
  } catch (err) {
    console.warn(`✗ ${cmd.kind} #${cmd.id} inject failed: ${(err as Error).message}`)
    await backend.ack(cmd.id, false, `inject: ${(err as Error).message}`).catch(() => {})
    return
  }
  lastSend = Date.now()
  console.log(`→ ${cmd.kind} ${JSON.stringify(cmd.payload)}`)
  upcoming.set(String((cmd.payload as Record<string, unknown>).uuid ?? cmd.id), {
    cmd,
    deadline: Date.now() + verifyMs
  })
}

const drain = async () => {
  let commands: LeasedCommand[] = []
  try {
    commands = await backend.lease(3)
  } catch (err) {
    console.error(`lease failed: ${(err as Error).message}`)
    return
  }
  for (const cmd of commands) await run(cmd)
}

const sweep = async () => {
  const now = Date.now()
  for (const [key, p] of upcoming) {
    if (p.deadline > now) continue
    upcoming.delete(key)
    console.warn(`✗ unverified: ${p.cmd.kind} #${p.cmd.id}`)
    await backend.ack(p.cmd.id, false, 'not observed in time').catch(() => {})
  }
}

// ── proxy mode ─────────────────────────────────────────────────────────────
const runProxy = async () => {
  setProxy(proxyUrl)
  console.log(`tapping ${proxyUrl} · backend ${backendUrl}${dryRun ? ' · dry run' : ''}`)
  const status = await proxyStatus().catch(() => null)
  if (!status) throw new Error(`proxy control unreachable at ${proxyUrl}`)

  let s2c = 0
  let c2s = 0
  const tapLoop = async () => {
    const tap = await tapS2c(s2c).catch(() => null)
    if (tap) {
      s2c = tap.next
      for (const e of tap.log) {
        const body = Buffer.from(e.hex, 'hex')
        const framed = wrapAny(e.type, body, 1)
        outbox.push({ frame: framed.toString('base64') })
        observe(e.type, body)
      }
    }
    const human = await tapC2s(c2s).catch(() => null)
    if (human) {
      c2s = human.next
      // A real client request right now means the player is acting: hold our writes briefly.
      if (human.log.some((h) => h.type === TYPES.rename || h.type === TYPES.move)) {
        quietUntil = Date.now() + 700
      }
    }
    await flush()
  }

  const taps = setInterval(() => void tapLoop(), 400)
  const drains = setInterval(() => void drain(), pollMs)
  const sweeps = setInterval(() => void sweep(), 3000)

  const stop = async () => {
    clearInterval(taps)
    clearInterval(drains)
    clearInterval(sweeps)
    await flush()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

// ── replay mode ────────────────────────────────────────────────────────────
const runReplay = async () => {
  const source = replaySource({ dir, speed: 1000 })
  source.start((frame) => {
    const env = unwrap(frame)
    if (!env) return
    outbox.push({ frame: frame.toString('base64') })
    observe(env.type, env.body)
  })
  const timers = [setInterval(flush, 2000), setInterval(sweep, 5000)]
  await source.done
  for (const t of timers) clearInterval(t)
  await flush()
  console.log('replay finished')
}

// ── bridge mode ────────────────────────────────────────────────────────────
const runBridge = async () => {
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
      (execute && refuel ? ` · refuelling bars ≤ ${refuelAt} to ${refuelTo}` : '')
  )
  // Whatever is queued was planned before this companion could see the game: expire it, and let
  // the wave re-plan from the first read. Same again each time the bridge comes back.
  const expireQueue = async (why: string) => {
    const n = await backend.expire(why).catch((err: Error) => {
      console.error(`expire failed: ${err.message}`)
      return 0
    })
    if (n) console.log(`  ${n} queued command(s) expired (${why})`)
  }
  if (execute) await expireQueue('companion started')
  let bridgeLost = false
  let lastTickError = ''
  let busy = false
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

  /** Parse a leased command into what to run and how to see it landed; null = unsupported. */
  const plan = (cmd: LeasedCommand) => {
    const p = cmd.payload as Record<string, unknown>
    if (cmd.kind === 'move' && typeof p.uuid === 'string' && typeof p.destination === 'number') {
      const { uuid, destination } = p as { uuid: string; destination: number }
      const from = typeof p.from === 'number' ? p.from : undefined
      return {
        label: `move #${cmd.id} ${uuid.slice(0, 8)} → ${destination || 'stable'}`,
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
      // The children are the rides the game lists after the breeding that it did not list before.
      let before: ReadonlySet<string> = new Set()
      let makina: unknown
      return {
        label: `breed #${cmd.id} ${a.slice(0, 8)} × ${b.slice(0, 8)}${sex ? ` (♂♀ ${sex})` : ''}`,
        run: async () => {
          try {
            before = new Set((await readBridgeState(client)).rides.map((r) => r.uuid))
            const out = await breedRides(client, a, b, { dryRun, ...(sex ? { sex } : {}) })
            makina = out.makina
            if (out.result) console.log(`  mating result: ${JSON.stringify(out.result)}`)
            if (out.makina !== undefined) console.log(`  animakina: ${JSON.stringify(out.makina)}`)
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
            ...(sex ? { asked: sex, makina: makina ?? null } : {}),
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
        run: () => setFocus(client, paddock, bars, { dryRun }),
        observed: (state: ReadState) => focusIsAt(state, paddock, bars)
      }
    }
    return null
  }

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
      console.error('✗ keep-alive unavailable — game actions stopped (fail closed); reads go on. Restart the companion once fixed.')
    }
    return ok
  }

  const act = async () => {
    if (!execute || inFlight || Date.now() - lastCall < minGapMs || keep?.dead) return
    const [cmd] = await backend.lease(1)
    if (!cmd) return
    const job = plan(cmd)
    if (!job) {
      console.warn(`✗ ${cmd.kind} #${cmd.id}: not supported by the bridge transport`)
      await backend.ack(cmd.id, false, 'not supported by the bridge transport').catch(() => {})
      return
    }
    if (!(await alive())) {
      await backend.ack(cmd.id, false, 'keep-alive unavailable').catch(() => {})
      return
    }
    const out = await job.run()
    lastCall = Date.now()
    for (const c of out.calls) console.log(`  call ${c.what} → ${JSON.stringify(c.result)}`)
    if (!out.ok) {
      console.warn(`✗ ${job.label}: ${out.error}`)
      await backend.ack(cmd.id, false, out.error).catch(() => {})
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
  // (10 min; 60 min when the stock could not cover it) so a bar we cannot fill is not retried every tick.
  const refuelRest = new Map<number, number>()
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
    refuelRest.set(paddock, Date.now() + (shortBars.length || !out.ok ? 60 : 10) * 60_000)
    if (!out.ok) {
      console.warn(`✗ refuel enclos ${paddock}: ${out.error}`)
      for (const c of out.calls.slice(-6)) console.warn(`  call ${c.what} → ${JSON.stringify(c.result)}`)
      return
    }
    const filled = out.filled.map((f) => `bar ${f.kind} ${f.from}→${f.to}`).join(', ')
    console.log(
      `⛽ refuel enclos ${paddock}: ${filled || 'nothing to fill'}` +
        (shortBars.length ? ` · short of extracts: ${shortBars.map(([k, n]) => `bar ${k} −${n}`).join(', ')}` : '')
    )
  }

  const tick = async () => {
    if (busy) return
    busy = true
    try {
      if (bridgeLost) {
        // The game went away (crash, restart): wait for the bridge (injecting it when allowed),
        // then start clean — a fresh client (the old object addresses died with the process), no
        // action in flight, and nothing queued from before.
        if (!(await bridgeUp())) {
          await injector?.maybeInject()
          return
        }
        console.log('bridge back')
        client = createBridgeClient()
        keep?.reset() // a new game process: find its idle detector again
        keepWarned = false
        inFlight = null
        bridgeLost = false
        if (execute) await expireQueue('bridge lost and back')
      }
      let state = await readBridgeState(client)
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
      console.log(
        `${new Date().toLocaleTimeString()} ${state.rides.length} rides (${seen})${open} · ` +
          `${res.applied?.patches ?? 0} patches, ${res.applied?.created ?? 0} new` +
          (res.unmatched?.length ? ` · ${res.unmatched.length} unmatched` : '') +
          (res.unmapped?.length ? ` · ${res.unmapped.length} unmapped` : '')
      )
      // A survey that is due goes before the next action: an action leased now would block it
      // again on the next tick.
      if (!surveyDue(execute && !dryRun && Date.now() - lastPlayerSwitch >= 30_000)) await act()
      const low = refuelDue(state)
      if (low !== undefined) await runRefuel(low)
    } catch (err) {
      // The same failure every 5 s (the breeding window closed) is logged once, until it changes.
      const msg = `bridge tick failed: ${(err as Error).message}`
      if (msg !== lastTickError) console.error(msg)
      lastTickError = msg
      if (!bridgeLost && !(await bridgeUp())) {
        bridgeLost = true
        console.error('bridge lost — waiting for the game to come back')
      }
    } finally {
      busy = false
    }
  }
  await tick()
  const timer = setInterval(() => void tick(), everyMs)
  const stop = () => {
    clearInterval(timer)
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

if (bridgeMode) {
  await runBridge()
  if (printOnly) process.exit(0)
} else if (proxyUrl) {
  await runProxy()
} else {
  await runReplay()
  process.exit(0)
}
