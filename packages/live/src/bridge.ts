// Bridge reader — read-only. Talks to the in-process module (packages/bridge) over its line-JSON door
// on 127.0.0.1:47777 and flattens the client's own breeding objects into a BridgeState. Only
// `objdump` is used here: no `call`, nothing that can change the game.
//
// The client is IL2CPP with obfuscated member names. Every obfuscated name lives in LAYOUT below;
// a client update that renames them makes `readBridgeState` throw a "layout changed" error instead of
// returning half-true state. Field meanings were established on 2026-12-14 (HANDOFF_NATIVE.md §4b).

import net from 'node:net'
import {
  type BridgeOpenPaddock,
  type BridgeRide,
  type BridgeState,
  barOfAction,
  type Extract,
  type FuelKey,
  type FuelSteps,
  type OptimakinaAsk,
  optimakinaStacks,
  planRefuel
} from '@dd/core'

export const LAYOUT = {
  paddockUi: 'Core.UILogic.Breeding.PaddockUi',
  ui: {
    stable: 'm_stable', // BreedingLine — rides in the stable (mh)
    paddock: 'paddock', // BreedingLine — rides in the OPEN paddock (verified 2026-12-14)
    info: 'm_paddockInfo', // PaddockInfo of the paddock the client holds details for
    tabs: 'paddockTabs', // Dictionary<int, bool>: paddock index → unlocked
    service: 'm_breedingService' // ffy
  },
  line: { list: '<initialList>k__BackingField' },
  info: { rides: 'rides', gauges: 'gaugesValues', active: 'activeGauges' },
  // What opens the rename window: handler service, method(request); request ctor
  // (rideId, name, BreedingLineType). See openRenameWindow.
  // 2026-12-15 client: handler ghd.bfgc(cep) (was gjw.blik(cfi)). Found by scanning the code for
  // calls to PaddockGaugeFillUi.Init: ghd registers bffz/bfga/bfgb/bfgc on the message bus.
  renameOpen: { service: 'ghd', handler: 'bfgc', event: 'cep' },
  // Filling bars with extracts (2026-12-15, see fillPaddock). The breeding window's inventory panel
  // is the StorageUI whose owner is the live BreedingUi; its list holds `me` entries (stack quantity
  // at +0x48, item data at +0x60 whose uid is at +0x14 — what PaddockGaugeFillUi.Init reads).
  fill: {
    breedingUi: 'Core.UILogic.Breeding.BreedingUi',
    storage: 'Core.UILogic.Inventory.Uis.StorageUI',
    owner: 'm_owner',
    items: 'm_itemsInventoryItems', // List<lz>
    entry: 'mc', // was me before the 2026-12-15 client update
    qty: 'blkk',
    data: 'blko', // mb: uid bliu, template blji (ItemData: id, typeId), effects bljh
    ref: '<blkl>k__BackingField',
    uid: 'bliu',
    template: 'blji',
    effects: 'bljh',
    extractType: 326,
    /** The character's bag: slot number → slot, whose item is an `entry`. */
    bag: {
      service: 'fek',
      inventory: '<cazu>k__BackingField',
      content: '<content>k__BackingField',
      item: 'item'
    },
    request: 'cdw', // .ctor(List<lz> items, StorageUI, PaddockUi) — was cep
    service: 'ghd', // was gjw
    opener: 'bfgb', // ghd.bfgb(cdw) — shows the fill window with those items at their quantity (was blij)
    window: 'Core.UILogic.Breeding.PaddockGaugeFillUi',
    results: 'm_currentConsumptionResultById'
  },
  service: {
    openPaddock: '<cavs>k__BackingField', // index of the open paddock (was <dvbo> before the 2026-12-15 client update)
    counts: '<cavr>k__BackingField' // Dictionary<int,int> paddock → mounts (was <dvbn>)
  },
  ride: {
    uuid: 'bllk',
    colourId: 'blll',
    name: 'bllp',
    family: 'bllq',
    level: 'bllr',
    sex: 'blls', // enum n: 0 = male, 1 = female
    xp: 'bllt',
    line: 'bllu', // BreedingLineType: 0 = Stable, 1 = Paddock
    parentA: 'bllv',
    parentB: 'bllw',
    fertile: 'bllx', // false = stérile
    serenity: 'bllz',
    gauges: 'blma' // Dictionary<l, int>: protocol gauge kind → value
  }
} as const

type Json = Record<string, unknown>

export interface BridgeClientOptions {
  readonly host?: string
  readonly port?: number
  readonly timeoutMs?: number
}

/** Objects per batch: keeps each answer to a few hundred kB. */
const BATCH = 100

export const createBridgeClient = (opts: BridgeClientOptions = {}) => {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? (Number(process.env.DD_BRIDGE_PORT) || 47777)
  const timeoutMs = opts.timeoutMs ?? 20000

  // Connections are kept and reused: the server answers any number of lines per connection, one at
  // a time. A socket per call, closed by us, left thousands of TIME_WAIT entries on our ephemeral
  // ports until connect failed with EADDRINUSE. A busy socket means a new one (calls may overlap);
  // a socket that timed out or errored is destroyed, so a late answer can never be read as the
  // answer to the next call.
  interface Conn {
    readonly socket: net.Socket
    buf: string
    settle: ((err: Error | null, line?: string) => void) | null
  }
  const idle: Conn[] = []
  const MAX_IDLE = 4

  const open = (): Promise<Conn> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, host)
      const conn: Conn = { socket, buf: '', settle: null }
      socket.setEncoding('utf8')
      socket.setNoDelay(true)
      const fail = (err: Error) => {
        const i = idle.indexOf(conn)
        if (i >= 0) idle.splice(i, 1)
        socket.destroy()
        const settle = conn.settle
        conn.settle = null
        settle?.(err)
      }
      socket.once('connect', () => {
        socket.off('error', reject)
        socket.on('error', fail)
        socket.on('close', () => fail(new Error('bridge connection closed')))
        resolve(conn)
      })
      socket.once('error', reject)
      socket.on('data', (d: string) => {
        conn.buf += d
        const nl = conn.buf.indexOf('\n')
        if (nl < 0) return
        const line = conn.buf.slice(0, nl)
        conn.buf = conn.buf.slice(nl + 1)
        const settle = conn.settle
        conn.settle = null
        settle?.(null, line)
      })
    })

  const rpc = async (cmd: Json): Promise<Json> => {
    const conn = idle.pop() ?? (await open())
    conn.socket.ref()
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.settle = null
        conn.socket.destroy()
        reject(new Error(`bridge timeout on ${String(cmd.cmd)}`))
      }, timeoutMs)
      conn.settle = (err, l) => {
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(l ?? '')
      }
      conn.socket.write(`${JSON.stringify(cmd)}\n`)
    })
    if (!conn.socket.destroyed && idle.length < MAX_IDLE) {
      conn.socket.unref() // an idle connection never keeps a one-shot script alive
      idle.push(conn)
    } else conn.socket.destroy()
    return JSON.parse(line) as Json
  }

  /** objdump one object (by class or address) and return its root, or throw. */
  const dump = async (
    target: { klass: string } | { addr: string },
    depth: number,
    maxItems = 300
  ) => {
    const res = await rpc({ cmd: 'objdump', ...target, depth, maxItems })
    if (res.ok !== true) throw new Error(`objdump failed: ${JSON.stringify(res).slice(0, 200)}`)
    const root = (Array.isArray(res.objects) ? res.objects[0] : res) as Json | undefined
    if (!root) throw new Error(`objdump returned nothing for ${JSON.stringify(target)}`)
    return root
  }

  /**
   * Many objects in as few round trips as the bridge allows: `batch` where it has it (a herd read
   * goes from about 270 calls to about 10), else one objdump each. In the order asked; throws when
   * one of them cannot be read, like `dump`.
   */
  let batches = true
  const dumpMany = async (
    addrs: ReadonlyArray<string>,
    depth: number,
    maxItems = 300
  ): Promise<Json[]> => {
    const out: Json[] = []
    const one = (addr: string) => ({ cmd: 'objdump', addr, depth, maxItems })
    for (let i = 0; i < addrs.length && batches; i += BATCH) {
      const part = addrs.slice(i, i + BATCH)
      const res = await rpc({ cmd: 'batch', cmds: part.map(one) })
      if (res.ok !== true) {
        // A bridge from before `batch`, still in a running game: it stays until the game restarts.
        if (!String(res.error).startsWith('unknown cmd'))
          throw new Error(`batch failed: ${String(res.error)}`)
        batches = false
        break
      }
      for (const [k, r] of (res.results as Json[]).entries()) {
        const root =
          r.ok === true && Array.isArray(r.objects) ? (r.objects[0] as Json | undefined) : undefined
        if (!root) throw new Error(`objdump ${part[k]} failed: ${JSON.stringify(r).slice(0, 200)}`)
        out.push(root)
      }
    }
    while (out.length < addrs.length)
      out.push(await dump({ addr: addrs[out.length]! }, depth, maxItems))
    return out
  }

  /**
   * The live instance of a Unity UI class. Closing and reopening a window leaves the old C# object
   * behind (seen 2026-12-14: two PaddockUi, the stale one answering calls made without `this`, so
   * "disable gauge" came out as "enable"). A destroyed UnityEngine.Object has its native pointer
   * (m_CachedPtr, +0x10) zeroed; the live one does not. Cached, re-checked with one read each use.
   */
  const live = new Map<string, string>()
  const nativeOf = async (addr: string) => {
    const r = await rpc({
      cmd: 'readmem',
      addr: `0x${(BigInt(addr) + 0x10n).toString(16)}`,
      len: 8
    })
    return typeof r.hex === 'string' && /[1-9a-f]/i.test(r.hex)
  }
  const liveInstance = async (klass: string): Promise<string> => {
    const cached = live.get(klass)
    if (cached && (await nativeOf(cached))) return cached
    const res = await rpc({ cmd: 'objdump', klass, depth: 0, maxInstances: 16, maxItems: 1 })
    const addrs = (Array.isArray(res.objects) ? res.objects : [])
      .map((o) =>
        typeof o === 'object' && o ? ((o as Json).$addr as string | undefined) : undefined
      )
      .filter((a): a is string => !!a)
    for (const a of addrs)
      if (await nativeOf(a)) {
        live.set(klass, a)
        return a
      }
    throw new Error(`no live ${klass} (open that window in the game)`)
  }

  return { rpc, dump, dumpMany, liveInstance, ping: () => rpc({ cmd: 'ping' }) }
}

export type BridgeClient = ReturnType<typeof createBridgeClient>

// ── helpers over objdump's JSON shape ───────────────────────────────────────

const addrOf = (v: unknown): string | undefined => {
  const o = v as Json | null | undefined
  return (o?.$addr as string | undefined) ?? (o?.$ref as string | undefined)
}
const enumV = (v: unknown): number | undefined =>
  typeof v === 'number' ? v : ((v as Json | null)?.v as number | undefined)

/** Live entries of a dumped Dictionary (.NET keeps freed slots with next < -1). */
const dictEntries = (d: unknown): Array<{ key: unknown; value: unknown }> => {
  const o = d as Json | null
  const count = (o?._count as number | undefined) ?? 0
  const items = ((o?._entries as Json | null)?.items as Json[] | undefined) ?? []
  return items
    .slice(0, count)
    .filter((e) => e && typeof e.next === 'number' && (e.next as number) >= -1)
    .map((e) => ({ key: e.key, value: e.value }))
}
const listItems = (l: unknown): unknown[] => {
  const o = l as Json | null
  const size = (o?._size as number | undefined) ?? 0
  return (((o?._items as Json | null)?.items as unknown[] | undefined) ?? []).slice(0, size)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const layoutChanged = (what: string) =>
  new Error(`bridge layout changed: ${what} — update LAYOUT in packages/live/src/bridge.ts`)

/** Ride objects with their gauges, read together. */
const readRides = async (
  client: BridgeClient,
  addrs: ReadonlyArray<string>,
  toRide: (o: Json, gauges: Json | undefined) => BridgeRide
): Promise<BridgeRide[]> => {
  const objects = await client.dumpMany(addrs, 1)
  const gaugesAt = objects.map((o) => addrOf(o[LAYOUT.ride.gauges]))
  const known = gaugesAt.filter((a): a is string => !!a)
  const dumps = await client.dumpMany(known, 3)
  const byAddr = new Map(known.map((a, i) => [a, dumps[i]!]))
  return objects.map((o, i) => toRide(o, gaugesAt[i] ? byAddr.get(gaugesAt[i]!) : undefined))
}

const rideFrom = (
  o: Json,
  gaugesObj: Json | undefined,
  inOpenPaddock: (uuid: string) => boolean,
  openIndex: number | undefined,
  listedInStable: boolean
): BridgeRide => {
  const F = LAYOUT.ride
  const uuid = o[F.uuid]
  if (typeof uuid !== 'string' || !UUID.test(uuid)) throw layoutChanged(`ride uuid (${F.uuid})`)
  if (typeof o[F.name] !== 'string' || typeof o[F.fertile] !== 'boolean')
    throw layoutChanged('ride name/fertile')
  const gauges = gaugesObj
    ? dictEntries(gaugesObj).map((e) => ({
        kind: enumV(e.key) ?? -1,
        value: Number(e.value) || 0
      }))
    : []
  const parents = [Number(o[F.parentA]) || 0, Number(o[F.parentB]) || 0]
  // Location = the list the client shows it in. Listed in both (one list is stale for a moment
  // after a paddock switch): the ride's own line flag decides, which the server's update sets.
  const inOpen = inOpenPaddock(uuid) && openIndex !== undefined
  const flag = enumV(o[F.line]) // 0 = stable, 1 = paddock
  const location: BridgeRide['location'] =
    inOpen && (!listedInStable || flag === 1)
      ? { kind: 'paddock', index: openIndex as number }
      : listedInStable
        ? { kind: 'stable' }
        : { kind: 'paddock' }
  return {
    uuid,
    name: o[F.name] as string,
    family: typeof o[F.family] === 'string' ? (o[F.family] as string) : '',
    sex: enumV(o[F.sex]) === 1 ? 'F' : 'M',
    level: Number(o[F.level]) || 0,
    xp: Number(o[F.xp]) || 0,
    serenity: Number(o[F.serenity]) || 0,
    colourId: Number(o[F.colourId]) || 0,
    parentColourIds: parents.every((p) => p === 0) ? [] : parents,
    gauges: gauges.filter((g) => g.kind >= 0),
    fertile: o[F.fertile] as boolean,
    location
  }
}

/**
 * Read the whole breeding picture once. Throws when the paddock UI object is absent (the client
 * only builds it once the breeding window has been opened this session) or the layout moved.
 */
/** Which paddock is open and which ride objects its list holds: read again after a whole read to
 *  tell whether the open paddock changed while the rides were being read. */
async function openFingerprint(client: BridgeClient): Promise<string> {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const serviceAddr = addrOf(ui[LAYOUT.ui.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const lineAddr = addrOf(ui[LAYOUT.ui.paddock])
  const line = lineAddr ? await client.dump({ addr: lineAddr }, 3) : undefined
  return `${String(service?.[LAYOUT.service.openPaddock])}|${listItems(line?.[LAYOUT.line.list]).map(addrOf).join(',')}`
}

/**
 * One read of the game, checked against a paddock switch in the middle of it (the player browsing
 * the enclos, or the client still swapping the list in): the open paddock and its list are read
 * again at the end, and a read where they changed is done again. Torn twice, the open paddock's
 * rides are left out (as if it were closed) rather than filed under the wrong enclos — a torn read
 * once filed enclos 2's ten mounts under enclos 3, and the wave then switched enclos 2's bars off.
 */
export async function readBridgeState(client: BridgeClient): Promise<BridgeState> {
  for (let attempt = 0; ; attempt++) {
    const read = await readBridgeStateOnce(client)
    if (read.fingerprint === (await openFingerprint(client))) return read.state
    if (attempt >= 1) {
      const open = new Set(read.openUuids)
      // A ride the stable line lists too is in the stable (its own line flag said so): kept.
      const rides = read.state.rides.filter(
        (r) => !(open.has(r.uuid) && r.location.kind === 'paddock')
      )
      return { ...read.state, rides, openPaddock: null }
    }
  }
}

async function readBridgeStateOnce(
  client: BridgeClient
): Promise<{ state: BridgeState; fingerprint: string; openUuids: string[] }> {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const U = LAYOUT.ui

  // Paddock tabs.
  const tabsAddr = addrOf(ui[U.tabs])
  const paddocks = tabsAddr
    ? dictEntries(await client.dump({ addr: tabsAddr }, 3))
        .map((e) => ({ index: Number(e.key), enabled: e.value === true }))
        .filter((p) => p.index > 0)
    : []

  // Open paddock: index from the service, details from PaddockInfo.
  const serviceAddr = addrOf(ui[U.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const rawOpen = Number(service?.[LAYOUT.service.openPaddock])
  const openIndex = Number.isInteger(rawOpen) && rawOpen > 0 ? rawOpen : undefined
  const countsAddr = addrOf(service?.[LAYOUT.service.counts])
  const paddockCounts = countsAddr
    ? dictEntries(await client.dump({ addr: countsAddr }, 3))
        .map((e) => ({ index: Number(e.key), count: Number(e.value) }))
        .filter((p) => Number.isInteger(p.index) && p.index > 0 && Number.isInteger(p.count))
    : undefined

  const infoAddr = addrOf(ui[U.info])
  const info = infoAddr ? await client.dump({ addr: infoAddr }, 4) : undefined
  const openUuids = new Map<string, string>() // uuid → object address
  // The open paddock's rides: its BreedingLine, where the client lists them. (PaddockInfo.rides
  // has always been empty; it is not read, so it can never contribute a stale entry.)
  const paddockLineAddr = addrOf(ui[U.paddock])
  const paddockLine = paddockLineAddr ? await client.dump({ addr: paddockLineAddr }, 3) : undefined
  const openRideRefs = listItems(paddockLine?.[LAYOUT.line.list])
  const fingerprint = `${String(service?.[LAYOUT.service.openPaddock])}|${openRideRefs.map(addrOf).join(',')}`
  const openAddrs = openRideRefs.map(addrOf).filter((a): a is string => !!a)
  for (const [i, ride] of (await client.dumpMany(openAddrs, 1)).entries()) {
    const uuid = ride[LAYOUT.ride.uuid]
    if (typeof uuid === 'string') openUuids.set(uuid, openAddrs[i]!)
  }
  const openPaddock = info && openIndex !== undefined ? paddockBars(openIndex, info) : null

  // Every ride.
  const stableAddr = addrOf(ui[U.stable])
  if (!stableAddr) throw layoutChanged(`${U.stable} missing on PaddockUi`)
  const line = await client.dump({ addr: stableAddr }, 3)
  const list = line[LAYOUT.line.list]
  if (!list) throw layoutChanged(`${LAYOUT.line.list} missing on BreedingLine`)
  const stableAddrs = listItems(list)
    .map(addrOf)
    .filter((a): a is string => !!a)
  const rides = await readRides(client, stableAddrs, (o, g) =>
    rideFrom(o, g, (u) => openUuids.has(u), openIndex, true)
  )
  // A ride listed only by the open paddock (not by the stable line) is still part of the herd.
  const seen = new Set(rides.map((r) => r.uuid))
  const openOnly = [...openUuids].filter(([uuid]) => !seen.has(uuid)).map(([, a]) => a)
  rides.push(
    ...(await readRides(client, openOnly, (o, g) => rideFrom(o, g, () => true, openIndex, false)))
  )

  return {
    state: {
      rides,
      openPaddock,
      paddocks,
      ...(paddockCounts ? { paddockCounts } : {}),
      readAt: Date.now()
    },
    fingerprint,
    openUuids: [...openUuids.keys()]
  }
}

// ── actions ─────────────────────────────────────────────────────────────────
// One action exists: move a ride between the stable and a paddock, through the client's own
// double-click handler (BreedingLine.OnDoubleClick(mj)) — exactly what a player's double-click
// does. Verified 2026-12-14 stable → paddock (HANDOFF_NATIVE.md §4c). The destination is the open
// paddock, so a move into another paddock first selects it (PaddockUi.OnPaddockSelected(int)) and
// re-reads the open index before doing anything else.

/** OnPaddockSelected takes the 0-based tab, not the paddock: tab 2 opened paddock 3, tab 0
 *  paddock 1 (verified 2026-12-14; the paddock list is loaded within 0.5 s). */
const tabOf = (paddock: number) => paddock - 1

/** The open paddock's bars from its PaddockInfo. Bridge bar kind = PaddockGauge enum − 1
 *  (BRIDGE_CALIBRATION); enum 0 is an unused slot. */
const paddockBars = (index: number, info: Json): BridgeOpenPaddock => ({
  index,
  bars: dictEntries(info[LAYOUT.info.gauges])
    .map((e) => ({ kind: (enumV(e.key) ?? 0) - 1, value: Number(e.value) || 0 }))
    .filter((b) => b.kind >= 0)
    .sort((a, b) => a.kind - b.kind),
  checked: listItems(info[LAYOUT.info.active])
    .map((v) => (enumV(v) ?? 0) - 1)
    .filter((k) => k >= 0)
})

/** The paddock the client has open, if any. */
const openIndexOf = async (client: BridgeClient): Promise<number | undefined> => {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const serviceAddr = addrOf(ui[LAYOUT.ui.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const open = Number(service?.[LAYOUT.service.openPaddock])
  return Number.isInteger(open) && open > 0 ? open : undefined
}

/** How long a paddock may take to open before it counts as not opening. */
const OPEN_WAIT_MS = 4000
/** How often the client is read while something is awaited. */
const POLL_MS = 100

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Read until `done`, for at most `ms`. Returns whether it came true. */
const until = async (ms: number, done: () => Promise<boolean>): Promise<boolean> => {
  for (const end = Date.now() + ms; ; await sleep(POLL_MS)) {
    if (await done()) return true
    if (Date.now() >= end) return false
  }
}

/** What the client holds of the open paddock, to tell its own list from the one before the switch. */
interface PaddockView {
  readonly open?: number
  readonly rides: ReadonlyArray<string>
  /** Rides the service counts in the paddock asked about. */
  readonly count?: number
  /** Address of the PaddockInfo the bars come from. */
  readonly info?: string
  readonly bars: string
}

const viewPaddock = async (client: BridgeClient, paddock: number): Promise<PaddockView> => {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const at = async (o: Json | undefined, field: string, depth: number) => {
    const addr = addrOf(o?.[field])
    return addr ? client.dump({ addr }, depth) : undefined
  }
  const service = await at(ui, LAYOUT.ui.service, 1)
  const counts = await at(service, LAYOUT.service.counts, 3)
  const line = await at(ui, LAYOUT.ui.paddock, 3)
  const info = await at(ui, LAYOUT.ui.info, 4)
  const open = Number(service?.[LAYOUT.service.openPaddock])
  const count = dictEntries(counts).find((e) => Number(e.key) === paddock)?.value
  const bars = info ? paddockBars(paddock, info) : undefined
  return {
    ...(Number.isInteger(open) && open > 0 ? { open } : {}),
    rides: listItems(line?.[LAYOUT.line.list])
      .map(addrOf)
      .filter((a): a is string => !!a),
    ...(typeof count === 'number' ? { count } : {}),
    ...(info ? { info: addrOf(ui[LAYOUT.ui.info])! } : {}),
    bars: bars?.bars.length ? JSON.stringify(bars) : ''
  }
}

export interface OpenedPaddock {
  readonly ok: boolean
  readonly result: Json
  readonly open?: number
  /** The client was seen to swap in this paddock's content; false: it was given `settleMs`. */
  readonly seen: boolean
  readonly ms: number
}

/**
 * Open a paddock and wait until the client has it open and loaded. The index moves first, the list
 * and the bars follow, so the index alone proves nothing: a read torn by a switch once filed rides
 * under the wrong enclos. It is taken as loaded early only when two reads in a row show a list made
 * of other ride objects than before the switch, as many as the service counts there, and (unless
 * only the rides matter, `rides`) bars from another PaddockInfo than before. Without that sign (an
 * empty paddock after an empty one, or a client that refills its objects in place) it is given
 * `settleMs` from the switch. (One look after a fixed 0.7–0.9 s gave up on 146 moves and bar
 * changes, and on 1550 surveys, by 2026-12-22.)
 */
export async function openPaddock(
  client: BridgeClient,
  paddock: number,
  opts: { settleMs?: number; waitMs?: number; rides?: boolean } = {}
): Promise<OpenedPaddock> {
  const settle = opts.settleMs ?? 800
  const before = await viewPaddock(client, paddock)
  const a = ACTIONS.selectPaddock
  const begun = Date.now()
  const result = await client.rpc({
    cmd: 'call',
    klass: a.klass,
    method: a.method,
    this: await client.liveInstance(LAYOUT.paddockUi),
    argc: 1,
    sig: a.sig,
    args: [tabOf(paddock)]
  })
  const done = (o: { ok: boolean; seen: boolean; open?: number }) => ({
    ...o,
    result,
    ms: Date.now() - begun
  })
  if (result.ok !== true) return done({ ok: false, seen: false })
  const loaded = (v: PaddockView) => {
    const otherInfo = !!v.info && v.info !== before.info && v.bars !== ''
    const otherRides = !v.rides.some((r) => before.rides.includes(r))
    const swapped = v.rides.length + before.rides.length > 0 ? otherRides : otherInfo
    return v.count === v.rides.length && swapped && (opts.rides === true || otherInfo)
  }
  let switchedAt: number | undefined
  let last = ''
  for (;;) {
    await sleep(Math.min(POLL_MS, settle))
    const v = await viewPaddock(client, paddock)
    if (v.open !== paddock) {
      if (Date.now() - begun >= (opts.waitMs ?? OPEN_WAIT_MS))
        return done({ ok: false, seen: false, ...(v.open ? { open: v.open } : {}) })
      switchedAt = undefined
      last = ''
      continue
    }
    switchedAt ??= Date.now()
    const now = JSON.stringify(v)
    if (loaded(v) && now === last) return done({ ok: true, seen: true, open: paddock })
    last = now
    if (Date.now() - switchedAt >= settle) return done({ ok: true, seen: false, open: paddock })
  }
}

/** Just the open paddock's bars — a handful of calls, against one per ride for a full read. */
export async function readOpenBars(client: BridgeClient): Promise<BridgeOpenPaddock | null> {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const serviceAddr = addrOf(ui[LAYOUT.ui.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const open = Number(service?.[LAYOUT.service.openPaddock])
  const infoAddr = addrOf(ui[LAYOUT.ui.info])
  if (!infoAddr || !Number.isInteger(open) || open <= 0) return null
  return paddockBars(open, await client.dump({ addr: infoAddr }, 4))
}

/**
 * Every other unlocked paddock's bars: open each in turn, read only its bars, reopen the paddock
 * that was open. Cheap enough to run every minute, so closed enclos stay in step; the full survey
 * (surveyPaddocks) also reads their mounts and runs less often.
 */
export async function surveyBars(
  client: BridgeClient,
  paddocks: ReadonlyArray<{ readonly index: number; readonly enabled: boolean }>,
  opts: { settleMs?: number } = {}
): Promise<{ readonly surveyed?: BridgeOpenPaddock[]; readonly error?: string }> {
  const first = await readOpenBars(client)
  const back = first?.index
  const select = (paddock: number) =>
    openPaddock(client, paddock, { settleMs: opts.settleMs ?? 700 })
  const surveyed: BridgeOpenPaddock[] = []
  let error: string | undefined
  for (const p of paddocks.filter((x) => x.enabled && x.index !== back)) {
    const opened = await select(p.index)
    if (!opened.ok) {
      error = `paddock ${p.index} did not open (open: ${opened.open})`
      break
    }
    const bars = await readOpenBars(client)
    if (bars?.index !== p.index) {
      error = `paddock ${p.index} did not open (open: ${bars?.index})`
      break
    }
    surveyed.push(bars)
  }
  if (back !== undefined) await select(back)
  if (error) return { error }
  if (back !== undefined && (await readOpenBars(client))?.index !== back)
    return { error: `paddock ${back} did not reopen` }
  return { surveyed }
}

export const ACTIONS = {
  doubleClick: { klass: 'Core.UILogic.Mount.BreedingLine', method: 'OnDoubleClick', sig: ['mh'] },
  selectPaddock: { klass: LAYOUT.paddockUi, method: 'OnPaddockSelected', sig: ['System.Int32'] },
  // Toggle one bar of the open paddock: the client looks the gauge up in PaddockInfo.activeGauges
  // and sends "enable" or "disable" to the server, whose reply updates that list (seen to take up
  // to ~10 s). Its only dereference is PaddockInfo, checked before calling. Verified 2026-12-14.
  // Rename, through the game's own rename window (one instance is kept alive): the 3-argument
  // Init points it at a ride (source line, uuid, current name), the 1-argument Init sets the new
  // text, Validate sends (source, uuid, text) to the server. Verified 2026-12-14 on a paddock ride.
  renameTarget: {
    klass: 'Core.UILogic.Breeding.RideRenameUi',
    method: 'Init',
    sig: ['Core.UILogic.Mount.BreedingLineType', 'System.String', 'System.String']
  },
  renameText: {
    klass: 'Core.UILogic.Breeding.RideRenameUi',
    method: 'Init',
    sig: ['System.String']
  },
  renameSend: {
    klass: 'Core.UILogic.Breeding.RideRenameUi',
    method: 'Validate',
    sig: [] as string[]
  },
  gaugeClick: {
    klass: LAYOUT.paddockUi,
    method: 'OnGaugeClicked',
    sig: ['Core.UILogic.Breeding.PaddockGauge']
  }
} as const

export interface RideWhere {
  readonly inStable: boolean
  readonly inOpenPaddock: boolean
  /** Index of the paddock the client has open, if any. */
  readonly openIndex?: number
}

export type MoveStep =
  | { readonly kind: 'done' }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'select'; readonly paddock: number }
  | { readonly kind: 'click'; readonly from: 'stable' | 'paddock' }

/**
 * The next single step towards `destination` (0 = stable, n = paddock n). Pure. A ride is only
 * visible in the stable or the open paddock, so: open the paddock it is in (`from`, the app's
 * word for where it was) when it cannot be seen, take it out to the stable when it sits in the
 * wrong paddock, open the destination, and double-click it in.
 */
export function planMove(where: RideWhere, destination: number, from?: number): MoveStep {
  const open = where.openIndex
  if (where.inOpenPaddock) {
    if (destination !== 0 && open === destination) return { kind: 'done' }
    return { kind: 'click', from: 'paddock' } // out to the stable, whatever comes next
  }
  if (where.inStable) {
    if (destination === 0) return { kind: 'done' }
    return open === destination
      ? { kind: 'click', from: 'stable' }
      : { kind: 'select', paddock: destination }
  }
  if (from !== undefined && from > 0 && from !== open) return { kind: 'select', paddock: from }
  return { kind: 'refuse', reason: 'not in the stable nor the open paddock' }
}

/** Where the rides asked about are, from one read of the client's two lists. */
interface Herd {
  /** Index of the paddock the client has open, if any. */
  readonly openIndex?: number
  readonly stableLine: string
  readonly paddockLine?: string
  /** Rides the open paddock's list holds. */
  readonly inPaddock: number
  readonly at: ReadonlyMap<string, { readonly line: 'stable' | 'paddock'; readonly addr: string }>
}

/** Ride object address → uuid, so finding a ride again costs a list read, not a read per ride.
 *  Always confirmed on the object before use: an address can be reused after a collection. */
const uuidAt = new Map<string, string>()

/** Find rides (by uuid) in the stable line and the open paddock's line. Listed in both (one list is
 *  stale for a moment), a ride counts as in the stable. */
export async function locate(client: BridgeClient, uuids: ReadonlyArray<string>): Promise<Herd> {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const stableLine = addrOf(ui[LAYOUT.ui.stable])
  if (!stableLine) throw layoutChanged(`${LAYOUT.ui.stable} missing on PaddockUi`)
  const paddockLine = addrOf(ui[LAYOUT.ui.paddock])
  const serviceAddr = addrOf(ui[LAYOUT.ui.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const rawOpen = Number(service?.[LAYOUT.service.openPaddock])

  const wanted = new Set(uuids)
  const at = new Map<string, { line: 'stable' | 'paddock'; addr: string }>()
  /** Read these ride objects, remember whose they are, and note the wanted ones. */
  const look = async (line: 'stable' | 'paddock', addrs: ReadonlyArray<string>) => {
    for (const [i, o] of (await client.dumpMany(addrs, 1)).entries()) {
      const u = o[LAYOUT.ride.uuid]
      if (typeof u === 'string') uuidAt.set(addrs[i]!, u)
      else uuidAt.delete(addrs[i]!)
      if (typeof u === 'string' && wanted.has(u) && !at.has(u)) at.set(u, { line, addr: addrs[i]! })
    }
  }
  const listed = async (lineAddr: string | undefined) =>
    lineAddr
      ? listItems((await client.dump({ addr: lineAddr }, 3))[LAYOUT.line.list])
          .map(addrOf)
          .filter((a): a is string => !!a)
      : []
  const lines = [
    { line: 'stable' as const, addrs: await listed(stableLine) },
    { line: 'paddock' as const, addrs: await listed(paddockLine) }
  ]
  const passedOver: Array<{ line: 'stable' | 'paddock'; addrs: string[] }> = []
  for (const { line, addrs } of lines) {
    const likely = addrs.filter((a) => !uuidAt.has(a) || wanted.has(uuidAt.get(a)!))
    const taken = new Set(likely)
    passedOver.push({ line, addrs: addrs.filter((a) => !taken.has(a)) })
    await look(line, likely)
  }
  // Not found: an address cached for another ride may hold this one now (objects are reused after a
  // collection — 2026-12-16, a ride in the open paddock was never found and its move failed until
  // restart). Read the cached ones again before giving up.
  for (const { line, addrs } of passedOver) if (at.size < wanted.size) await look(line, addrs)
  return {
    ...(Number.isInteger(rawOpen) && rawOpen > 0 ? { openIndex: rawOpen } : {}),
    stableLine,
    ...(paddockLine ? { paddockLine } : {}),
    inPaddock: lines[1]!.addrs.length,
    at
  }
}

export interface MoveOutcome {
  readonly ok: boolean
  /** True when the ride was already where it was asked to go: nothing was called. */
  readonly already?: boolean
  /** Given back untouched: the companion was asked to stop before its turn. */
  readonly unsent?: boolean
  readonly error?: string
  /** Every call made, in order, with its raw result — for the log. */
  readonly calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
}

export interface MoveAsk {
  readonly uuid: string
  /** 0 = stable, n = paddock n. */
  readonly destination: number
  /** The app's word for where the ride was, to open that paddock when it cannot be seen. */
  readonly from?: number
}

/**
 * How many double-clicks go out before the lists are checked. Whether the game takes them back to
 * back is not known (gauge clicks sent so failed on 2026-12-15), so it starts at two and doubles
 * after `need` groups that all landed. A miss goes back to one click at a time, and to a slower way
 * up, until a whole group at the cap lands.
 */
export interface ClickRamp {
  readonly size: number
  readonly need: number
  readonly landed: number
}
export const CLICK_RAMP: ClickRamp = { size: 2, need: 1, landed: 0 }
const CLICKS_MAX = 10
export const rampAfter = (r: ClickRamp, sent: number, missed: number): ClickRamp => {
  if (missed) return { size: 1, need: r.size > 1 ? Math.min(r.need * 5, 50) : r.need, landed: 0 }
  if (sent < r.size) return r // a short group says nothing about this size
  if (r.size === CLICKS_MAX) return { ...r, need: 1 }
  return r.landed + 1 >= r.need
    ? { size: Math.min(r.size * 2, CLICKS_MAX), need: r.need, landed: 0 }
    : { ...r, landed: r.landed + 1 }
}

export interface MovesDone {
  /** One per ask, in order. */
  readonly outcomes: ReadonlyArray<MoveOutcome>
  /** Clicks sent before each check. */
  readonly groups: ReadonlyArray<number>
  readonly opened: ReadonlyArray<{
    readonly paddock: number
    readonly ms: number
    readonly seen: boolean
  }>
  readonly ramp: ClickRamp
}

const PADDOCK_SLOTS = 10
/** How long a double-clicked ride may take to show on the other side before it counts as missed. */
const LAND_MS = 8000

/**
 * Carry out moves together: open a paddock once, click every ride that can go now, then read the
 * lists until all of them show on the other side. Each ride goes step by step (planMove), on what
 * the client shows after the last step, and is confirmed on its own.
 *
 * OnDoubleClick is a toggle, so a ride is clicked again only once its first click has had LAND_MS,
 * the lists were loaded again, and they still show it where it started; and only once.
 * Never passes null; the only object argument is a ride object just read from the client's list.
 */
export async function moveRides(
  client: BridgeClient,
  asks: ReadonlyArray<MoveAsk>,
  opts: {
    dryRun?: boolean
    settleMs?: number
    landMs?: number
    ramp?: ClickRamp
    /** Asked before every group of clicks: true sends no more. */
    stopped?: () => boolean
  } = {}
): Promise<MovesDone> {
  const settleMs = opts.settleMs ?? 800
  const landMs = opts.landMs ?? LAND_MS
  let ramp = opts.ramp ?? CLICK_RAMP
  const groups: number[] = []
  const opened: Array<{ paddock: number; ms: number; seen: boolean }> = []

  interface Moving {
    readonly ask: MoveAsk
    readonly calls: Array<{ what: string; result: unknown }>
    /** Paddocks opened for it: each one once. */
    readonly selected: Set<number>
    /** Clicks out of each list. */
    readonly clicks: { stable: number; paddock: number }
  }
  const todo = new Map<string, Moving>(
    asks.map((ask) => [
      ask.uuid,
      { ask, calls: [], selected: new Set(), clicks: { stable: 0, paddock: 0 } }
    ])
  )
  const outcomes = new Map<string, MoveOutcome>()
  const finish = (uuid: string, o: Omit<MoveOutcome, 'calls'>) => {
    outcomes.set(uuid, { ...o, calls: todo.get(uuid)!.calls })
    todo.delete(uuid)
  }
  /** Clicked into a paddock and never seen there: they may still land, so they hold their slot. */
  let adrift = 0
  /** Until then the open paddock's list may not be loaded yet, whatever it looked like. */
  let settledAt = 0
  const open = async (paddock: number) => {
    const r = await openPaddock(client, paddock, { settleMs, rides: true })
    opened.push({ paddock, ms: r.ms, seen: r.seen })
    settledAt = Date.now() - r.ms + settleMs
    return r
  }
  const find = () => locate(client, [...todo.keys()])

  let herd = await find()

  /** Double-click these rides out of `from`, and wait for each to show on the other side. */
  const clickAndWait = async (rides: ReadonlyArray<string>, from: 'stable' | 'paddock') => {
    const paddock = herd.openIndex
    if (paddock === undefined) {
      for (const uuid of rides)
        finish(uuid, { ok: false, error: 'the client says no paddock is open' })
      return
    }
    const line = (from === 'stable' ? herd.stableLine : herd.paddockLine)!
    const d = ACTIONS.doubleClick
    const sent: string[] = []
    for (const uuid of rides) {
      // The player browsing the enclos: a click would put the ride in the one just opened.
      if ((await openIndexOf(client)) !== paddock) break
      const m = todo.get(uuid)!
      const r = await client.rpc({
        cmd: 'call',
        klass: d.klass,
        method: d.method,
        this: line,
        argc: 1,
        sig: d.sig,
        args: [{ obj: herd.at.get(uuid)!.addr }]
      })
      m.clicks[from]++
      m.calls.push({ what: `${d.method}(${uuid.slice(0, 8)}) on ${from}`, result: r })
      if (r.ok === true) sent.push(uuid)
      else {
        if (from === 'stable') adrift++
        finish(uuid, { ok: false, error: 'double-click call failed' })
      }
    }
    if (!sent.length) {
      herd = await find()
      return
    }
    groups.push(sent.length)
    const other = from === 'stable' ? 'paddock' : 'stable'
    const missing = () => sent.filter((u) => herd.at.get(u)?.line !== other)
    const begun = Date.now()
    let deadline = begun + landMs
    let reloaded = false
    // Right after a paddock switch the client has been seen to drop a ride from one list without
    // adding it to the other until the lists reload: in neither for a while, open the paddock again.
    const reload = async () => {
      reloaded = true
      const at = Date.now()
      const r = await open(paddock)
      for (const u of missing())
        todo.get(u)!.calls.push({
          what: `open paddock ${paddock} again to reload the lists`,
          result: r.result
        })
      deadline += Date.now() - at
    }
    for (;;) {
      await sleep(POLL_MS)
      herd = await find().catch(() => herd) // a list changing under the read: the next one tells
      const late = missing()
      if (!late.length || Date.now() >= deadline) break
      if (
        !reloaded &&
        Date.now() - begun >= Math.min(3000, landMs / 2) &&
        late.some((u) => !herd.at.has(u))
      )
        await reload()
    }
    ramp = rampAfter(ramp, sent.length, missing().length)
    if (missing().length) {
      await reload()
      herd = await find()
    }
    for (const uuid of missing()) {
      const back = herd.at.get(uuid)?.line === from
      if (back && todo.get(uuid)!.clicks[from] < 2) continue // one more try, alone
      if (from === 'stable') adrift++
      finish(uuid, { ok: false, error: `double-clicked but never listed in the ${other}` })
    }
  }

  while (todo.size) {
    const ready = { stable: [] as string[], paddock: [] as string[] }
    const hidden: Array<{ uuid: string; paddock: number }> = []
    const lost: Array<{ uuid: string; reason: string }> = []
    for (const [uuid, m] of [...todo]) {
      const line = herd.at.get(uuid)?.line
      const where = {
        inStable: line === 'stable',
        inOpenPaddock: line === 'paddock',
        ...(herd.openIndex ? { openIndex: herd.openIndex } : {})
      }
      const step = planMove(where, m.ask.destination, m.ask.from)
      if (step.kind === 'done')
        finish(uuid, { ok: true, ...(m.calls.length ? {} : { already: true }) })
      else if (step.kind === 'refuse') lost.push({ uuid, reason: step.reason })
      else if (opts.dryRun) {
        m.calls.push({ what: `dry: next ${JSON.stringify(step)}`, result: null })
        finish(uuid, { ok: true })
      } else if (step.kind === 'click') ready[step.from].push(uuid)
      else hidden.push({ uuid, paddock: step.paddock })
    }
    if (lost.length) {
      // Not listed where it should be, in a paddock taken as loaded early: look once more when it
      // has had its full time.
      if (Date.now() < settledAt) {
        await sleep(settledAt - Date.now())
        settledAt = 0
        herd = await find()
        continue
      }
      for (const l of lost) finish(l.uuid, { ok: false, error: l.reason })
      continue
    }
    if (opts.stopped?.()) {
      for (const uuid of [...todo.keys()])
        finish(uuid, { ok: false, unsent: true, error: 'asked to stop' })
      break
    }
    // Out before in: it frees the slots.
    const from = ready.paddock.length ? 'paddock' : 'stable'
    if (ready[from].length) {
      const room = from === 'stable' ? PADDOCK_SLOTS - herd.inPaddock - adrift : ready[from].length
      if (room <= 0)
        for (const uuid of ready[from])
          finish(uuid, { ok: false, error: `paddock ${herd.openIndex} is full` })
      else await clickAndWait(ready[from].slice(0, Math.min(ramp.size, room)), from)
      continue
    }
    if (!hidden.length) continue
    const { paddock } = hidden[0]!
    const waiting = hidden.filter((h) => h.paddock === paddock).map((h) => h.uuid)
    const again = waiting.filter((u) => todo.get(u)!.selected.has(paddock))
    if (again.length) {
      for (const uuid of again)
        finish(uuid, { ok: false, error: `paddock ${paddock} already selected once` })
      continue
    }
    const r = await open(paddock)
    for (const uuid of waiting) {
      const m = todo.get(uuid)!
      m.selected.add(paddock)
      m.calls.push({ what: `open paddock ${paddock}`, result: r.result })
      if (!r.ok)
        finish(uuid, { ok: false, error: `paddock ${paddock} did not open (open: ${r.open})` })
    }
    adrift = 0
    herd = await find()
  }
  return { outcomes: asks.map((a) => outcomes.get(a.uuid)!), groups, opened, ramp }
}

// ── bars ─────────────────────────────────────────────────────────────────────

/** App bar → the client's PaddockGauge enum (= bridge bar kind + 1; measured, see
 *  BRIDGE_CALIBRATION). Enum 6 (Feeder, XP) has no app bar and is never touched. */
export const GAUGE_OF: Readonly<Record<FuelKey, number>> = {
  serenityMinus: 1,
  serenityPlus: 2,
  endurance: 3,
  maturite: 4,
  amour: 5,
  xp: 6 // Feeder
}

/** Gauge enums to click so that the app bars checked are exactly `want`. Pure. */
export function planFocus(
  checkedKinds: ReadonlyArray<number>,
  want: ReadonlyArray<FuelKey>
): number[] {
  const on = new Set(checkedKinds.map((k) => k + 1))
  const target = new Set(want.map((b) => GAUGE_OF[b]))
  return Object.values(GAUGE_OF)
    .filter((g) => on.has(g) !== target.has(g))
    .sort((a, b) => a - b)
}

/** Does a bridge read show exactly these app bars checked in `paddock`? Undefined when another
 *  paddock is open (the read cannot tell). */
export function focusIsAt(
  state: BridgeState,
  paddock: number,
  want: ReadonlyArray<FuelKey>
): boolean | undefined {
  if (state.openPaddock?.index !== paddock) return undefined
  return planFocus(state.openPaddock.checked, want).length === 0
}

/**
 * Make the paddock's checked bars match `want`: select the paddock if another is open, then click
 * each bar that differs, one at a time. Refuses when the paddock details are not loaded.
 */
export async function setFocus(
  client: BridgeClient,
  paddock: number,
  want: ReadonlyArray<FuelKey>,
  opts: { dryRun?: boolean; settleMs?: number; waitMs?: number } = {}
): Promise<MoveOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  let bars = await readOpenBars(client)
  if (bars?.index !== paddock) {
    if (opts.dryRun)
      return {
        ok: true,
        calls: [{ what: `dry: select ${paddock}, then set ${want}`, result: null }]
      }
    const r = await openPaddock(client, paddock, opts)
    calls.push({ what: `open paddock ${paddock}`, result: r.result })
    if (!r.ok)
      return { ok: false, error: `paddock ${paddock} did not open (open: ${r.open})`, calls }
    bars = await readOpenBars(client)
    if (bars?.index !== paddock)
      return { ok: false, error: `paddock ${paddock} did not open (open: ${bars?.index})`, calls }
  }
  const clicks = planFocus(bars.checked, want)
  if (!clicks.length) return { ok: true, already: true, calls }
  if (opts.dryRun)
    return { ok: true, calls: [{ what: `dry: click gauges ${clicks}`, result: null }] }
  // The handler dereferences PaddockInfo; never click without it.
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  if (!addrOf(ui[LAYOUT.ui.info])) return { ok: false, error: 'paddock details not loaded', calls }
  const g = ACTIONS.gaugeClick
  // Bars going off first, then on, and each click seen in the game before the next one. Clicked
  // back to back in ascending order (serenity+ on while endurance and maturité were still on),
  // none of three clicks took, three times running (2026-12-15); one at a time, off before on,
  // they all did. The client handles one gauge request at a time, and likely refuses a third bar.
  const isOn = new Set(bars.checked.map((k) => k + 1))
  const ordered = [...clicks.filter((c) => isOn.has(c)), ...clicks.filter((c) => !isOn.has(c))]
  for (const gauge of ordered) {
    const now0 = await readOpenBars(client)
    // Another paddock opened since (the player browsing the enclos): the click would land there.
    if (now0?.index !== paddock)
      return { ok: false, error: `paddock ${paddock} no longer open (open: ${now0?.index})`, calls }
    const before = JSON.stringify(now0.checked)
    const r = await client.rpc({
      cmd: 'call',
      klass: g.klass,
      method: g.method,
      this: await client.liveInstance(LAYOUT.paddockUi),
      argc: 1,
      sig: g.sig,
      args: [gauge]
    })
    calls.push({ what: `${g.method}(${gauge})`, result: r })
    if (r.ok !== true) return { ok: false, error: `gauge ${gauge} click failed`, calls }
    const seen = await until(opts.waitMs ?? 15_000, async () => {
      const now = await readOpenBars(client)
      return now?.index === paddock && JSON.stringify(now.checked) !== before
    })
    if (!seen) return { ok: false, error: `gauge ${gauge}: no change seen in the game`, calls }
  }
  return { ok: true, calls }
}

// ── rename ───────────────────────────────────────────────────────────────────

/**
 * Open the client's rename window on a ride, as the game does: build its "rename this ride"
 * request (LAYOUT.renameOpen.event, ctor (rideId, name, BreedingLineType)) and hand it to the
 * handler service (LAYOUT.renameOpen.service / .handler), which creates the window and points it
 * at the ride. Found 2026-12-14 by scanning the game code for calls to RideRenameUi.Init(3).
 * The request object is allocated with `newobj` and stays pinned (a few bytes per rename).
 * Returns the live window once it points at the ride; undefined when the window was already
 * showing (measured: the handler then leaves it aimed where it was) or did not open.
 */
async function openRenameWindow(
  client: BridgeClient,
  uuid: string,
  currentName: string,
  source: number,
  calls: Array<{ what: string; result: unknown }>
): Promise<string | undefined> {
  const L = LAYOUT.renameOpen
  const n = await client.rpc({ cmd: 'newobj', klass: L.event })
  calls.push({ what: `newobj ${L.event}`, result: n })
  const req = typeof n.addr === 'string' ? n.addr : undefined
  if (n.ok !== true || !req) return undefined
  const c = await client.rpc({
    cmd: 'call',
    klass: L.event,
    method: '.ctor',
    this: req,
    argc: 3,
    sig: ['System.String', 'System.String', 'Core.UILogic.Mount.BreedingLineType'],
    args: [uuid, currentName, source]
  })
  calls.push({ what: `${L.event}.ctor(${uuid.slice(0, 8)}, ${currentName}, ${source})`, result: c })
  if (c.ok !== true) return undefined
  const service = addrOf(await client.dump({ klass: L.service }, 0))
  if (!service) return undefined
  const h = await client.rpc({
    cmd: 'call',
    klass: L.service,
    method: L.handler,
    this: service,
    argc: 1,
    sig: [L.event],
    args: [{ obj: req }]
  })
  calls.push({ what: `${L.service}.${L.handler}(request)`, result: h })
  if (h.ok !== true) return undefined
  for (let t = 0; t < 10; t++) {
    await sleep(300)
    const dlg = await client.liveInstance(ACTIONS.renameTarget.klass).catch(() => undefined)
    if (dlg && (await client.dump({ addr: dlg }, 1)).m_rideId === uuid) return dlg
  }
  return undefined
}

/** Does a bridge read show the ride under this name? Undefined when the ride is not listed. */
export function nameIsAt(state: BridgeState, uuid: string, name: string): boolean | undefined {
  const r = state.rides.find((x) => x.uuid === uuid)
  return r ? r.name === name : undefined
}

/**
 * Rename one ride through the client's rename window: point it at the ride, set the text, send.
 * The ride must be listed (stable or open paddock), so the source line and current name are the
 * client's own; never sends for a ride it cannot see.
 */
export async function renameRide(
  client: BridgeClient,
  uuid: string,
  name: string,
  opts: { dryRun?: boolean } = {}
): Promise<MoveOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  if (!name.trim()) return { ok: false, error: 'empty name', calls }
  const state = await readBridgeState(client)
  const ride = state.rides.find((r) => r.uuid === uuid)
  if (!ride) return { ok: false, error: 'not in the stable nor the open paddock', calls }
  if (ride.name === name) return { ok: true, already: true, calls }
  const source = ride.location.kind === 'stable' ? 0 : 1
  if (opts.dryRun)
    return {
      ok: true,
      calls: [{ what: `dry: rename ${ride.name} → ${name} (source ${source})`, result: null }]
    }
  // The game's own path: the opener shows the window (creating it if the breeding window was
  // reopened) aimed at the ride. It ignores a window that is already showing, so then fall back
  // to aiming that one with Init(3).
  let dlgAddr = await openRenameWindow(client, uuid, ride.name, source, calls)
  const aimed = dlgAddr !== undefined
  dlgAddr ??= await client.liveInstance(ACTIONS.renameTarget.klass).catch(() => undefined)
  if (!dlgAddr) return { ok: false, error: 'could not open the rename window', calls }
  const call = async (
    a: { klass: string; method: string; sig: readonly string[] },
    args: unknown[]
  ) => {
    const r = await client.rpc({
      cmd: 'call',
      klass: a.klass,
      method: a.method,
      this: dlgAddr,
      argc: args.length,
      sig: a.sig,
      args
    })
    calls.push({ what: `${a.method}(${args.map((x) => JSON.stringify(x)).join(', ')})`, result: r })
    return r.ok === true
  }
  if (!aimed) {
    if (!(await call(ACTIONS.renameTarget, [source, uuid, ride.name])))
      return { ok: false, error: 'rename target failed', calls }
    const check = await client.dump({ addr: dlgAddr }, 1)
    if (check.m_rideId !== uuid)
      return { ok: false, error: 'rename window did not take the ride', calls }
  }
  if (!(await call(ACTIONS.renameText, [name])))
    return { ok: false, error: 'rename text failed', calls }
  if (!(await call(ACTIONS.renameSend, [])))
    return { ok: false, error: 'rename send failed', calls }
  return { ok: true, calls }
}

// ── breeding ─────────────────────────────────────────────────────────────────

/**
 * The mating tab of the breeding window (Dofus 3: `BreedingUi` → tab `Mating` = `MatingUi`).
 * Found read-only 2026-12-15: `OnBreedingAction()` (the Validate button) runs `ValidateBreeding`
 * only in state Preview and while no result is awaited; it builds the breed request from the two
 * slots (ride uuids, optional Makina item, optional sex) and publishes it. In state Done the same
 * button resets the slots (`ResetDisplay(null)`, the game's own call). States: MatingStateEnum
 * Reset 0, Preview 1, Done 2, Error 3. All names here are unobfuscated UI names.
 */
export const MATING = {
  breedingUi: 'Core.UILogic.Breeding.BreedingUi',
  matingUi: 'Core.UILogic.Breeding.MatingUi',
  openMating: {
    klass: 'Core.UILogic.Breeding.BreedingUi',
    method: 'OpenMatingTab',
    sig: [] as string[]
  },
  openPaddock: {
    klass: 'Core.UILogic.Breeding.BreedingUi',
    method: 'OpenPaddockTab',
    sig: ['System.Int32']
  },
  setRide: { klass: 'Core.UILogic.Breeding.MatingUi', method: 'TrySetRide', sig: ['mh'] },
  action: {
    klass: 'Core.UILogic.Breeding.MatingUi',
    method: 'OnBreedingAction',
    sig: [] as string[]
  },
  reset: {
    klass: 'Core.UILogic.Breeding.MatingUi',
    method: 'ResetDisplay',
    sig: ['UnityEngine.UIElements.VisualElement']
  },
  state: 'm_currentState',
  awaiting: 'm_awaitingResult',
  slots: 'm_rideSlots',
  owner: 'm_breedingUi',
  results: ['m_rideResultId', 'm_rideResultId2']
} as const

/**
 * The cloning tab of the same window (`BreedingUi` → tab `Cloning` = `CloningUi`). Found read-only
 * 2026-12-15, same shape as mating: `OnBreedingAction()` validates in state Preview with nothing
 * awaited (it checks `CloningPossible`, sets `m_awaitingResult` and publishes the request), and in
 * state Result resets through `ResetDisplay`. States: CloningStateEnum Reset 0, Preview 1, Result 2
 * (no error state). The result is `m_resultRide` (an `mh`, the ride the game kept). Refusals
 * (CloningDragAndDropErrorFlags): different generation, different family, senile, same ride; no
 * gauge requirement.
 */
export const CLONING = {
  cloningUi: 'Core.UILogic.Breeding.CloningUi',
  openCloning: {
    klass: 'Core.UILogic.Breeding.BreedingUi',
    method: 'OpenCloningTab',
    sig: [] as string[]
  },
  setRide: { klass: 'Core.UILogic.Breeding.CloningUi', method: 'TrySetRide', sig: ['mh'] },
  action: {
    klass: 'Core.UILogic.Breeding.CloningUi',
    method: 'OnBreedingAction',
    sig: [] as string[]
  },
  reset: {
    klass: 'Core.UILogic.Breeding.CloningUi',
    method: 'ResetDisplay',
    sig: ['UnityEngine.UIElements.VisualElement']
  },
  result: 'm_resultRide'
} as const

const PREVIEW = 1
const DONE = 2
const ERROR = 3

type Act = { readonly klass: string; readonly method: string; readonly sig: readonly string[] }

/** One tab of the breeding window that takes two rides and answers with a result. */
interface LabTab<Result> {
  readonly name: string
  readonly klass: string
  readonly open: Act
  readonly setRide: Act
  readonly action: Act
  readonly reset: Act
  /** The state the tab shows once the result is in. */
  readonly done: number
  /** The state of a failed request, when the tab has one. */
  readonly error?: number
  /** Reads what the tab reports as the result, from its object. */
  readonly result: (client: BridgeClient, tab: Json) => Promise<Result | undefined>
  /** The rides the tab names before Validate: born of an earlier pair, wherever they are now. */
  readonly leftover?: (tab: Json) => ReadonlyArray<string>
}

/** What the cloning window shows as its result: the ride the game kept. */
export interface CloneResult {
  readonly uuid: string
  readonly name: string
  readonly sex: 'M' | 'F'
  readonly level: number
  readonly xp: number
  readonly fertile: boolean
  readonly colourId: number
  readonly parentColourIds: ReadonlyArray<number>
}

/**
 * The tab of this class that belongs to this breeding window (`m_breedingUi`). Another MatingUi
 * lives in the heap with a native object too but no owner (seen 2026-12-15): rides set there show
 * nowhere. The same check is used for every tab.
 */
const labTabOf = async (
  client: BridgeClient,
  klass: string,
  breedingUi: string
): Promise<string | undefined> => {
  const r = await client.rpc({ cmd: 'objdump', klass, depth: 1, maxInstances: 8, maxItems: 1 })
  const objs = (Array.isArray(r.objects) ? r.objects : []) as Json[]
  return objs.find((o) => addrOf(o[MATING.owner]) === breedingUi)?.$addr as string | undefined
}

/** The ride objects a tab's slots hold (`m_rideSlots` → RideSlot.m_data). */
const slotRides = async (client: BridgeClient, tab: Json): Promise<string[]> => {
  const list = addrOf(tab[MATING.slots])
  if (!list) return []
  const slots = listItems(await client.dump({ addr: list }, 2))
  const out: string[] = []
  for (const sl of slots.map(addrOf).filter((x): x is string => !!x)) {
    const ride = addrOf((await client.dump({ addr: sl }, 1)).m_data)
    if (ride) out.push(ride)
  }
  return out
}

const stateOf = (o: Json): number | undefined => {
  const v = o[MATING.state]
  const n = typeof v === 'object' && v ? Number((v as Json).v) : Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** The facts of one ride object, wherever the client holds it (no location). */
const rideFacts = async (client: BridgeClient, addr: string): Promise<CloneResult> => {
  const F = LAYOUT.ride
  const o = await client.dump({ addr }, 1)
  const uuid = o[F.uuid]
  if (typeof uuid !== 'string' || !UUID.test(uuid)) throw layoutChanged(`ride uuid (${F.uuid})`)
  const parents = [Number(o[F.parentA]) || 0, Number(o[F.parentB]) || 0]
  return {
    uuid,
    name: typeof o[F.name] === 'string' ? (o[F.name] as string) : '',
    sex: enumV(o[F.sex]) === 1 ? 'F' : 'M',
    level: Number(o[F.level]) || 0,
    xp: Number(o[F.xp]) || 0,
    fertile: o[F.fertile] === true,
    colourId: Number(o[F.colourId]) || 0,
    parentColourIds: parents.every((p) => p === 0) ? [] : parents
  }
}

const MATING_TAB: LabTab<ReadonlyArray<unknown>> = {
  name: 'mating',
  klass: MATING.matingUi,
  open: MATING.openMating,
  setRide: MATING.setRide,
  action: MATING.action,
  reset: MATING.reset,
  done: DONE,
  error: ERROR,
  result: async (_client, o) => {
    const named = MATING.results.map((k) => o[k])
    return named.some((v) => typeof v === 'string' && v) ? named : undefined
  },
  leftover: (o) => uuidsIn(MATING.results.map((k) => o[k]))
}

const CLONING_TAB: LabTab<CloneResult> = {
  name: 'cloning',
  klass: CLONING.cloningUi,
  open: CLONING.openCloning,
  setRide: CLONING.setRide,
  action: CLONING.action,
  reset: CLONING.reset,
  done: 2,
  result: async (client, o) => {
    const addr = addrOf(o[CLONING.result])
    return addr ? rideFacts(client, addr) : undefined
  }
}

type LabCall = (act: Act, self: string, args: unknown[]) => Promise<boolean>
type LabPrepare = (ctx: {
  readonly client: BridgeClient
  readonly self: string
  /** Empty the slots and put the two rides back (a fresh preview, no makina). False if refused. */
  readonly replace: () => Promise<boolean>
  readonly call: LabCall
  readonly read: (addr: string) => Promise<Json>
}) => Promise<Prepared>
/** What a step left behind. `slots` of a refused one: `clean`, it never put a makina in, so the
 *  preview still stands; `changed`, they must be emptied and filled again. */
type Prepared =
  | { readonly kind: 'equipped'; readonly note: unknown }
  | { readonly kind: 'refused'; readonly slots: 'clean' | 'changed'; readonly note: unknown }
const refused = (slots: 'clean' | 'changed', note: unknown): Prepared => ({
  kind: 'refused',
  slots,
  note
})

/**
 * The Animakina: a makina item that lets the player choose the child's sex (Dofus 3, 2026-12-15).
 * Found read-only: `MatingUi.OnEquipObject(lw)` is the game's own makina setter (it clones the
 * inventory `mc` entry with quantity 1 into the makina slot, then `UpdateMatingState` asks the
 * server for the preview). `UpdatePreviewData` turns `m_canSelectGenderValue` on only when the
 * server calls the makina useful for this cross AND the item carries effect 4069 (choose the sex);
 * the sex switch (`switch_gender`, a Figma `Switch`, cached at MatingUi+0x1a8) is then enabled.
 * `ValidateBreeding` sends the makina's item id and, when sex choice is on, the switch's
 * `m_isChecked` (+0x338) as the optional sex. Which way the switch maps to a sex is checked on
 * the child (the request type is obfuscated): `SWITCH_CHECKED_IS`.
 */
export const ANIMAKINA = {
  itemType: 323, // makinas (Animakina / Optimakina "Dragodinde de Génération N")
  chooseSexEffect: 4069,
  equip: { klass: 'Core.UILogic.Breeding.MatingUi', method: 'OnEquipObject', sig: ['lw'] },
  canChoose: 'm_canSelectGenderValue',
  useful: 'm_isPreviewObjectUsefull',
  switchOffset: 0x1a8n,
  switchType: 'Core.UILogic.Components.Figma.Switch',
  switchName: 'switch_gender',
  setChecked: {
    klass: 'Core.UILogic.Components.Figma.Switch',
    method: 'set_isChecked',
    sig: ['System.Boolean']
  },
  checked: 'm_isChecked'
} as const

/** The sex the child gets when the switch is checked. Observed 2026-12-15 (breed #696): checked
 *  asked for F gave a male, and the switch draws femaleGender on its left, maleGender on its
 *  right (checked = knob right). So checked = male. */
export const SWITCH_CHECKED_IS: 'M' | 'F' = 'M'

/**
 * The Optimakina: the other makina kind (type 323 without effect 4069). Effect 3838 is the bonus on
 * the target generation (value 20 = +20%, matched against the mating window on 2026-12-17: every
 * outcome of a Dorée × Rousse L39 cross agreed with crossOdds to 0.01%). Effect 3837 is a
 * generation number the item carries (seen 6 and 7 on Optimakinas, 8 on Animakinas); a gen-6
 * Optimakina was taken for a gen-2 cross, so it is not an exact match. The game decides: the
 * window's `m_isPreviewObjectUsefull` turns true once the server accepts the makina for the pair.
 */
export const OPTIMAKINA = { bonusEffect: 3838, genEffect: 3837 } as const

export interface MakinaStack {
  readonly entry: string
  readonly id: number
  readonly qty: number
  /** Effect 3837's value (a generation), or null. */
  readonly gen: number | null
  /** Carries effect 4069: an Animakina. */
  readonly sexChoice: boolean
  /** Effect 3838's value (target-generation bonus, %), or null. */
  readonly bonus: number | null
}

/** Every makina stack the player carries (Animakinas and Optimakinas). */
export async function readMakinas(client: BridgeClient): Promise<MakinaStack[]> {
  const F = LAYOUT.fill
  const out: MakinaStack[] = []
  for (const o of await bagEntries(client)) {
    const entry = addrOf(o)
    if (!entry) continue
    const data = o[F.data] as Json | null
    const tpl = data?.[F.template] as Json | null
    if (tpl?.typeId !== ANIMAKINA.itemType) continue
    const effects = addrOf(data?.[F.effects])
    if (!effects) continue
    const list8 = listItems(await client.dump({ addr: effects }, 3, 8)) as Json[]
    const value = (id: number) => {
      const e = list8.find((x) => enumV(x?.actionId) === id)
      return e && typeof e.value === 'number' ? e.value : null
    }
    const qty = Number(o[F.qty]) || 0
    if (qty > 0)
      out.push({
        entry,
        id: Number(tpl.id),
        qty,
        gen: value(OPTIMAKINA.genEffect),
        sexChoice: list8.some((e) => enumV(e?.actionId) === ANIMAKINA.chooseSexEffect),
        bonus: value(OPTIMAKINA.bonusEffect)
      })
  }
  return out
}

/**
 * The breeding inventory's Animakina stacks, in the order to try them on a cross: those of its
 * target generation or higher, lowest first (spent first), then the lower ones, highest first.
 */
export async function readAnimakinas(
  client: BridgeClient,
  targetGen = Number.POSITIVE_INFINITY
): Promise<MakinaStack[]> {
  const all = (await readMakinas(client))
    .filter((m) => m.sexChoice)
    .sort((a, b) => (a.gen ?? 0) - (b.gen ?? 0))
  const fits = (m: MakinaStack) => (m.gen ?? 0) >= targetGen
  return [...all.filter(fits), ...all.filter((m) => !fits(m)).reverse()]
}

/** The breeding inventory's Optimakina stacks, lowest generation first (spent first). */
export async function readOptimakinas(client: BridgeClient): Promise<MakinaStack[]> {
  return (await readMakinas(client))
    .filter((m) => !m.sexChoice && (m.bonus ?? 0) > 0)
    .sort((a, b) => (a.gen ?? 99) - (b.gen ?? 99) || a.id - b.id)
}

/**
 * The prepare step that equips an Optimakina (+20% on the target generation; the child's sex is
 * left to chance). Each stack is tried, lowest generation first, until the game calls one useful
 * for this pair; between tries the slots are emptied and the rides put back, so a refused makina
 * never stays in the slot. The usefulness flag is read only after a fresh preview showed it false.
 * With an `ask` (the backend's ranking of this cross, core optimakina.ts) only the stacks of the
 * cross's generation or higher are tried, and none when the stock read now is owed to the crosses
 * ranked before it.
 */
const optimakinaStep =
  (ask?: OptimakinaAsk): LabPrepare =>
  async ({ client, self, call, read, replace }) => {
    const all = await readOptimakinas(client)
    if (!all.length) return refused('clean', { optimakina: 'none in the inventory' })
    const choice = ask ? optimakinaStacks(all, ask) : { use: all }
    const stacks = choice.use
    if (!stacks.length)
      return refused('clean', {
        optimakina: choice.why ?? 'none in the inventory',
        targetGen: ask?.targetGen ?? null,
        ahead: ask?.ahead.length ?? 0,
        stock: all.map((s) => ({ gen: s.gen, qty: s.qty }))
      })
    const tried: unknown[] = []
    for (const [i, stack] of stacks.entries()) {
      if (i > 0 && !(await replace()))
        return refused('changed', { optimakina: 'pair refused after a try', tried })
      if (!(await until(3000, async () => (await read(self))[ANIMAKINA.useful] === false)))
        return refused('clean', { optimakina: 'preview not fresh', tried })
      if (!(await call(ANIMAKINA.equip, self, [{ obj: stack.entry }])))
        return refused('changed', { optimakina: 'equip failed', tried })
      if (await until(6000, async () => (await read(self))[ANIMAKINA.useful] === true))
        return {
          kind: 'equipped',
          note: { optimakina: stack.id, gen: stack.gen, left: stack.qty - 1, tried }
        }
      tried.push({ id: stack.id, gen: stack.gen })
    }
    return refused('changed', { optimakina: 'refused by the game for this cross', tried })
  }

/**
 * The prepare step that equips an Animakina and sets the child's sex. Any generation will do: none
 * is kept for a higher cross (unlike the Optimakinas), and each stack is tried until the game takes
 * one.
 */
const animakinaStep =
  (sex: 'M' | 'F', targetGen?: number): LabPrepare =>
  async ({ client, self, call, read, replace }) => {
    const stacks = await readAnimakinas(client, targetGen)
    if (!stacks.length) return refused('clean', { makina: 'none in the inventory' })
    const tried: unknown[] = []
    let stack: MakinaStack | undefined
    for (const [i, s] of stacks.entries()) {
      if (i > 0 && !(await replace()))
        return refused('changed', { makina: 'pair refused after a try', tried })
      if (!(await call(ANIMAKINA.equip, self, [{ obj: s.entry }])))
        return refused('changed', { makina: 'equip failed', tried })
      // The server's preview decides whether the makina applies to this cross.
      let o: Json = {}
      const chosen = await until(8000, async () => {
        o = await read(self)
        return o[ANIMAKINA.canChoose] === true
      })
      if (chosen) {
        stack = s
        break
      }
      tried.push({ id: s.id, gen: s.gen, useful: o[ANIMAKINA.useful] ?? null })
    }
    if (!stack) return refused('changed', { makina: 'refused by the game for this cross', tried })
    // The sex switch: read from the live window, checked by type and name before any call.
    const raw = await client.rpc({
      cmd: 'readmem',
      addr: `0x${(BigInt(self) + ANIMAKINA.switchOffset).toString(16)}`,
      len: 8
    })
    const sw =
      typeof raw.hex === 'string'
        ? `0x${Buffer.from(raw.hex, 'hex').readBigUInt64LE().toString(16)}`
        : '0x0'
    if (sw === '0x0') return refused('changed', { makina: 'no sex switch' })
    const swObj = await client.dump({ addr: sw }, 1, 1)
    if (swObj.$type !== ANIMAKINA.switchType || swObj.m_Name !== ANIMAKINA.switchName)
      return refused('changed', {
        makina: `sex switch not found (${String(swObj.$type)} ${String(swObj.m_Name)})`
      })
    const want = sex === SWITCH_CHECKED_IS
    if (swObj[ANIMAKINA.checked] !== want && !(await call(ANIMAKINA.setChecked, sw, [want])))
      return refused('changed', { makina: 'sex switch refused' })
    if (
      !(await until(
        300,
        async () => (await client.dump({ addr: sw }, 1, 1))[ANIMAKINA.checked] === want
      ))
    )
      return refused('changed', { makina: 'sex switch did not move' })
    return {
      kind: 'equipped',
      note: { makina: stack.id, gen: stack.gen, left: stack.qty - 1, sex, checked: want, tried }
    }
  }

/** Two rides to put through a tab, and the optional steps before Validate, tried in order until one
 *  takes. */
interface LabJob {
  readonly a: string
  readonly b: string
  readonly prepare: ReadonlyArray<LabPrepare>
}

/** How one cross or cloning of a session ended. Only `failed` and `unsent` may be asked again. */
export type LabEnd<Seen, Result> = {
  readonly calls: MoveOutcome['calls']
  readonly prepared?: unknown
} & (
  | { readonly state: 'landed'; readonly seen: Seen; readonly result?: Result }
  /** Refused before Validate, or answered with an error by the game. */
  | { readonly state: 'failed'; readonly error: string }
  /** Validate was pressed and the game has not shown what came of it: it may have taken place. Only
   *  what the game shows next can tell; `known` is what it listed before. */
  | {
      readonly state: 'unsure'
      readonly error: string
      readonly known: ReadonlySet<string>
      readonly result?: Result
    }
  /** The session ended before its turn. */
  | { readonly state: 'unsent' }
)

export interface LabOptions {
  /** Longest wait for the tab's answer after Validate. */
  readonly waitMs?: number
  /** Longest wait for the stable to show the outcome, before the caller's own reads take over. */
  readonly showMs?: number
  /**
   * Leave the tab open from one pair to the next. Each outcome must be read in the stable before the
   * next pair goes in, and whether the client keeps PaddockUi and its stable line up to date while
   * a lab tab is shown is not established. So with this on, a stable that does not show an outcome
   * within TAB_READ_MS sends the session back to handing the window over between pairs. Off: always.
   */
  readonly keepTab?: boolean
  readonly stopped?: () => boolean
}

/** With the tab kept open, how long the stable list gets to show the outcome behind it. */
const TAB_READ_MS = 2000
/** The server's preview has no sign of its own in the tab: Validate never goes out sooner than this
 *  after the last ride went in, as before. */
const PREVIEW_MS = 600

/** Every ride the stable lists, by uuid, and the uuids the open paddock lists. */
interface StableRead {
  readonly stable: ReadonlyMap<string, Json>
  readonly paddock: ReadonlyArray<string>
}
const readStable = async (client: BridgeClient): Promise<StableRead> => {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const rides = async (field: string) => {
    const line = addrOf(ui[field])
    if (!line) return []
    const addrs = listItems((await client.dump({ addr: line }, 3))[LAYOUT.line.list])
      .map(addrOf)
      .filter((a): a is string => !!a)
    return (await client.dumpMany(addrs, 1)).flatMap((o) => {
      const uuid = o[LAYOUT.ride.uuid]
      return typeof uuid === 'string' ? [[uuid, o] as const] : []
    })
  }
  return {
    stable: new Map(await rides(LAYOUT.ui.stable)),
    paddock: (await rides(LAYOUT.ui.paddock)).map(([u]) => u)
  }
}

/**
 * Put pairs of rides through one tab of the game's breeding window, one after the other, as a player
 * would: switch the window to that tab, put each ride in a slot, press Validate, wait for the
 * result, read in the stable what came of it, go on to the next pair. The window goes back to the
 * paddock that was open at the end, on an error and on a stop (and between pairs without `keepTab`).
 *
 * Crosses and clonings consume mounts, so:
 *   - Validate is pressed once per pair, and only when the tab shows exactly these two rides in
 *     state Preview: the game's own checks decide. Both rides are the client's own objects, listed
 *     in the stable just before;
 *   - the next pair waits until the stable showed the outcome of this one (`outcome`), so what is new
 *     in the stable can only come from the pair just made;
 *   - anything else than an outcome seen ends the session, and the pairs left are given back unsent.
 * `onEnd` hears each end as it comes; false ends the session too.
 */
async function labSession<Seen, Result>(
  client: BridgeClient,
  tab: LabTab<Result>,
  jobs: ReadonlyArray<LabJob>,
  outcome: (
    job: LabJob,
    now: StableRead,
    known: ReadonlySet<string>,
    result?: Result
  ) => Seen | undefined,
  onEnd: (index: number, end: LabEnd<Seen, Result>) => Promise<boolean>,
  opts: LabOptions
): Promise<void> {
  let calls: Array<{ what: string; result: unknown }> = []
  const call: LabCall = async (act, self, args) => {
    const r = await client.rpc({
      cmd: 'call',
      klass: act.klass,
      method: act.method,
      this: self,
      argc: args.length,
      sig: act.sig,
      args
    })
    calls.push({
      what: `${act.method}(${args.map((x) => JSON.stringify(x)).join(', ')})`,
      result: r
    })
    return r.ok === true
  }
  const read = async (addr: string) => client.dump({ addr }, 1)
  const ui = await client.liveInstance(MATING.breedingUi)
  const back = (await openIndexOf(client)) ?? 1
  const known = new Set<string>()
  let keepTab = opts.keepTab === true
  /** The window is on the tab (or was asked to be). */
  let away = false
  let self: string | undefined

  /** Hand the window back on the paddock it showed, so reads and moves carry on. */
  const handBack = async () => {
    if (!away) return
    self = undefined
    await call(MATING.openPaddock, ui, [back]).catch(() => false)
    await until(10_000, () =>
      client.liveInstance(LAYOUT.paddockUi).then(
        () => true,
        () => false
      )
    )
    away = false
  }

  /** Show the tab. `slow`: give it the time it always had before anything is put in. */
  const showTab = async (slow: boolean): Promise<string> => {
    away = true
    if (!(await call(tab.open, ui, []))) throw new LabRefusal(`${tab.name} tab did not open`)
    const begun = Date.now()
    if (slow) await sleep(500)
    let shown: string | undefined
    await until(10_000, async () => {
      shown = await labTabOf(client, tab.klass, ui)
      if (!shown) return false
      if (Date.now() - begun >= 500) return true
      const slots = addrOf((await read(shown))[MATING.slots])
      return !!slots && listItems(await client.dump({ addr: slots }, 2)).length >= 2
    })
    if (!shown) throw new LabRefusal(`${tab.name} tab did not show`)
    // Start from empty slots: a leftover (a finished result, a ride a player put there) is cleared
    // through the reset the tab's own button calls.
    const o = await read(shown)
    if (o[MATING.awaiting] === true)
      throw new LabRefusal(`the ${tab.name} window is still waiting for a result`)
    if (stateOf(o) !== 0 || (await slotRides(client, o)).length) await empty(shown)
    return shown
  }
  const empty = async (at: string) => {
    if (!(await call(tab.reset, at, [null]))) throw new LabRefusal(`${tab.name} reset failed`)
    let state: number | undefined
    const emptied = await until(500, async () => {
      state = stateOf(await read(at))
      return state === 0
    })
    if (!emptied) throw new LabRefusal(`${tab.name} window not empty (state ${state})`)
  }

  /** The two rides' objects as the stable lists them now. */
  const find = async (job: LabJob): Promise<readonly [string, string]> => {
    let absent: string | undefined
    const at: string[] = []
    // Right after the window is handed back the list may still be loading.
    await until(2000, async () => {
      const herd = await locate(client, [job.a, job.b])
      absent = [job.a, job.b].find((u) => herd.at.get(u)?.line !== 'stable')
      if (!absent) at.splice(0, 2, herd.at.get(job.a)!.addr, herd.at.get(job.b)!.addr)
      return !absent
    })
    if (absent) throw new LabRefusal(`${absent.slice(0, 8)} is not in the stable`)
    return [at[0]!, at[1]!]
  }

  /** Exactly these two rides in the slots, in state Preview, nothing awaited. */
  const previews = async (o: Json, pair: readonly [string, string]) => {
    const inSlots = await slotRides(client, o)
    return (
      stateOf(o) === PREVIEW &&
      o[MATING.awaiting] !== true &&
      inSlots.length === 2 &&
      pair.every((p) => inSlots.includes(p))
    )
  }

  /** One pair up to its result. Throws LabRefusal while Validate has not been pressed. */
  const run = async (
    job: LabJob,
    progress: { pressed: boolean; prepared?: unknown }
  ): Promise<Result | undefined> => {
    if (job.a === job.b) throw new LabRefusal('same ride twice')
    let pair = await find(job)
    let at = self ?? (await showTab(false))
    self = at
    let placedAt = 0
    /** Put the two rides in. False: the tab took nothing (state 0). */
    const place = async (): Promise<boolean> => {
      if (!(await call(tab.setRide, at, [{ obj: pair[0] }])))
        throw new LabRefusal('first ride refused')
      await until(400, async () => (await slotRides(client, await read(at))).includes(pair[0]))
      if (!(await call(tab.setRide, at, [{ obj: pair[1] }])))
        throw new LabRefusal('second ride refused')
      placedAt = Date.now()
      let o: Json = {}
      const ok = await until(1000, async () => {
        o = await read(at)
        return previews(o, pair)
      })
      if (!ok && stateOf(o) !== 0)
        throw new LabRefusal(`the game refused the pair (state ${stateOf(o)})`)
      return ok
    }
    // The first cross after a wave's moves finds the tab shown but not taking rides: both
    // TrySetRide calls return and the slots stay empty (state 0) — four runs in a row. Placing them
    // again after a pause did not help; what worked every time was the next attempt, which hands the
    // window back to the paddock tab and opens this tab anew. So do that once, here, at the pace it
    // was seen to work. Nothing is in the slots, so it is safe.
    if (!(await place())) {
      await handBack()
      pair = await find(job)
      at = self = await showTab(true)
      if (!(await place())) throw new LabRefusal('the game refused the pair (state 0)')
    }

    /** Empty the slots and put the two rides back: a fresh preview, no makina. */
    const replace = async (): Promise<boolean> => {
      await empty(at)
      return place()
    }
    const notes: unknown[] = []
    for (const step of job.prepare) {
      const pr = await step({ client, self: at, call, read, replace })
      notes.push(pr.note)
      progress.prepared = notes.length === 1 ? notes[0] : notes
      if (pr.kind === 'equipped') break
      if (pr.slots === 'changed' && !(await replace()))
        throw new LabRefusal('the game refused the pair (state 0)')
    }

    await sleep(Math.max(0, placedAt + PREVIEW_MS - Date.now()))
    const last = await read(at)
    if (!(await previews(last, pair)))
      throw new LabRefusal(
        `the ${tab.name} window no longer shows the pair (state ${stateOf(last)})`
      )
    for (const u of tab.leftover?.(last) ?? []) known.add(u)
    // From here on it may have taken place, whatever the call answers: a call that timed out still
    // runs on the game's next frame.
    progress.pressed = true
    await call(tab.action, at, [])
    let state: number | undefined
    await until(opts.waitMs ?? 30_000, async () => {
      state = stateOf(await read(at))
      return state === tab.done || (tab.error !== undefined && state === tab.error)
    })
    if (state !== tab.done) {
      if (state === tab.error) progress.pressed = false
      throw new LabRefusal(
        state === tab.error ? 'the game answered with an error' : 'no result in time'
      )
    }
    let result: Result | undefined
    await until(500, async () => {
      result = await read(at)
        .then((x) => tab.result(client, x))
        .catch(() => undefined)
      return result !== undefined
    })
    // Done: the slots are emptied for the next pair, through the reset and never the Validate button.
    await empty(at).catch(() => {})
    return result
  }

  const attempt = async (job: LabJob): Promise<LabEnd<Seen, Result>> => {
    calls = []
    const progress: { pressed: boolean; prepared?: unknown } = { pressed: false }
    const end = () => ({
      calls,
      ...(progress.prepared !== undefined ? { prepared: progress.prepared } : {})
    })
    let result: Result | undefined
    try {
      const now = await readStable(client)
      for (const u of [...now.stable.keys(), ...now.paddock]) known.add(u)
      result = await run(job, progress)
      let seen: Seen | undefined
      const shows = (ms: number) =>
        until(ms, async () => {
          const now = await readStable(client).catch(() => undefined)
          seen = now && outcome(job, now, known, result)
          return seen !== undefined
        })
      const readable = () =>
        client.liveInstance(LAYOUT.paddockUi).then(
          () => true,
          () => false
        )
      if (keepTab && !((await readable()) && (await shows(TAB_READ_MS)))) {
        keepTab = false
        calls.push({
          what: `the stable does not show the outcome behind the ${tab.name} tab`,
          result: 'handing the window back between pairs'
        })
      }
      if (!keepTab) await handBack()
      if (seen === undefined) await shows(opts.showMs ?? 8000)
      if (seen !== undefined)
        return { state: 'landed', seen, ...(result !== undefined ? { result } : {}), ...end() }
      return {
        state: 'unsure',
        error: 'the stable does not show the outcome yet',
        known,
        ...(result !== undefined ? { result } : {}),
        ...end()
      }
    } catch (err) {
      const error = (err as Error).message
      if (!progress.pressed) {
        if (self) await call(tab.reset, self, [null]).catch(() => false)
        return { state: 'failed', error, ...end() }
      }
      return {
        state: 'unsure',
        error,
        known,
        ...(result !== undefined ? { result } : {}),
        ...end()
      }
    }
  }

  let going = true
  try {
    for (const [i, job] of jobs.entries()) {
      going &&= !opts.stopped?.()
      if (!going) {
        await onEnd(i, { state: 'unsent', calls: [] })
        continue
      }
      const end = await attempt(job)
      // Handed back before anyone hears of a pair that did not go through.
      if (end.state !== 'landed') await handBack()
      going = (await onEnd(i, end)) && end.state === 'landed'
    }
  } finally {
    await handBack()
  }
}

/** Why a pair did not go through. */
class LabRefusal extends Error {}

const uuidsIn = (result: ReadonlyArray<unknown> | undefined) =>
  (result ?? []).filter((r): r is string => typeof r === 'string' && UUID.test(r))

/**
 * The children of one cross: the rides the stable lists that it did not list before. When the mating
 * window named them, all of those must be there, and only those count. A name already known is not
 * one of them: after twins, the window keeps the second one's name through the crosses with one
 * child that follow (2026-12-23). Undefined: not shown yet.
 */
export const childrenOf = (
  stable: ReadonlyArray<string>,
  known: ReadonlySet<string>,
  result?: ReadonlyArray<unknown>
): string[] | undefined => {
  const fresh = stable.filter((u) => !known.has(u))
  const named = uuidsIn(result).filter((u) => !known.has(u))
  if (named.length && named.every((u) => fresh.includes(u))) return named
  return fresh.length > 0 && fresh.length >= named.length ? fresh : undefined
}

export interface CrossAsk {
  readonly a: string
  readonly b: string
  /** The child's sex to choose with an Animakina. */
  readonly sex?: 'M' | 'F'
  /** The cross's target generation: which Animakinas to try first. */
  readonly targetGen?: number
  /** The backend's ranking of this cross for the Optimakina stock; true tries every stack. */
  readonly optimakina?: boolean | OptimakinaAsk
}
export interface Child {
  readonly uuid: string
  readonly sex: 'M' | 'F'
}
export type CrossEnd = LabEnd<ReadonlyArray<Child>, ReadonlyArray<unknown>>

/** Breed pairs of rides through the game's mating tab (see labSession). */
export const breedPairs = (
  client: BridgeClient,
  asks: ReadonlyArray<CrossAsk>,
  onEnd: (index: number, end: CrossEnd) => Promise<boolean>,
  opts: LabOptions = {}
): Promise<void> =>
  labSession(
    client,
    MATING_TAB,
    asks.map((x) => ({
      a: x.a,
      b: x.b,
      // An Optimakina first when allowed (only one makina per cross: +20% on the target generation
      // beats picking the sex); the Animakina when none is left, none is owed to this cross, or the
      // game refuses them all.
      prepare: [
        ...(x.optimakina ? [optimakinaStep(x.optimakina === true ? undefined : x.optimakina)] : []),
        ...(x.sex ? [animakinaStep(x.sex, x.targetGen)] : [])
      ]
    })),
    (_job, now, known, result) =>
      childrenOf([...now.stable.keys()], known, result)?.map((uuid) => ({
        uuid,
        sex: enumV(now.stable.get(uuid)?.[LAYOUT.ride.sex]) === 1 ? ('F' as const) : ('M' as const)
      })),
    onEnd,
    opts
  )

export type CloneEnd = LabEnd<{ readonly listed: ReadonlyArray<string> }, CloneResult>

/**
 * Clone pairs of stérile rides through the game's cloning tab (see labSession). The game keeps one
 * ride — under the same name, as a fertile one — and the other is gone. Seen once the stable no
 * longer lists both and lists the one kept (named by the window, else the input still there): a list
 * still loading shows neither, which says nothing.
 */
export const clonePairs = (
  client: BridgeClient,
  asks: ReadonlyArray<{ readonly a: string; readonly b: string }>,
  onEnd: (index: number, end: CloneEnd) => Promise<boolean>,
  opts: LabOptions = {}
): Promise<void> =>
  labSession(
    client,
    CLONING_TAB,
    asks.map(({ a, b }) => ({ a, b, prepare: [] })),
    (job, now, _known, result) => {
      const listed = [job.a, job.b].filter((u) => now.stable.has(u))
      return listed.length < 2 && (result ? now.stable.has(result.uuid) : listed.length === 1)
        ? { listed }
        : undefined
    },
    onEnd,
    opts
  )

// ── survey ───────────────────────────────────────────────────────────────────

export interface SurveyOutcome {
  /** One read covering every unlocked paddock; undefined when the survey was abandoned. */
  readonly state?: BridgeState
  readonly error?: string
  readonly calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
}

/**
 * The client holds the bars and rides of the open paddock only, so to see every enclos: open each
 * unlocked paddock in turn (OnPaddockSelected), read it, and reopen the paddock that was open.
 * Returns one merged read — stable and open paddock from the final read, the other paddocks' rides
 * and bars from their turn. Abandons (and still reopens the original paddock) as soon as a paddock
 * does not open, e.g. because the player is clicking around.
 */
export async function surveyPaddocks(
  client: BridgeClient,
  opts: { settleMs?: number } = {}
): Promise<SurveyOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  const settle = opts.settleMs ?? 900
  const first = await readBridgeState(client)
  const back = first.openPaddock?.index
  const select = async (paddock: number) => {
    const r = await openPaddock(client, paddock, { settleMs: settle })
    calls.push({ what: `open paddock ${paddock}`, result: r.result })
    return r
  }
  const surveyed: BridgeOpenPaddock[] = []
  const seenRides = new Map<string, BridgeRide>()
  let error: string | undefined
  for (const p of first.paddocks.filter((x) => x.enabled && x.index !== back)) {
    const opened = await select(p.index)
    if (!opened.ok) {
      error = `paddock ${p.index} did not open (open: ${opened.open})`
      break
    }
    const s = await readBridgeState(client)
    if (s.openPaddock?.index !== p.index) {
      error = `paddock ${p.index} did not open (open: ${s.openPaddock?.index})`
      break
    }
    surveyed.push(s.openPaddock)
    for (const r of s.rides)
      if (r.location.kind === 'paddock' && r.location.index === p.index) seenRides.set(r.uuid, r)
  }
  if (back !== undefined) await select(back)
  const last = await readBridgeState(client)
  if (error) return { error, calls }
  if (back !== undefined && last.openPaddock?.index !== back)
    return { error: `paddock ${back} did not reopen`, calls }
  // The final read is the freshest for the stable and the open paddock; a ride it lists wins.
  const listed = new Set(last.rides.map((r) => r.uuid))
  return {
    state: {
      ...last,
      rides: [...last.rides, ...[...seenRides.values()].filter((r) => !listed.has(r.uuid))],
      surveyed
    },
    calls
  }
}

// ── refuel ───────────────────────────────────────────────────────────────────

/** An extract stack in the bag; `data` and `ref` are its item data and display ref (read only). */
export interface ExtractStack extends Extract {
  readonly uid: number
  readonly data: string
  readonly ref: string
}

const breedingStorage = async (client: BridgeClient) => {
  const F = LAYOUT.fill
  const owner = await client.liveInstance(F.breedingUi)
  const r = await client.rpc({
    cmd: 'objdump',
    klass: F.storage,
    depth: 1,
    maxInstances: 16,
    maxItems: 1
  })
  const st = (Array.isArray(r.objects) ? (r.objects as Json[]) : []).find(
    (o) => addrOf(o[F.owner]) === owner
  )
  const storage = addrOf(st)
  const list = addrOf(st?.[F.items])
  if (!storage || !list)
    throw layoutChanged('breeding inventory panel (StorageUI.m_owner / m_itemsInventoryItems)')
  return { storage, list }
}

const MAX_SLOTS = 5000

/**
 * The items carried, read in the bag itself. Not in the panel beside the enclos: on its cosmetics
 * tab the client empties that list (2026-12-26: no refuel, so no pause either, for 20 min).
 */
const bagEntries = async (client: BridgeClient): Promise<Json[]> => {
  const F = LAYOUT.fill
  const B = F.bag
  const inventory = addrOf((await client.dump({ klass: B.service }, 1, 1))[B.inventory])
  if (!inventory) throw layoutChanged(`bag (${B.service}.${B.inventory})`)
  const content = addrOf((await client.dump({ addr: inventory }, 1, 1))[B.content])
  if (!content) throw layoutChanged(`bag content (${B.content})`)
  const dict = await client.dump({ addr: content }, 2, MAX_SLOTS)
  const raw = ((dict._entries as Json | null)?.items as Json[] | undefined) ?? []
  const slots: string[] = []
  for (const { $hex } of raw.slice(0, Number(dict._count) || 0)) {
    // hash, next (below −1: a freed place), key, then the slot's address.
    const bytes = Buffer.from(String($hex), 'hex')
    if (bytes.length !== 24) throw layoutChanged('bag content entries')
    const slot = bytes.readBigUInt64LE(16)
    if (bytes.readInt32LE(4) >= -1 && slot !== 0n) slots.push(`0x${slot.toString(16)}`)
  }
  const items = (await client.dumpMany(slots, 1, 1)).map((slot) => addrOf(slot[B.item]))
  const entries = await client.dumpMany(
    items.filter((a): a is string => !!a),
    3,
    1
  )
  return entries.filter((o) => o.$type === F.entry)
}

/**
 * Every extract stack the player carries: item type 326, one paddock-gauge effect naming the bar,
 * the amount per item and the cap (2026-12-15: 36 stacks, caps 80000 / 140000 / 180000 / 0).
 */
export async function readExtracts(client: BridgeClient): Promise<ExtractStack[]> {
  const F = LAYOUT.fill
  const out: ExtractStack[] = []
  for (const o of await bagEntries(client)) {
    const data = o[F.data] as Json | null
    const tpl = data?.[F.template] as Json | null
    if (tpl?.typeId !== F.extractType) continue
    const effects = addrOf(data?.[F.effects])
    if (!effects) continue
    for (const e of listItems(await client.dump({ addr: effects }, 3, 8)) as Json[]) {
      const bar = barOfAction(enumV(e?.actionId) ?? -1)
      if (bar === undefined || typeof e.gaugeValue !== 'number') continue
      out.push({
        id: Number(tpl.id),
        bar,
        add: e.gaugeValue,
        cap: Number(e.cap) || 0,
        qty: Number(o[F.qty]) || 0,
        uid: Number(data?.[F.uid]) || 0,
        data: addrOf(data) as string,
        ref: addrOf(o[F.ref]) as string
      })
    }
  }
  return out
}

/**
 * Pour extracts into the OPEN paddock the way the game's fill window does: build the window's item
 * list (fresh `me` entries with the wanted quantity, pointing at
 * the real item data), open it with ghd.bfgb(cdw) (gjw.blij(cep) before 2026-12-15), ask the server for its simulation, then
 * PaddockGaugeFillUi.OnApply. Verified 2026-12-15 (24 fills, e.g. 1 × 6000 Slapper: 81440 → 87440).
 * The new list and entries are pinned by `newobj` (a few hundred bytes per fill).
 */
export async function fillPaddock(
  client: BridgeClient,
  paddock: number,
  items: ReadonlyArray<{ readonly id: number; readonly qty: number }>,
  stock: ReadonlyArray<ExtractStack>
): Promise<
  MoveOutcome & {
    readonly before?: Record<number, number>
    readonly after?: Record<number, number>
  }
> {
  const F = LAYOUT.fill
  const calls: Array<{ what: string; result: unknown }> = []
  const barsOf = (s: BridgeState) =>
    Object.fromEntries((s.openPaddock?.bars ?? []).map((b) => [b.kind, b.value]))
  const state = await readBridgeState(client)
  if (state.openPaddock?.index !== paddock)
    return { ok: false, error: `paddock ${paddock} is not open`, calls }
  const before = barsOf(state)
  const { storage, list } = await breedingStorage(client)
  const paddockUi = await client.liveInstance(LAYOUT.paddockUi)
  let mine: string | undefined
  for (const want of items) {
    const s = stock.find((x) => x.id === want.id)
    if (!s) return { ok: false, error: `extract ${want.id} not carried`, calls }
    if (want.qty > s.qty)
      return { ok: false, error: `extract ${want.id}: ${want.qty} wanted, ${s.qty} carried`, calls }
    const fake = await client.rpc({
      cmd: 'newobj',
      klass: F.entry,
      fields: { [F.qty]: want.qty, [F.data]: { obj: s.data }, [F.ref]: { obj: s.ref } }
    })
    if (fake.ok !== true || typeof fake.addr !== 'string')
      return {
        ok: false,
        error: 'newobj entry failed',
        calls: [...calls, { what: 'newobj', result: fake }]
      }
    if (!mine) {
      // An empty copy of the panel's list gives a List of the right element type, whatever it lists.
      const g = await client.rpc({
        cmd: 'call',
        klass: '@this',
        method: 'GetRange',
        this: list,
        argc: 2,
        args: [0, 0]
      })
      if (g.ok !== true || typeof g.returned !== 'string')
        return {
          ok: false,
          error: 'copy of the item list failed',
          calls: [...calls, { what: 'GetRange', result: g }]
        }
      mine = g.returned
    }
    const r = await client.rpc({
      cmd: 'call',
      klass: '@this',
      method: 'Add',
      this: mine,
      argc: 1,
      args: [{ obj: fake.addr }]
    })
    if (r.ok !== true)
      return { ok: false, error: 'Add failed', calls: [...calls, { what: 'Add', result: r }] }
    calls.push({ what: `item ${want.id} × ${want.qty}`, result: { uid: s.uid } })
  }
  if (!mine) return { ok: true, already: true, calls }
  const req = await client.rpc({ cmd: 'newobj', klass: F.request })
  if (typeof req.addr !== 'string') return { ok: false, error: 'newobj request failed', calls }
  const c = await client.rpc({
    cmd: 'call',
    klass: F.request,
    method: '.ctor',
    this: req.addr,
    argc: 3,
    sig: [
      'System.Collections.Generic.List`1',
      'Core.UILogic.Inventory.Uis.StorageUI',
      LAYOUT.paddockUi
    ],
    args: [{ obj: mine }, { obj: storage }, { obj: paddockUi }]
  })
  if (c.ok !== true)
    return {
      ok: false,
      error: 'fill request ctor failed',
      calls: [...calls, { what: 'cep.ctor', result: c }]
    }
  const service = addrOf(await client.dump({ klass: F.service }, 0))
  if (!service) return { ok: false, error: 'no fill window service', calls }
  const o = await client.rpc({
    cmd: 'call',
    klass: F.service,
    method: F.opener,
    this: service,
    argc: 1,
    sig: [F.request],
    args: [{ obj: req.addr }]
  })
  calls.push({ what: `${F.service}.${F.opener}(request)`, result: o })
  if (o.ok !== true) return { ok: false, error: 'fill window did not open', calls }
  await sleep(600)
  const w = await client.liveInstance(F.window).catch(() => undefined)
  if (!w) return { ok: false, error: 'no live fill window', calls }
  const sim = await client.rpc({
    cmd: 'call',
    klass: F.window,
    method: 'SendSimulationRequest',
    this: w,
    argc: 0,
    args: []
  })
  calls.push({ what: 'SendSimulationRequest()', result: sim })
  let simulated = false
  for (let t = 0; t < 12 && !simulated; t++) {
    await sleep(400)
    const dict = (await client.dump({ addr: w }, 2))[F.results] as Json | null
    simulated = Number(dict?._count) > 0
  }
  if (!simulated) return { ok: false, error: 'the server sent no simulation', calls }
  const a = await client.rpc({
    cmd: 'call',
    klass: F.window,
    method: 'OnApply',
    this: w,
    argc: 1,
    sig: ['UnityEngine.UIElements.VisualElement'],
    args: [{ obj: w }]
  })
  calls.push({ what: 'OnApply()', result: a })
  if (a.ok !== true) return { ok: false, error: 'apply failed', calls }
  for (let t = 0; t < 16; t++) {
    await sleep(500)
    const s = await readBridgeState(client)
    if (s.openPaddock?.index !== paddock) continue
    const after = barsOf(s)
    if (Object.keys(after).some((k) => (after[Number(k)] ?? 0) > (before[Number(k)] ?? 0)))
      return { ok: true, calls, before, after }
  }
  return { ok: false, error: 'no bar rose after the apply', calls, before }
}

export interface RefuelOutcome {
  readonly ok: boolean
  readonly error?: string | undefined
  readonly filled: ReadonlyArray<{
    readonly kind: number
    readonly from: number
    readonly to: number
  }>
  readonly short: Readonly<Record<number, number>>
  /** No extract listed at all: maybe a bag we could not read, not an empty one. */
  readonly unreadable?: boolean
  /** The open paddock's bars read before a fill that failed, by bar kind (for the log). */
  readonly before?: Readonly<Record<number, number>>
  readonly calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
}

export async function refuelPaddock(
  client: BridgeClient,
  paddock: number,
  opts: {
    readonly steps?: FuelSteps
    readonly dryRun?: boolean
    /** Bars to fill although they are above their refill level. */
    readonly also?: ReadonlyArray<number>
  } = {}
): Promise<RefuelOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  const first = await readBridgeState(client)
  const back = first.openPaddock?.index
  const select = async (p: number) => {
    const r = await openPaddock(client, p, { settleMs: 900 })
    calls.push({ what: `open paddock ${p}`, result: r.result })
    return r.ok
  }
  const done = (o: Omit<RefuelOutcome, 'calls'>) => ({ ...o, calls })
  if (back !== paddock && !(await select(paddock)))
    return done({ ok: false, error: `paddock ${paddock} did not open`, filled: [], short: {} })
  try {
    let state = await readBridgeState(client)
    const start = state.openPaddock?.bars ?? []
    let stock = await readExtracts(client)
    // 2026-12-16: just before a client freeze the panel listed a single mount item and no extract,
    // and both refuels then rested an hour on a false "short". No stack at all means unreadable.
    if (stock.length === 0)
      return done({
        ok: false,
        error: 'the bag lists no extract at all (unreadable)',
        filled: [],
        short: {},
        unreadable: true
      })
    const plan = planRefuel(start, stock, opts.steps, opts.also)
    if (opts.dryRun || plan.passes.length === 0)
      return done({ ok: true, filled: [], short: plan.short })
    for (const pass of plan.passes) {
      const out = await fillPaddock(client, paddock, pass, stock)
      calls.push(...out.calls)
      if (!out.ok)
        return done({
          ok: false,
          error: out.error,
          filled: [],
          short: plan.short,
          ...('before' in out && out.before ? { before: out.before } : {})
        })
      stock = await readExtracts(client)
    }
    state = await readBridgeState(client)
    const end = Object.fromEntries((state.openPaddock?.bars ?? []).map((b) => [b.kind, b.value]))
    const filled = start
      .filter((b) => plan.expect[b.kind] !== undefined)
      .map((b) => ({ kind: b.kind, from: b.value, to: end[b.kind] ?? b.value }))
    return done({ ok: true, filled, short: plan.short })
  } finally {
    if (back !== undefined && back !== paddock) await select(back)
  }
}
