#!/usr/bin/env node
// dd-live — the local agent.
//
// Transport: the in-process bridge (packages/bridge, JSON-line RPC on 127.0.0.1:47777).
//   --bridge [--every 10000]        poll the in-process bridge (read-only: objdump only) and post
//                                   the herd + open enclosure to /api/live/bridge
//   --bridge --print                read once and print the state (no backend, no token)
//   --bridge --execute              also carry out queued `move` commands through the client's own
//                                   double-click handler, those of one paddock together, each
//                                   verified in the client's own lists
//                                   (add --dry-run to log the plan without calling anything)
//   --bridge --inject <dofus-host.exe>  load the bridge into the game by itself whenever the game
//                                   runs (90 s or more) and the bridge does not answer
//   --bridge --execute --refuel     also refuel, with the extracts carried, cheapest cap first. Spends
//                                   items. Closed paddocks are seen through --survey.
//                                   --fuel-step N is the step the bars run at (core FUEL_STEPS):
//                                   1 = 40000 to 80000, 2 = 80000 to 140000, 3 (default) = 140000 to
//                                   180000, 4 = 180000 to 200000. Or one for each bar, in the
//                                   order of BAR_NAMES: 2,2,2,2,2,3
//   --bridge --execute --refuel --spending-file <file> --restock [--craft] [--daily-budget N]
//                                   [--kamas-reserve N]  when the fuel runs out, go and buy some at
//                                   the auction house, or craft it (supply.ts). SPENDS KAMAS. The
//                                   file holds the accounts, and what a cut trip left to finish
//   --bridge --execute --reopen-file <file>  open the breeding window again when this file says that
//                                   the desktop app has just restarted a frozen game (reopen.ts)
//   --bridge --execute --pause-file <file> [--pause]  log the character off while the enclos are in
//                                   their long phases, with the bars filled first (pause.ts). The file
//                                   tells the desktop app until when
//   --bridge --restock-trial maturite --spending-file <file> [--fuel-step N]  one whole trip for
//                                   20000 points of one bar. SPENDS KAMAS (20000 at most). Stop the
//                                   companion first
//   --bridge --execute --optimakina  put an Optimakina (+20% target generation) on the crosses the
//                                   backend ranks high enough for the stock (highest target
//                                   generation first; every cross when the backend does not say) while
//                                   the inventory has one the game accepts; the Animakina (sex) after.
//                                   Spends items.

import {
  DEFAULT_FUEL_STEPS,
  DEFAULT_SPENDING_LIMITS,
  type FuelKey,
  type FuelSteps,
  PRICED_ITEMS,
  parseFuelSteps,
  parseOptimakinaAsk,
  readIsComplete,
  type SpendingLimits,
  stepOf,
  wrongSex
} from '@dd/core'
import { createBackend, type LeasedCommand } from './backend.js'
import {
  type BridgeClient,
  breedPairs,
  type Child,
  CLICK_RAMP,
  type CloneEnd,
  type CloneResult,
  type CrossEnd,
  childrenOf,
  clonePairs,
  createBridgeClient,
  focusIsAt,
  GAUGE_OF,
  type MoveAsk,
  moveRides,
  nameIsAt,
  readBridgeState,
  refuelPaddock,
  renameRide,
  setFocus,
  surveyBars,
  surveyPaddocks
} from './bridge.js'
import { createInjector } from './inject.js'
import { createKeepAlive } from './keepalive.js'
import { createWorld } from './market.js'
import { createPause, TRIP_SOON_MS } from './pause.js'
import { createReopen } from './reopen.js'
import {
  createFileStore,
  createRestock,
  describeRestock,
  liftHalt,
  NOTICE_KEYS,
  trialTrip
} from './restock.js'
import { supplyText, type World } from './supply.js'
import { stamped } from './trace.js'

const args = process.argv.slice(2)
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const flag = (name: string): boolean => args.includes(`--${name}`)

const backendUrl = process.env.DD_LIVE_BACKEND ?? 'http://localhost:3000'
const token = process.env.DD_LIVE_TOKEN ?? ''
const verifyMs = Number(opt('verify', '20000'))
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
const fuelStepsOrExit = (): FuelSteps => {
  const at = args.findIndex((a) => a.startsWith('--fuel-step'))
  if (at < 0) return DEFAULT_FUEL_STEPS
  const steps = args[at] === '--fuel-step' ? parseFuelSteps(args[at + 1]) : undefined
  if (steps) return steps
  console.error('--fuel-step takes 1, 2, 3 or 4, or one for each bar: --fuel-step 2,2,2,2,2,3')
  process.exit(1)
}
const fuelSteps = fuelStepsOrExit()
/** By bridge bar kind. */
const BAR_NAMES = ['Sérénité −', 'Sérénité +', 'Endurance', 'Maturité', 'Amour', 'XP']
const spendingFile = opt('spending-file', '')
const reopenFile = opt('reopen-file', '')
const pauseFile = opt('pause-file', '')
const kamasOrExit = (name: string, fallback: number): number => {
  if (!flag(name)) return fallback
  const n = Number(opt(name, 'NaN'))
  if (Number.isSafeInteger(n) && n >= 0) return n
  console.error(`--${name} takes a whole number of kamas`)
  process.exit(1)
}
const spendingLimits: SpendingLimits = {
  ...DEFAULT_SPENDING_LIMITS,
  perDay: kamasOrExit('daily-budget', DEFAULT_SPENDING_LIMITS.perDay),
  reserve: kamasOrExit('kamas-reserve', DEFAULT_SPENDING_LIMITS.reserve)
}
const restocking = flag('restock')
const craftFuel = flag('craft')
if (restocking && !(execute && refuel && spendingFile)) {
  console.error('--restock needs --execute, --refuel and --spending-file <file>')
  process.exit(1)
}
// Keep the mating or cloning tab open from one pair to the next (bridge.ts, LabOptions.keepTab). Off
// until tried live: whether the client keeps the stable list up to date behind the tab is not known.
const keepLabTab = process.env.DD_KEEP_LAB_TAB === '1'
const injectWith = opt('inject', process.env.DD_BRIDGE_HOST ?? '')

const trialBar = Object.entries(GAUGE_OF).find(([key]) => key === opt('restock-trial', ''))?.[1]
if (flag('restock-trial') && !(trialBar && spendingFile)) {
  console.error(`--restock-trial takes ${Object.keys(GAUGE_OF).join(', ')}, and --spending-file`)
  process.exit(1)
}
const oneShot = printOnly || trialBar !== undefined

if (!token && !(bridgeMode && oneShot)) {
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
    if (oneShot)
      throw new Error('bridge not answering on 127.0.0.1:47777 — inject it (dofus-host.exe inject)')
    if (!warned)
      console.error('bridge not answering on 127.0.0.1:47777 — waiting for an injected game')
    warned = true
    await injector?.maybeInject()
    await new Promise((r) => setTimeout(r, 5000))
  }
  if (printOnly) {
    console.log(JSON.stringify(await readBridgeState(client), null, 2))
    return
  }
  if (trialBar !== undefined) {
    const log = stamped(console.log)
    const awake = createKeepAlive(() => client, log)
    const out = await trialTrip(
      {
        world: createWorld(client, { alive: () => awake.ping(), log }),
        store: createFileStore(spendingFile),
        limits: spendingLimits,
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        now: Date.now,
        log,
        stopped: () => false
      },
      fuelSteps,
      trialBar - 1
    )
    console.log(JSON.stringify(out, null, 2))
    console.log(supplyText(out) ?? 'rien à dire')
    return
  }
  console.log(
    `bridge → ${backendUrl} every ${everyMs} ms (${species})` +
      (execute
        ? ` · executing moves, bars and renames${dryRun ? ' (dry run)' : ''}`
        : ' · read-only') +
      (execute && refuel
        ? ` · refuelling, step of each bar: ${fuelSteps.map((s, bar) => `${BAR_NAMES[bar]} ${s}`).join(', ')}`
        : '') +
      (restocking ? describeRestock(craftFuel, spendingLimits) : '') +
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
      console.log(
        `✓ ${inFlight.label} observed${report !== undefined ? ` ${JSON.stringify(report)}` : ''}`
      )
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
    ['extracts', ''],
    ...NOTICE_KEYS.map((key) => [key, ''] as const)
  ])
  const notice = async (key: string, text: string | null, level?: 'info') => {
    if ((said.get(key) ?? null) === text) return
    await backend.notice(key, text, level).then(
      () => said.set(key, text),
      (err: Error) => console.error(`notice failed: ${err.message}`)
    )
  }

  /** Parse a leased command into what to run and how to see it landed; null = unsupported.
   *  `proven`: the action itself waits until the client shows it done, so no later read is needed. */
  const plan = (cmd: LeasedCommand) => {
    const p = cmd.payload as Record<string, unknown>
    if (cmd.kind === 'rename' && typeof p.uuid === 'string' && typeof p.name === 'string') {
      const { uuid, name } = p as { uuid: string; name: string }
      return {
        label: `rename #${cmd.id} ${uuid.slice(0, 8)} → ${name}`,
        run: () => renameRide(client, uuid, name, { dryRun }),
        observed: (state: ReadState) => nameIsAt(state, uuid, name)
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
  // player input, so the client's idle detector is reset from inside the game (keepalive.ts):
  // before an action once a minute (its timers run 20 and 30 min), and every 5 min while nothing
  // else happens (waiting on the enclos). Fail closed: when the reset cannot be identified or does
  // not take, no game action runs any more (reads go on) until the companion restarts.
  const keep =
    execute && !dryRun
      ? createKeepAlive(
          () => client,
          (m) => console.log(m)
        )
      : undefined
  const KEEP_ALIVE_MS = 5 * 60_000
  const KEEP_ACTING_MS = 60_000
  let lastKeep = 0
  let keepWarned = false
  const alive = async (): Promise<boolean> => {
    if (!keep || (!keep.dead && Date.now() - lastKeep < KEEP_ACTING_MS)) return true
    const ok = await keep.ping()
    if (ok) lastKeep = Date.now()
    else if (!keepWarned) {
      keepWarned = true
      await notice(
        'keep-alive',
        "Anti-inactivité indisponible : l'automate n'agit plus en jeu. Redémarre le compagnon."
      )
      console.error(
        '✗ keep-alive unavailable — game actions stopped (fail closed); reads go on. Restart the companion once fixed.'
      )
    }
    return ok
  }

  const store = createFileStore(spendingFile)
  const tripLog = stamped(console.log)
  let world: { readonly of: BridgeClient; readonly is: World } | undefined
  const worldNow = () => {
    if (world?.of !== client)
      world = { of: client, is: createWorld(client, { alive, log: tripLog }) }
    return world.is
  }

  /** Average prices, for the cost shown in the app: read when the backend asks, a while apart. */
  const PRICES_AGAIN_MS = 20_000
  let pricesTried = 0
  let pricesSaid = ''
  /** Asked for every half minute while the player looks at them: said when it changes. */
  const sayPrices = (text: string) => {
    if (text !== pricesSaid) console.log(`  ${text}`)
    pricesSaid = text
  }
  const sendPrices = async () => {
    if (Date.now() - pricesTried < PRICES_AGAIN_MS) return
    pricesTried = Date.now()
    try {
      const averages = [...(await worldNow().averages())].filter(
        ([id, price]) => PRICED_ITEMS.has(id) && price > 0
      )
      const jobLevel = (await worldNow().jobLevel()) ?? null
      const preview = (await restock?.preview()) ?? null
      await backend.prices({ averages, jobLevel, preview })
      sayPrices(`average prices sent: ${averages.length} of ${PRICED_ITEMS.size} items`)
    } catch (err) {
      sayPrices(`average prices not sent: ${(err as Error).message}`)
    }
  }
  const restock =
    spendingFile && execute && !dryRun
      ? createRestock({
          deps: {
            get world() {
              return worldNow()
            },
            store,
            limits: spendingLimits,
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            now: Date.now,
            log: tripLog,
            stopped: () => stopping
          },
          steps: fuelSteps,
          craft: craftFuel,
          notice
        })
      : undefined
  if (restock && !restocking)
    await liftHalt(store).catch((err: Error) => console.error(`spending file: ${err.message}`))

  const reopen =
    reopenFile && execute && !dryRun
      ? createReopen({
          file: reopenFile,
          world: worldNow,
          alive,
          stopped: () => stopping,
          ...(pauseFile && flag('pause')
            ? {
                relog: async () => {
                  await pause?.relog()
                  leftAt = Date.now()
                }
              }
            : {}),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: Date.now,
          log: tripLog
        })
      : undefined
  const SEEN_OPEN_MS = 10 * 60_000
  let seenOpenAt = 0

  type Ran = 'idle' | 'done' | 'failed'
  const JOB_MAX = 10
  /** Give back commands that were not started: `expired` ones are planned again, and never count as
   *  failures of their mounts. */
  const giveBack = (cmds: ReadonlyArray<LeasedCommand>, why: string) =>
    Promise.all(cmds.map((c) => backend.ack(c.id, false, `expired: ${why}`).catch(() => {})))
  const logCalls = (calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>) => {
    for (const c of calls) console.log(`  call ${c.what} → ${JSON.stringify(c.result)}`)
  }

  /** Moves queued together (the lease gives those of one paddock and direction). */
  let ramp = CLICK_RAMP
  const runMoves = async (
    cmds: ReadonlyArray<LeasedCommand & { payload: MoveAsk & Record<string, unknown> }>
  ): Promise<Ran> => {
    const asks = cmds.map(({ payload: p }) => ({
      uuid: p.uuid,
      destination: p.destination,
      ...(typeof p.from === 'number' ? { from: p.from } : {})
    }))
    const label = (i: number) =>
      `move #${cmds[i]!.id} ${asks[i]!.uuid.slice(0, 8)} → ${asks[i]!.destination || 'stable'}`
    const begun = Date.now()
    let failed = 0
    try {
      const run = await moveRides(client, asks, { dryRun, ramp, stopped: () => stopping })
      ramp = run.ramp
      for (const [i, out] of run.outcomes.entries()) {
        logCalls(out.calls)
        if (out.unsent) {
          await giveBack([cmds[i]!], 'companion stopping')
          continue
        }
        if (out.ok)
          console.log(
            `${out.already || dryRun ? '·' : '✓'} ${label(i)}${out.already ? ' already so' : dryRun ? ' dry run' : ''}`
          )
        else console.warn(`✗ ${label(i)}: ${out.error}`)
        if (!out.ok) failed++
        await backend.ack(cmds[i]!.id, out.ok, out.error).catch(() => {})
      }
      const opened = run.opened.map(
        (o) => ` · enclos ${o.paddock} opened in ${o.ms} ms (${o.seen ? 'list seen' : 'full wait'})`
      )
      console.log(
        `⇄ ${asks.length} move(s) ${asks[0]!.destination ? `into enclos ${asks[0]!.destination}` : `out of enclos ${asks[0]!.from ?? '?'}`}` +
          ` in ${Date.now() - begun} ms · clicks ${run.groups.join('+') || 'none'} · ${failed} failed · next group ${ramp.size}${opened.join('')}`
      )
    } catch (err) {
      // The bridge, not these mounts: whatever was clicked shows in the next read, and the backend
      // plans on that.
      console.warn(`✗ ${asks.length} move(s) from ${label(0)}: ${(err as Error).message}`)
      await giveBack(cmds, (err as Error).message)
      failed = asks.length
    }
    return failed ? 'failed' : 'done'
  }

  /** Crosses, or clonings, queued together. */
  const runLab = async (
    cmds: ReadonlyArray<
      LeasedCommand & { payload: { a: string; b: string } & Record<string, unknown> }
    >
  ): Promise<Ran> => {
    const breed = cmds[0]!.kind === 'breed'
    const askedSex = (c: LeasedCommand) =>
      c.payload.sex === 'M' || c.payload.sex === 'F' ? c.payload.sex : undefined
    const label = (c: (typeof cmds)[number]) => {
      const sex = askedSex(c)
      return `${c.kind} #${c.id} ${c.payload.a.slice(0, 8)} × ${c.payload.b.slice(0, 8)}${sex ? ` (♂♀ ${sex})` : ''}`
    }
    if (dryRun) {
      for (const c of cmds) {
        console.log(`· ${label(c)} dry run`)
        await backend.ack(c.id, true).catch(() => {})
      }
      return 'done'
    }
    /** What a cross gave, for its ack. The children are the ones the game showed after it alone. */
    const born = (c: LeasedCommand, children: ReadonlyArray<Child>, makina: unknown) => {
      const asked = askedSex(c)
      return {
        children: children.map((x) => x.uuid),
        ...(asked ? { asked } : {}),
        ...(asked || makina !== undefined ? { makina: makina ?? null } : {}),
        sexes: children.map((x) => x.sex)
      }
    }
    /** What a cloning left. The game keeps one ride under the same name and drops the other: the ack
     *  says which uuids are still listed and what the cloning window showed as the kept ride, so the
     *  backend keeps the right row (names do not tell them apart). */
    const cloned = (
      listed: ReadonlyArray<string>,
      uuids: ReadonlySet<string>,
      result?: CloneResult
    ) => ({
      listed,
      ...(result ? { result } : {}),
      // The kept ride, when the read agrees with the window: the window's uuid is still listed.
      ...(result && uuids.has(result.uuid) ? { kept: result.uuid } : {})
    })
    const begun = Date.now()
    let at = begun
    let made = 0
    /** Shared by both kinds: log and ack one end. `report`: what was seen; `watch`: how a later read
     *  shows the outcome of a pair whose Validate went out without one. */
    const settleEnd = async (
      c: (typeof cmds)[number],
      end: CrossEnd | CloneEnd,
      report: unknown,
      watch: (state: ReadState) => unknown
    ): Promise<boolean> => {
      logCalls(end.calls)
      if ('result' in end && end.result)
        console.log(`  ${breed ? 'mating' : 'cloning'} result: ${JSON.stringify(end.result)}`)
      if (end.prepared !== undefined) console.log(`  makina: ${JSON.stringify(end.prepared)}`)
      const took = `${Date.now() - at} ms`
      at = Date.now()
      switch (end.state) {
        case 'landed':
          made++
          console.log(`✓ ${label(c)} in ${took} ${JSON.stringify(report)}`)
          await backend.ack(c.id, true, undefined, report).catch(() => {})
          return !(breed && wrongSex(report as Parameters<typeof wrongSex>[0]))
        case 'failed':
          console.warn(`✗ ${label(c)}: ${end.error}`)
          await backend.ack(c.id, false, end.error).catch(() => {})
          return false
        case 'unsure':
          // Sent, with no answer: never again by itself. The next reads tell what came of it.
          console.warn(`→ ${label(c)}: ${end.error}, waiting for a read that shows it`)
          inFlight = {
            cmd: c,
            label: label(c),
            observed: (state) => watch(state) !== undefined,
            report: watch,
            deadline: Date.now() + verifyMs
          }
          return false
        case 'unsent':
          await giveBack(
            [c],
            stopping ? 'companion stopping' : 'the one before it did not go through'
          )
          return false
      }
    }
    const opts = { keepTab: keepLabTab, stopped: () => stopping }
    const heard = new Set<number>()
    try {
      if (breed)
        await breedPairs(
          client,
          cmds.map((c) => {
            const sex = askedSex(c)
            // The backend's ranking of this cross for the Optimakina stock; a backend that sends
            // none (older) gets one tried on every cross, as before.
            const ask = parseOptimakinaAsk(c.payload.optimakina)
            return {
              a: c.payload.a,
              b: c.payload.b,
              optimakina: optimakina && ask !== false ? (ask ?? true) : false,
              ...(sex ? { sex } : {}),
              ...(typeof c.payload.targetGen === 'number' ? { targetGen: c.payload.targetGen } : {})
            }
          }),
          (i, end) => {
            heard.add(i)
            const report =
              end.state === 'landed' ? born(cmds[i]!, end.seen, end.prepared) : undefined
            return settleEnd(cmds[i]!, end, report, (state) => {
              if (end.state !== 'unsure') return undefined
              // Stable only: a survey also lists the closed paddocks' rides, which `known` never had.
              const stable = new Map(
                state.rides.filter((r) => r.location.kind === 'stable').map((r) => [r.uuid, r.sex])
              )
              const children = childrenOf([...stable.keys()], end.known, end.result)
              return (
                children &&
                born(
                  cmds[i]!,
                  children.map((uuid) => ({ uuid, sex: stable.get(uuid)! })),
                  end.prepared
                )
              )
            })
          },
          opts
        )
      else
        await clonePairs(
          client,
          cmds.map((c) => ({ a: c.payload.a, b: c.payload.b })),
          (i, end) => {
            heard.add(i)
            const { a, b } = cmds[i]!.payload
            const report =
              end.state === 'landed'
                ? cloned(end.seen.listed, new Set(end.result ? [end.result.uuid] : []), end.result)
                : undefined
            return settleEnd(cmds[i]!, end, report, (state) => {
              if (end.state !== 'unsure') return undefined
              const uuids = new Set(state.rides.map((r) => r.uuid))
              const listed = [a, b].filter((u) => uuids.has(u))
              return listed.length < 2 ? cloned(listed, uuids, end.result) : undefined
            })
          },
          opts
        )
    } catch (err) {
      // Not one of the pairs: the window or the bridge itself, before or after them.
      console.warn(`✗ ${breed ? 'breeding' : 'cloning'} session: ${(err as Error).message}`)
    }
    await giveBack(
      cmds.filter((_, i) => !heard.has(i)),
      'the session ended before it'
    )
    console.log(
      `⚭ ${made} of ${cmds.length} ${breed ? 'cross(es)' : 'cloning(s)'} in ${Date.now() - begun} ms${keepLabTab ? ' (tab kept open)' : ''}`
    )
    return made === cmds.length ? 'done' : 'failed'
  }

  /** A bar change or a rename. */
  const runOne = async (cmd: LeasedCommand): Promise<Ran> => {
    const job = plan(cmd)
    if (!job) {
      console.warn(`✗ ${cmd.kind} #${cmd.id}: not supported by the bridge transport`)
      await backend.ack(cmd.id, false, 'not supported by the bridge transport').catch(() => {})
      return 'failed'
    }
    const out = await job.run().catch((err: Error) => ({
      ok: false as const,
      already: false,
      error: err.message,
      calls: []
    }))
    logCalls(out.calls)
    if (!out.ok) {
      console.warn(`✗ ${job.label}: ${out.error}`)
      await backend.ack(cmd.id, false, out.error).catch(() => {})
      return 'failed'
    }
    if (job.proven || out.already || dryRun) {
      console.log(
        `${out.already || dryRun ? '·' : '✓'} ${job.label}${out.already ? ' already so' : dryRun ? ' dry run' : ''}`
      )
      await backend.ack(cmd.id, true).catch(() => {})
    } else {
      console.log(`→ ${job.label}`)
      inFlight = { cmd, label: job.label, observed: job.observed, deadline: Date.now() + verifyMs }
    }
    return 'done'
  }

  const isMove = (
    c: LeasedCommand
  ): c is LeasedCommand & { payload: MoveAsk & Record<string, unknown> } =>
    c.kind === 'move' &&
    typeof c.payload.uuid === 'string' &&
    typeof c.payload.destination === 'number'
  const isLab = (
    c: LeasedCommand
  ): c is LeasedCommand & { payload: { a: string; b: string } & Record<string, unknown> } =>
    (c.kind === 'breed' || c.kind === 'clone') &&
    typeof c.payload.a === 'string' &&
    typeof c.payload.b === 'string'

  /** Run the next queued job. 'idle': nothing to run, or one still waits for a read. */
  const act = async (): Promise<Ran> => {
    if (!execute || inFlight || keep?.dead || restock?.unfinished()) return 'idle'
    const cmds = await backend.lease(JOB_MAX)
    if (!cmds.length) return 'idle'
    if (!(await alive())) {
      for (const c of cmds) await backend.ack(c.id, false, 'keep-alive unavailable').catch(() => {})
      return 'failed'
    }
    try {
      if (cmds.every(isMove)) return await runMoves(cmds)
      if (cmds.every(isLab) && cmds.every((c) => c.kind === cmds[0]!.kind))
        return await runLab(cmds)
      // An older backend leases without regard to jobs: the rest is planned again.
      await giveBack(cmds.slice(1), 'leased with another action')
      return await runOne(cmds[0]!)
    } finally {
      lastCall = Date.now()
    }
  }

  // Jobs run back to back between two reads: one action per 5 s read made a wave's 50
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
    return (
      execute &&
      !dryRun &&
      !inFlight &&
      !keep?.dead &&
      !restock?.unfinished() &&
      Date.now() - lastPlayerSwitch >= 30_000
    )
  }
  // While the backend runs a raising wave, every paddock is read every 30 s: the engine decides
  // on observed stats only, so the enclos must stay close to real time.
  const WAVE_SURVEY_MS = 30_000
  let waveRunning = false
  const surveyEvery = () =>
    waveRunning ? Math.min(surveyMs || WAVE_SURVEY_MS, WAVE_SURVEY_MS) : surveyMs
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
  const sayLacking = () => {
    const byBar = new Map<string, number[]>()
    for (const [paddock, bars] of [...lacking].sort(([a], [b]) => a - b))
      for (const b of bars) byBar.set(b, [...(byBar.get(b) ?? []), paddock])
    const list = [...byBar].map(([bar, ps]) => `${bar} (enclos ${ps.join(', ')})`).join(' · ')
    return notice('extracts', list ? `Extraits manquants, jauges ralenties : ${list}` : null)
  }
  const refuelDue = (state: ReadState): number | undefined => {
    if (!execute || !refuel || dryRun || inFlight || keep?.dead) return undefined
    if (restock?.unfinished()) return undefined
    const seen = [...(state.surveyed ?? []), ...(state.openPaddock ? [state.openPaddock] : [])]
    const low = seen.find(
      (p) =>
        (refuelRest.get(p.index) ?? 0) <= Date.now() &&
        p.bars.some((b) => b.value <= stepOf(fuelSteps, b.kind).at)
    )
    return low?.index
  }
  /** How long the paddock rests, once filled as far as the stock goes; undefined: to be tried again. */
  const runRefuel = async (
    paddock: number,
    also: ReadonlyArray<number> = []
  ): Promise<number | undefined> => {
    if (!(await alive())) return undefined
    const out = await refuelPaddock(client, paddock, { steps: fuelSteps, also })
    lastCall = Date.now()
    const shortBars = Object.entries(out.short)
    const outOfFuel = !!out.unreadable && !!(await restock?.outOfFuel().catch(() => false))
    if (shortBars.length || outOfFuel) restock?.want()
    if (out.ok) {
      if (shortBars.length)
        lacking.set(
          paddock,
          shortBars.map(([k]) => BAR_NAMES[Number(k)] ?? k)
        )
      else lacking.delete(paddock)
      await sayLacking()
    }
    const restMin = out.unreadable ? 3 : shortBars.length ? 60 : !out.ok ? 1 : 10
    refuelRest.set(paddock, Date.now() + restMin * 60_000)
    if (!out.ok) {
      const before = out.before ? ` · bars before ${JSON.stringify(out.before)}` : ''
      console.warn(`✗ refuel enclos ${paddock}: ${out.error}${before} · retry in ${restMin} min`)
      for (const c of out.calls.slice(-6))
        console.warn(`  call ${c.what} → ${JSON.stringify(c.result)}`)
      return outOfFuel ? 60 * 60_000 : undefined
    }
    const filled = out.filled.map((f) => `bar ${f.kind} ${f.from}→${f.to}`).join(', ')
    console.log(
      `⛽ refuel enclos ${paddock}: ${filled || 'nothing to fill'}` +
        (shortBars.length
          ? ` · short of extracts: ${shortBars.map(([k, n]) => `bar ${k} −${n}`).join(', ')}`
          : '')
    )
    return restMin * 60_000
  }

  const pause =
    pauseFile && execute && !dryRun
      ? createPause({
          file: pauseFile,
          steps: fuelSteps,
          ...(refuel ? { fill: runRefuel } : {}),
          tripSoon: () => restocking && !!restock?.dueWithin(TRIP_SOON_MS),
          busy: () => worldNow().busy(),
          now: Date.now,
          log: tripLog
        })
      : undefined
  const pausing = flag('pause')
  /** A date left by the pause that is over, or by a companion before this one. */
  let mayBeBack = true
  /** When the date was written: the desktop app closes the game within seconds. */
  let leftAt: number | undefined
  const LEAVE_MS = 2 * 60_000
  /** The game was not closed: the player is at it. */
  let nextLeave = 0
  const LEAVE_AGAIN_MS = 10 * 60_000

  const runTrip = async () => {
    const out = await restock!.trip()
    lastCall = Date.now()
    if (out.bought.length || out.crafted.length) {
      refuelRest.clear()
      pause?.forget()
    }
  }

  // One line per read made 5 MB of log a day: say it when it changes, and every 10 min.
  let lastReadLine = ''
  let lastReadLogged = 0

  /**
   * The client keeps the enclos it last showed in memory, and has one from the login on: read with
   * the window closed, they pass for the herd as it is now. A window that cannot be looked at does
   * not stop the reads.
   */
  const windowShut = async () =>
    execute &&
    !dryRun &&
    (await worldNow()
      .paddocksOpen()
      .then(
        (open) => !open,
        () => false
      ))
  let shut = false

  /** One read and what follows from it. Returns how long to wait before the next. */
  const tick = async (): Promise<number> => {
    const begun = Date.now()
    try {
      if (leftAt !== undefined) {
        if (!(await bridgeUp())) {
          bridgeLost = true
          console.log('pause: the game is closed')
        } else if (begun - leftAt < LEAVE_MS) return 1000
        else {
          console.log('pause: the game was not closed, going on')
          await pause?.cancel()
          nextLeave = begun + LEAVE_AGAIN_MS
        }
        leftAt = undefined
      }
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
        lastKeep = 0
        keepWarned = false
        await notice('keep-alive', null)
        restock?.reset()
        pricesTried = 0
        refuelRest.clear() // attempts made on the old process prove nothing about this one
        pause?.forget()
        mayBeBack = true
        inFlight = null
        bridgeLost = false
        if (execute) expireFor = 'bridge lost and back'
      }
      if (!(await queueIsFresh())) return 1000
      // Before any read: the breeding window is closed when a trip was cut.
      if (restock?.recoverDue() && !stopping) {
        await restock.recover()
        lastCall = Date.now()
      }
      // A trip cut by the freeze comes first: it ends with the window open.
      if (reopen && !restock?.unfinished() && !stopping && !(await reopen.run())) return everyMs
      if (!inFlight && (await windowShut())) {
        if (!shut) console.log('the breeding window is closed: nothing is read')
        shut = true
        return everyMs
      }
      shut = false
      let state = await readBridgeState(client)
      const readMs = Date.now() - begun
      if (lastTickError) console.log('bridge reads back')
      lastTickError = ''
      if (reopen && Date.now() - seenOpenAt >= SEEN_OPEN_MS) {
        seenOpenAt = Date.now()
        await reopen.seenOpen()
      }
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
      restock?.observe([
        ...(state.surveyed ?? []),
        ...(state.openPaddock ? [state.openPaddock] : [])
      ])
      const res = await backend.bridge(species, state)
      // Only now: with the file gone, the engine takes an old last read for a game that is lost.
      if (mayBeBack) mayBeBack = (await pause?.back()) === false
      // Also once at the start: the settings may have changed, and the preview with them.
      if (res.prices || !pricesTried) await sendPrices()
      if (res.restock) {
        tripLog(`supply: trip asked by the player${restocking ? '' : ', but restocking is off'}`)
        if (restocking) restock?.askNow()
      }
      if (!!res.pipeline !== waveRunning) {
        waveRunning = !!res.pipeline
        console.log(
          waveRunning ? '  raising wave running: surveying every 30 s' : '  raising wave over'
        )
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
      const ran = surveyDue(execute && !dryRun && Date.now() - lastPlayerSwitch >= 30_000)
        ? false
        : await drain()
      const low = refuelDue(state)
      if (low !== undefined && !stopping) await runRefuel(low)
      else if (
        restocking &&
        calm &&
        !ran &&
        !inFlight &&
        !keep?.dead &&
        !stopping &&
        restock?.due()
      )
        await runTrip()
      else if (
        !mayBeBack &&
        begun >= nextLeave &&
        pausing &&
        pause &&
        res.idle &&
        state.surveyed &&
        calm &&
        !ran &&
        !stopping
      ) {
        if (await pause.run(state, res.idle)) leftAt = Date.now()
      }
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
