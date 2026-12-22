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
  type OptimakinaAsk,
  optimakinaStacks,
  planRefuel,
  REFUEL_AT,
  REFUEL_TO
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
  const dump = async (target: { klass: string } | { addr: string }, depth: number, maxItems = 300) => {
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
  const dumpMany = async (addrs: ReadonlyArray<string>, depth: number, maxItems = 300): Promise<Json[]> => {
    const out: Json[] = []
    const one = (addr: string) => ({ cmd: 'objdump', addr, depth, maxItems })
    for (let i = 0; i < addrs.length && batches; i += BATCH) {
      const part = addrs.slice(i, i + BATCH)
      const res = await rpc({ cmd: 'batch', cmds: part.map(one) })
      if (res.ok !== true) {
        // A bridge from before `batch`, still in a running game: it stays until the game restarts.
        if (!String(res.error).startsWith('unknown cmd')) throw new Error(`batch failed: ${String(res.error)}`)
        batches = false
        break
      }
      for (const [k, r] of (res.results as Json[]).entries()) {
        const root = r.ok === true && Array.isArray(r.objects) ? (r.objects[0] as Json | undefined) : undefined
        if (!root) throw new Error(`objdump ${part[k]} failed: ${JSON.stringify(r).slice(0, 200)}`)
        out.push(root)
      }
    }
    while (out.length < addrs.length) out.push(await dump({ addr: addrs[out.length]! }, depth, maxItems))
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
    const r = await rpc({ cmd: 'readmem', addr: `0x${(BigInt(addr) + 0x10n).toString(16)}`, len: 8 })
    return typeof r.hex === 'string' && /[1-9a-f]/i.test(r.hex)
  }
  const liveInstance = async (klass: string): Promise<string> => {
    const cached = live.get(klass)
    if (cached && (await nativeOf(cached))) return cached
    const res = await rpc({ cmd: 'objdump', klass, depth: 0, maxInstances: 16, maxItems: 1 })
    const addrs = (Array.isArray(res.objects) ? res.objects : [])
      .map((o) => (typeof o === 'object' && o ? ((o as Json).$addr as string | undefined) : undefined))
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
      const rides = read.state.rides.filter((r) => !(open.has(r.uuid) && r.location.kind === 'paddock'))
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
  const stableAddrs = listItems(list).map(addrOf).filter((a): a is string => !!a)
  const rides = await readRides(client, stableAddrs, (o, g) =>
    rideFrom(o, g, (u) => openUuids.has(u), openIndex, true)
  )
  // A ride listed only by the open paddock (not by the stable line) is still part of the herd.
  const seen = new Set(rides.map((r) => r.uuid))
  const openOnly = [...openUuids].filter(([uuid]) => !seen.has(uuid)).map(([, a]) => a)
  rides.push(...(await readRides(client, openOnly, (o, g) => rideFrom(o, g, () => true, openIndex, false))))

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

/**
 * Open a paddock and wait until the client has it open. The client needs `settleMs` to load the
 * paddock's list; when it is slower than that to switch, wait on, and give it that time again after
 * the switch. (One look after a fixed 0.7–0.9 s gave up on 146 moves and bar changes, and on 1550
 * surveys, by 2026-12-22.)
 */
export async function openPaddock(
  client: BridgeClient,
  paddock: number,
  opts: { settleMs?: number; waitMs?: number } = {}
): Promise<{ readonly ok: boolean; readonly result: Json; readonly open?: number }> {
  const settle = opts.settleMs ?? 800
  const a = ACTIONS.selectPaddock
  const result = await client.rpc({
    cmd: 'call',
    klass: a.klass,
    method: a.method,
    this: await client.liveInstance(LAYOUT.paddockUi),
    argc: 1,
    sig: a.sig,
    args: [tabOf(paddock)]
  })
  if (result.ok !== true) return { ok: false, result }
  const until = Date.now() + (opts.waitMs ?? OPEN_WAIT_MS)
  await sleep(settle)
  for (let late = false; ; late = true) {
    const open = await openIndexOf(client)
    if (open === paddock) {
      if (late) await sleep(settle)
      return { ok: true, result, open }
    }
    if (Date.now() >= until) return { ok: false, result, ...(open ? { open } : {}) }
    await sleep(250)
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
  const select = (paddock: number) => openPaddock(client, paddock, { settleMs: opts.settleMs ?? 700 })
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
  if (back !== undefined && (await readOpenBars(client))?.index !== back) return { error: `paddock ${back} did not reopen` }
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
  renameText: { klass: 'Core.UILogic.Breeding.RideRenameUi', method: 'Init', sig: ['System.String'] },
  renameSend: { klass: 'Core.UILogic.Breeding.RideRenameUi', method: 'Validate', sig: [] as string[] },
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
    return open === destination ? { kind: 'click', from: 'stable' } : { kind: 'select', paddock: destination }
  }
  if (from !== undefined && from > 0 && from !== open) return { kind: 'select', paddock: from }
  return { kind: 'refuse', reason: 'not in the stable nor the open paddock' }
}

interface Located {
  readonly where: RideWhere
  readonly stableLine: string
  readonly paddockLine?: string
  readonly ride?: { readonly line: 'stable' | 'paddock'; readonly addr: string }
}

/** Ride object address → uuid, so finding a ride again costs a list read, not a read per ride.
 *  Always confirmed on the object before use: an address can be reused after a collection. */
const uuidAt = new Map<string, string>()

/** Find one ride (by uuid) in the stable line and the open paddock's line. */
export async function locate(client: BridgeClient, uuid: string): Promise<Located> {
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  const stableLine = addrOf(ui[LAYOUT.ui.stable])
  if (!stableLine) throw layoutChanged(`${LAYOUT.ui.stable} missing on PaddockUi`)
  const paddockLine = addrOf(ui[LAYOUT.ui.paddock])
  const serviceAddr = addrOf(ui[LAYOUT.ui.service])
  const service = serviceAddr ? await client.dump({ addr: serviceAddr }, 1) : undefined
  const rawOpen = Number(service?.[LAYOUT.service.openPaddock])
  const openIndex = Number.isInteger(rawOpen) && rawOpen > 0 ? rawOpen : undefined

  const scan = async (lineAddr: string | undefined) => {
    if (!lineAddr) return undefined
    const line = await client.dump({ addr: lineAddr }, 3)
    const addrs = listItems(line[LAYOUT.line.list])
      .map(addrOf)
      .filter((a): a is string => !!a)
    // Known addresses first (one call to confirm), then the unknown ones (read together, cached).
    for (const a of addrs)
      if (uuidAt.get(a) === uuid) {
        const o = await client.dump({ addr: a }, 1)
        if (o[LAYOUT.ride.uuid] === uuid) return a
        uuidAt.delete(a)
      }
    const unknown = addrs.filter((a) => !uuidAt.has(a))
    let found: string | undefined
    for (const [i, o] of (await client.dumpMany(unknown, 1)).entries()) {
      const u = o[LAYOUT.ride.uuid]
      if (typeof u === 'string') uuidAt.set(unknown[i]!, u)
      if (u === uuid) found ??= unknown[i]!
    }
    if (found) return found
    // Not found: an address cached for another ride may hold this one now (objects are reused
    // after a collection — 2026-12-16, a ride in the open paddock was never found and its move
    // failed until restart). Read the cached ones again before giving up.
    for (const a of addrs) {
      const cached = uuidAt.get(a)
      if (cached === undefined || cached === uuid) continue
      const o = await client.dump({ addr: a }, 1)
      const u = o[LAYOUT.ride.uuid]
      if (typeof u === 'string') uuidAt.set(a, u)
      else uuidAt.delete(a)
      if (u === uuid) return a
    }
    return undefined
  }
  const inStable = await scan(stableLine)
  const inPaddock = inStable ? undefined : await scan(paddockLine)
  return {
    where: { inStable: !!inStable, inOpenPaddock: !!inPaddock, ...(openIndex ? { openIndex } : {}) },
    stableLine,
    ...(paddockLine ? { paddockLine } : {}),
    ...(inStable
      ? { ride: { line: 'stable' as const, addr: inStable } }
      : inPaddock
        ? { ride: { line: 'paddock' as const, addr: inPaddock } }
        : {})
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface MoveOutcome {
  readonly ok: boolean
  /** True when the ride was already where it was asked to go: nothing was called. */
  readonly already?: boolean
  readonly error?: string
  /** Every call made, in order, with its raw result — for the log. */
  readonly calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
}

/**
 * Carry out one move, one step at a time (planMove), re-reading the client between steps: at most
 * select → take out → select → put in. After a double-click that is not the last, waits until the
 * client lists the ride elsewhere before going on, so a slow server never earns a second click.
 * Never passes null; the only object argument is a ride object just read from the client's list.
 */
export async function moveRide(
  client: BridgeClient,
  uuid: string,
  destination: number,
  opts: { dryRun?: boolean; settleMs?: number; from?: number } = {}
): Promise<MoveOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  const selected = new Set<number>()
  let loc = await locate(client, uuid)
  for (let i = 0; i < 6; i++) {
    const step = planMove(loc.where, destination, opts.from)
    if (step.kind === 'done') return i === 0 ? { ok: true, already: true, calls } : { ok: true, calls }
    if (step.kind === 'refuse') return { ok: false, error: step.reason, calls }
    if (opts.dryRun) return { ok: true, calls: [{ what: `dry: next ${JSON.stringify(step)}`, result: null }] }

    if (step.kind === 'select') {
      if (selected.has(step.paddock))
        return { ok: false, error: `paddock ${step.paddock} already selected once`, calls }
      selected.add(step.paddock)
      const r = await openPaddock(client, step.paddock, opts)
      calls.push({ what: `open paddock ${step.paddock}`, result: r.result })
      if (!r.ok) return { ok: false, error: `paddock ${step.paddock} did not open (open: ${r.open})`, calls }
      loc = await locate(client, uuid)
      if (loc.where.openIndex !== step.paddock)
        return { ok: false, error: `paddock ${step.paddock} did not open (open: ${loc.where.openIndex})`, calls }
      continue
    }

    const ride = loc.ride
    const lineAddr = step.from === 'stable' ? loc.stableLine : loc.paddockLine
    if (!ride || ride.line !== step.from || !lineAddr)
      return { ok: false, error: `ride no longer in the ${step.from} list`, calls }
    const d = ACTIONS.doubleClick
    const r = await client.rpc({
      cmd: 'call',
      klass: d.klass,
      method: d.method,
      this: lineAddr,
      argc: 1,
      sig: d.sig,
      args: [{ obj: ride.addr }]
    })
    calls.push({ what: `${d.method}(${uuid.slice(0, 8)}) on ${step.from}`, result: r })
    if (r.ok !== true) return { ok: false, error: 'double-click call failed', calls }
    // Wait until the client lists it on the other side before planning on. Right after a paddock
    // switch the client has been seen to drop the ride from one list without adding it to the
    // other until the lists reload: if it is in neither, reselect the open paddock once.
    const other = step.from === 'stable' ? 'paddock' : 'stable'
    let refreshed = false
    let landed = false
    for (let t = 0; t < 16 && !landed; t++) {
      await sleep(500)
      loc = await locate(client, uuid)
      landed = loc.ride?.line === other
      if (!landed && !loc.ride && t >= 5 && !refreshed && loc.where.openIndex !== undefined) {
        refreshed = true
        const rr = await openPaddock(client, loc.where.openIndex, opts)
        calls.push({ what: `open paddock ${loc.where.openIndex} again to reload the lists`, result: rr.result })
      }
    }
    if (!landed) return { ok: false, error: `double-clicked but never listed in the ${other}`, calls }
  }
  return { ok: false, error: 'too many steps', calls }
}

/** Does a bridge read show the ride at `destination`? Undefined when the read cannot tell
 *  (the ride sits in a paddock that is not open). */
export function rideIsAt(state: BridgeState, uuid: string, destination: number): boolean | undefined {
  const r = state.rides.find((x) => x.uuid === uuid)
  if (!r) return undefined
  if (destination === 0) return r.location.kind === 'stable'
  if (r.location.kind === 'paddock' && r.location.index !== undefined)
    return r.location.index === destination
  return r.location.kind === 'stable' ? false : undefined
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
export function planFocus(checkedKinds: ReadonlyArray<number>, want: ReadonlyArray<FuelKey>): number[] {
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
  opts: { dryRun?: boolean; settleMs?: number; gapMs?: number } = {}
): Promise<MoveOutcome> {
  const calls: Array<{ what: string; result: unknown }> = []
  let state = await readBridgeState(client)
  if (state.openPaddock?.index !== paddock) {
    if (opts.dryRun)
      return { ok: true, calls: [{ what: `dry: select ${paddock}, then set ${want}`, result: null }] }
    const r = await openPaddock(client, paddock, opts)
    calls.push({ what: `open paddock ${paddock}`, result: r.result })
    if (!r.ok) return { ok: false, error: `paddock ${paddock} did not open (open: ${r.open})`, calls }
    state = await readBridgeState(client)
    if (state.openPaddock?.index !== paddock)
      return { ok: false, error: `paddock ${paddock} did not open (open: ${state.openPaddock?.index})`, calls }
  }
  const clicks = planFocus(state.openPaddock?.checked ?? [], want)
  if (!clicks.length) return { ok: true, already: true, calls }
  if (opts.dryRun) return { ok: true, calls: [{ what: `dry: click gauges ${clicks}`, result: null }] }
  // The handler dereferences PaddockInfo; never click without it.
  const ui = await client.dump({ addr: await client.liveInstance(LAYOUT.paddockUi) }, 1)
  if (!addrOf(ui[LAYOUT.ui.info])) return { ok: false, error: 'paddock details not loaded', calls }
  const g = ACTIONS.gaugeClick
  // Bars going off first, then on, and each click seen in the game before the next one. Clicked
  // back to back in ascending order (serenity+ on while endurance and maturité were still on),
  // none of three clicks took, three times running (2026-12-15); one at a time, off before on,
  // they all did. The client handles one gauge request at a time, and likely refuses a third bar.
  const isOn = new Set((state.openPaddock?.checked ?? []).map((k) => k + 1))
  const ordered = [...clicks.filter((c) => isOn.has(c)), ...clicks.filter((c) => !isOn.has(c))]
  for (const gauge of ordered) {
    const now0 = await readOpenBars(client)
    // Another paddock opened since (the player browsing the enclos): the click would land there.
    if (now0?.index !== paddock) return { ok: false, error: `paddock ${paddock} no longer open (open: ${now0?.index})`, calls }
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
    let seen = false
    for (let t = 0; t < 15 && !seen; t++) {
      await sleep(opts.gapMs ?? 1000)
      const now = await readOpenBars(client)
      seen = now?.index === paddock && JSON.stringify(now.checked) !== before
    }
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
    return { ok: true, calls: [{ what: `dry: rename ${ride.name} → ${name} (source ${source})`, result: null }] }
  // The game's own path: the opener shows the window (creating it if the breeding window was
  // reopened) aimed at the ride. It ignores a window that is already showing, so then fall back
  // to aiming that one with Init(3).
  let dlgAddr = await openRenameWindow(client, uuid, ride.name, source, calls)
  const aimed = dlgAddr !== undefined
  dlgAddr ??= await client.liveInstance(ACTIONS.renameTarget.klass).catch(() => undefined)
  if (!dlgAddr) return { ok: false, error: 'could not open the rename window', calls }
  const call = async (a: { klass: string; method: string; sig: readonly string[] }, args: unknown[]) => {
    const r = await client.rpc({ cmd: 'call', klass: a.klass, method: a.method, this: dlgAddr, argc: args.length, sig: a.sig, args })
    calls.push({ what: `${a.method}(${args.map((x) => JSON.stringify(x)).join(', ')})`, result: r })
    return r.ok === true
  }
  if (!aimed) {
    if (!(await call(ACTIONS.renameTarget, [source, uuid, ride.name])))
      return { ok: false, error: 'rename target failed', calls }
    const check = await client.dump({ addr: dlgAddr }, 1)
    if (check.m_rideId !== uuid) return { ok: false, error: 'rename window did not take the ride', calls }
  }
  if (!(await call(ACTIONS.renameText, [name]))) return { ok: false, error: 'rename text failed', calls }
  if (!(await call(ACTIONS.renameSend, []))) return { ok: false, error: 'rename send failed', calls }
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
  openMating: { klass: 'Core.UILogic.Breeding.BreedingUi', method: 'OpenMatingTab', sig: [] as string[] },
  openPaddock: { klass: 'Core.UILogic.Breeding.BreedingUi', method: 'OpenPaddockTab', sig: ['System.Int32'] },
  setRide: { klass: 'Core.UILogic.Breeding.MatingUi', method: 'TrySetRide', sig: ['mh'] },
  action: { klass: 'Core.UILogic.Breeding.MatingUi', method: 'OnBreedingAction', sig: [] as string[] },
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
  openCloning: { klass: 'Core.UILogic.Breeding.BreedingUi', method: 'OpenCloningTab', sig: [] as string[] },
  setRide: { klass: 'Core.UILogic.Breeding.CloningUi', method: 'TrySetRide', sig: ['mh'] },
  action: { klass: 'Core.UILogic.Breeding.CloningUi', method: 'OnBreedingAction', sig: [] as string[] },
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
interface LabTab {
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
  readonly result: (client: BridgeClient, tab: Json) => Promise<unknown>
}

export interface BreedOutcome extends MoveOutcome {
  /** What the mating window reported as the result (raw field values), when it got one. */
  readonly result?: ReadonlyArray<unknown>
  /** What happened with the Animakina, when a sex was asked. */
  readonly makina?: unknown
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

export interface CloneOutcome extends MoveOutcome {
  readonly result?: CloneResult
}

/**
 * The tab of this class that belongs to this breeding window (`m_breedingUi`). Another MatingUi
 * lives in the heap with a native object too but no owner (seen 2026-12-15): rides set there show
 * nowhere. The same check is used for every tab.
 */
const labTabOf = async (client: BridgeClient, klass: string, breedingUi: string): Promise<string | undefined> => {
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

const MATING_TAB: LabTab = {
  name: 'mating',
  klass: MATING.matingUi,
  open: MATING.openMating,
  setRide: MATING.setRide,
  action: MATING.action,
  reset: MATING.reset,
  done: DONE,
  error: ERROR,
  result: async (_client, o) => MATING.results.map((k) => o[k])
}

const CLONING_TAB: LabTab = {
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
}) => Promise<{ readonly ok: boolean; readonly note?: unknown }>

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
  setChecked: { klass: 'Core.UILogic.Components.Figma.Switch', method: 'set_isChecked', sig: ['System.Boolean'] },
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

/** Every makina stack in the breeding inventory (Animakinas and Optimakinas). */
export async function readMakinas(client: BridgeClient): Promise<MakinaStack[]> {
  const F = LAYOUT.fill
  const { list } = await breedingStorage(client)
  const out: MakinaStack[] = []
  for (const it of listItems(await client.dump({ addr: list }, 2, 256))) {
    const entry = addrOf(it)
    if (!entry) continue
    const o = await client.dump({ addr: entry }, 3, 1)
    if (o.$type !== F.entry) continue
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

/** The breeding inventory's Animakina stacks (makina items with the choose-the-sex effect). */
export async function readAnimakinas(client: BridgeClient): Promise<Array<{ entry: string; id: number; qty: number }>> {
  return (await readMakinas(client)).filter((m) => m.sexChoice).map(({ entry, id, qty }) => ({ entry, id, qty }))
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
    if (!all.length) return { ok: false, note: { optimakina: 'none in the inventory' } }
    const choice = ask ? optimakinaStacks(all, ask) : { use: all }
    const stacks = choice.use
    if (!stacks.length)
      return {
        ok: false,
        note: {
          optimakina: choice.why ?? 'none in the inventory',
          targetGen: ask?.targetGen ?? null,
          ahead: ask?.ahead.length ?? 0,
          stock: all.map((s) => ({ gen: s.gen, qty: s.qty }))
        }
      }
    const tried: unknown[] = []
    for (const [i, stack] of stacks.entries()) {
      if (i > 0 && !(await replace())) return { ok: false, note: { optimakina: 'pair refused after a try', tried } }
      let o = await read(self)
      for (let t = 0; t < 10 && o[ANIMAKINA.useful] !== false; t++) {
        await sleep(300)
        o = await read(self)
      }
      if (o[ANIMAKINA.useful] !== false) return { ok: false, note: { optimakina: 'preview not fresh', tried } }
      if (!(await call(ANIMAKINA.equip, self, [{ obj: stack.entry }]))) return { ok: false, note: { optimakina: 'equip failed', tried } }
      for (let t = 0; t < 12; t++) {
        await sleep(500)
        o = await read(self)
        if (o[ANIMAKINA.useful] === true) break
      }
      if (o[ANIMAKINA.useful] === true) return { ok: true, note: { optimakina: stack.id, gen: stack.gen, left: stack.qty - 1, tried } }
      tried.push({ id: stack.id, gen: stack.gen })
    }
    return { ok: false, note: { optimakina: 'refused by the game for this cross', tried } }
  }

/** The prepare step that equips an Animakina and sets the child's sex. */
const animakinaStep =
  (sex: 'M' | 'F'): LabPrepare =>
  async ({ client, self, call, read }) => {
    const stacks = await readAnimakinas(client)
    if (!stacks.length) return { ok: false, note: { makina: 'none in the inventory' } }
    const stack = stacks[0]!
    if (!(await call(ANIMAKINA.equip, self, [{ obj: stack.entry }]))) return { ok: false, note: { makina: 'equip failed' } }
    // The server's preview decides whether the makina applies to this cross.
    let o: Json = {}
    for (let t = 0; t < 16; t++) {
      await sleep(500)
      o = await read(self)
      if (o[ANIMAKINA.canChoose] === true) break
    }
    if (o[ANIMAKINA.canChoose] !== true)
      return { ok: false, note: { makina: 'refused by the game for this cross', useful: o[ANIMAKINA.useful] ?? null, item: stack.id } }
    // The sex switch: read from the live window, checked by type and name before any call.
    const raw = await client.rpc({ cmd: 'readmem', addr: `0x${(BigInt(self) + ANIMAKINA.switchOffset).toString(16)}`, len: 8 })
    const sw = typeof raw.hex === 'string' ? `0x${Buffer.from(raw.hex, 'hex').readBigUInt64LE().toString(16)}` : '0x0'
    if (sw === '0x0') return { ok: false, note: { makina: 'no sex switch' } }
    const swObj = await client.dump({ addr: sw }, 1, 1)
    if (swObj.$type !== ANIMAKINA.switchType || swObj.m_Name !== ANIMAKINA.switchName)
      return { ok: false, note: { makina: `sex switch not found (${String(swObj.$type)} ${String(swObj.m_Name)})` } }
    const want = sex === SWITCH_CHECKED_IS
    if (swObj[ANIMAKINA.checked] !== want && !(await call(ANIMAKINA.setChecked, sw, [want])))
      return { ok: false, note: { makina: 'sex switch refused' } }
    await sleep(300)
    const after = await client.dump({ addr: sw }, 1, 1)
    if (after[ANIMAKINA.checked] !== want) return { ok: false, note: { makina: 'sex switch did not move' } }
    return { ok: true, note: { makina: stack.id, left: stack.qty - 1, sex, checked: want } }
  }

/**
 * Put two rides through one tab of the game's breeding window, as a player would: switch the open
 * window to that tab, put each ride in a slot, press Validate, wait for the result, then switch
 * back to the paddock that was open. Both rides must be in the stable (the client's own objects are
 * used, never an address it did not list). Refuses rather than presses Validate unless the tab
 * shows exactly these two rides in state Preview, so the game's own checks decide.
 */
async function labRun(
  client: BridgeClient,
  tab: LabTab,
  a: string,
  b: string,
  opts: { dryRun?: boolean; waitMs?: number; prepare?: LabPrepare | ReadonlyArray<LabPrepare> }
): Promise<MoveOutcome & { result?: unknown; prepared?: unknown }> {
  const calls: Array<{ what: string; result: unknown }> = []
  if (a === b) return { ok: false, error: 'same ride twice', calls }
  const la = await locate(client, a)
  const lb = await locate(client, b)
  if (la.ride?.line !== 'stable') return { ok: false, error: `${a.slice(0, 8)} is not in the stable`, calls }
  if (lb.ride?.line !== 'stable') return { ok: false, error: `${b.slice(0, 8)} is not in the stable`, calls }
  const back = la.where.openIndex ?? 1
  if (opts.dryRun)
    return { ok: true, calls: [{ what: `dry: ${tab.name} ${a.slice(0, 8)} × ${b.slice(0, 8)}`, result: null }] }

  const ui = await client.liveInstance(MATING.breedingUi)
  const call = async (act: Act, self: string, args: unknown[]) => {
    const r = await client.rpc({ cmd: 'call', klass: act.klass, method: act.method, this: self, argc: args.length, sig: act.sig, args })
    calls.push({ what: `${act.method}(${args.map((x) => JSON.stringify(x)).join(', ')})`, result: r })
    return r.ok === true
  }
  const read = async (addr: string) => client.dump({ addr }, 1)

  try {
    if (!(await call(tab.open, ui, []))) return { ok: false, error: `${tab.name} tab did not open`, calls }
    let self: string | undefined
    for (let t = 0; t < 20 && !self; t++) {
      await sleep(500)
      self = await labTabOf(client, tab.klass, ui)
    }
    if (!self) return { ok: false, error: `${tab.name} tab did not show`, calls }

    // Start from empty slots: a leftover (a finished result, a ride a player put there) is cleared
    // through the reset the tab's own button calls.
    let o = await read(self)
    if (o[MATING.awaiting] === true) return { ok: false, error: `the ${tab.name} window is still waiting for a result`, calls }
    if (stateOf(o) !== 0) {
      if (!(await call(tab.reset, self, [null]))) return { ok: false, error: `${tab.name} reset failed`, calls }
      await sleep(500)
      o = await read(self)
      if (stateOf(o) !== 0) return { ok: false, error: `${tab.name} window not empty (state ${stateOf(o)})`, calls }
    }

    const aAddr = la.ride.addr
    const bAddr = lb.ride.addr
    const place = async (at: string): Promise<string | undefined> => {
      if (!(await call(tab.setRide, at, [{ obj: aAddr }]))) return 'first ride refused'
      await sleep(400)
      if (!(await call(tab.setRide, at, [{ obj: bAddr }]))) return 'second ride refused'
      await sleep(600)
      o = await read(at)
      return undefined
    }
    const refused = await place(self)
    if (refused) return { ok: false, error: refused, calls }
    // The first cross after a wave's moves finds the tab shown but not taking rides: both
    // TrySetRide calls return and the slots stay empty (state 0) — four runs in a row. Placing them
    // again after a pause did not help; what worked every time was the next attempt, which hands the
    // window back to the paddock tab and opens this tab anew. So do that once, here. Nothing is in
    // the slots, so it is safe.
    if (stateOf(o) === 0) {
      await call(MATING.openPaddock, ui, [back])
      for (let t = 0; t < 20; t++) {
        if (await client.liveInstance(LAYOUT.paddockUi).then(() => true, () => false)) break
        await sleep(500)
      }
      if (!(await call(tab.open, ui, []))) return { ok: false, error: `${tab.name} tab did not reopen`, calls }
      self = undefined
      for (let t = 0; t < 20 && !self; t++) {
        await sleep(500)
        self = await labTabOf(client, tab.klass, ui)
      }
      if (!self) return { ok: false, error: `${tab.name} tab did not show again`, calls }
      o = await read(self)
      if (stateOf(o) !== 0) return { ok: false, error: `${tab.name} window not empty after reopening (state ${stateOf(o)})`, calls }
      const again = await place(self)
      if (again) return { ok: false, error: again, calls }
    }
    const inSlots = await slotRides(client, o)
    if (stateOf(o) !== PREVIEW || !inSlots.includes(la.ride.addr) || !inSlots.includes(lb.ride.addr)) {
      await call(tab.reset, self, [null])
      return { ok: false, error: `the game refused the pair (state ${stateOf(o)})`, calls }
    }

    // Optional steps before Validate (a makina, the child's sex), tried in order until one takes.
    // A step the game refuses: the slots are reset and the two rides put back, so the next step —
    // or the cross itself, without a makina — starts from a clean preview.
    const at = self
    let replaceError: string | undefined
    const replace = async (): Promise<boolean> => {
      if (!(await call(tab.reset, at, [null]))) return (replaceError = `${tab.name} reset failed`), false
      await sleep(500)
      if (!(await call(tab.setRide, at, [{ obj: aAddr }]))) return (replaceError = 'first ride refused'), false
      await sleep(400)
      if (!(await call(tab.setRide, at, [{ obj: bAddr }]))) return (replaceError = 'second ride refused'), false
      await sleep(600)
      o = await read(at)
      const again = await slotRides(client, o)
      if (stateOf(o) !== PREVIEW || !again.includes(aAddr) || !again.includes(bAddr)) {
        await call(tab.reset, at, [null])
        replaceError = `the game refused the pair (state ${stateOf(o)})`
        return false
      }
      return true
    }
    const steps = opts.prepare ? (Array.isArray(opts.prepare) ? opts.prepare : [opts.prepare as LabPrepare]) : []
    const notes: unknown[] = []
    for (const step of steps) {
      const pr = await step({ client, self: at, call, read, replace })
      notes.push(pr.note)
      if (pr.ok) break
      if (!(await replace())) return { ok: false, error: replaceError ?? 'replace failed', calls, prepared: notes }
    }
    const prepared: unknown = steps.length === 0 ? undefined : notes.length === 1 ? notes[0] : notes

    if (!(await call(tab.action, self, []))) return { ok: false, error: 'validate failed', calls }
    const deadline = Date.now() + (opts.waitMs ?? 30_000)
    let state: number | undefined
    do {
      await sleep(1000)
      o = await read(self)
      state = stateOf(o)
    } while (state !== tab.done && state !== tab.error && Date.now() < deadline)
    const result = state === tab.done ? await tab.result(client, o).catch(() => undefined) : undefined
    if (state !== tab.done)
      return { ok: false, error: state === tab.error ? 'the game answered with an error' : 'no result in time', calls, prepared }
    await call(tab.action, self, []) // done → the button resets the slots for the next pair
    return { ok: true, calls, result, prepared }
  } finally {
    // Always hand the window back on the paddock it showed, so reads and moves carry on.
    await call(MATING.openPaddock, ui, [back]).catch(() => false)
    for (let t = 0; t < 20; t++) {
      if (await client.liveInstance(LAYOUT.paddockUi).then(() => true, () => false)) break
      await sleep(500)
    }
  }
}

/** Breed two rides through the game's mating tab (see labRun). */
export async function breedRides(
  client: BridgeClient,
  a: string,
  b: string,
  opts: { dryRun?: boolean; waitMs?: number; sex?: 'M' | 'F'; optimakina?: boolean | OptimakinaAsk } = {}
): Promise<BreedOutcome> {
  // An Optimakina first when allowed (only one makina per cross: +20% on the target generation
  // beats picking the sex); the Animakina when none is left, none is owed to this cross, or the
  // game refuses them all. `optimakina: true` tries every stack whatever the cross.
  const prepare: LabPrepare[] = [
    ...(opts.optimakina ? [optimakinaStep(opts.optimakina === true ? undefined : opts.optimakina)] : []),
    ...(opts.sex ? [animakinaStep(opts.sex)] : [])
  ]
  const r = await labRun(client, MATING_TAB, a, b, {
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(opts.waitMs ? { waitMs: opts.waitMs } : {}),
    ...(prepare.length ? { prepare } : {})
  })
  return {
    ok: r.ok,
    calls: r.calls,
    ...(r.error ? { error: r.error } : {}),
    ...(Array.isArray(r.result) ? { result: r.result } : {}),
    ...(r.prepared !== undefined ? { makina: r.prepared } : {})
  }
}

/**
 * Clone two stérile rides through the game's cloning tab (see labRun). The game keeps one ride —
 * under the same name, as a fertile one — and the other is gone; `result` is the ride it kept, as
 * the cloning window shows it.
 */
export async function cloneRides(
  client: BridgeClient,
  a: string,
  b: string,
  opts: { dryRun?: boolean; waitMs?: number } = {}
): Promise<CloneOutcome> {
  const r = await labRun(client, CLONING_TAB, a, b, opts)
  return { ok: r.ok, calls: r.calls, ...(r.error ? { error: r.error } : {}), ...(r.result ? { result: r.result as CloneResult } : {}) }
}

/**
 * Rides the stable lists that were not in `before`: the children of a breeding. Stable only: a
 * survey also lists the closed paddocks' rides, which a stable-and-open-paddock read never had.
 */
export const newRides = (state: BridgeState, before: ReadonlySet<string>) =>
  state.rides.filter((r) => r.location.kind === 'stable' && !before.has(r.uuid)).map((r) => r.uuid)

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

/** An extract stack in the breeding window's inventory panel. */
export interface ExtractStack extends Extract {
  readonly uid: number
  /** The client's `me` entry (read-only use: its item data and display ref). */
  readonly entry: string
  readonly data: string
  readonly ref: string
}

const breedingStorage = async (client: BridgeClient) => {
  const F = LAYOUT.fill
  const owner = await client.liveInstance(F.breedingUi)
  const r = await client.rpc({ cmd: 'objdump', klass: F.storage, depth: 1, maxInstances: 16, maxItems: 1 })
  const st = (Array.isArray(r.objects) ? (r.objects as Json[]) : []).find((o) => addrOf(o[F.owner]) === owner)
  const storage = addrOf(st)
  const list = addrOf(st?.[F.items])
  if (!storage || !list) throw layoutChanged('breeding inventory panel (StorageUI.m_owner / m_itemsInventoryItems)')
  return { storage, list }
}

/**
 * Every extract stack the player carries: item type 326, one paddock-gauge effect naming the bar,
 * the amount per item and the cap (2026-12-15: 36 stacks, caps 80000 / 140000 / 180000 / 0).
 */
export async function readExtracts(client: BridgeClient): Promise<ExtractStack[]> {
  const F = LAYOUT.fill
  const { list } = await breedingStorage(client)
  const out: ExtractStack[] = []
  for (const it of listItems(await client.dump({ addr: list }, 2, 256))) {
    const entry = addrOf(it)
    if (!entry) continue
    const o = await client.dump({ addr: entry }, 3, 1)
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
        entry,
        data: addrOf(data) as string,
        ref: addrOf(o[F.ref]) as string
      })
    }
  }
  return out
}

/**
 * Pour extracts into the OPEN paddock the way the game's fill window does: build the window's item
 * list (a copy of the inventory list holding fresh `me` entries with the wanted quantity, pointing at
 * the real item data), open it with ghd.bfgb(cdw) (gjw.blij(cep) before 2026-12-15), ask the server for its simulation, then
 * PaddockGaugeFillUi.OnApply. Verified 2026-12-15 (24 fills, e.g. 1 × 6000 Slapper: 81440 → 87440).
 * The new list and entries are pinned by `newobj` (a few hundred bytes per fill).
 */
export async function fillPaddock(
  client: BridgeClient,
  paddock: number,
  items: ReadonlyArray<{ readonly id: number; readonly qty: number }>,
  stock: ReadonlyArray<ExtractStack>
): Promise<MoveOutcome & { readonly before?: Record<number, number>; readonly after?: Record<number, number> }> {
  const F = LAYOUT.fill
  const calls: Array<{ what: string; result: unknown }> = []
  const barsOf = (s: BridgeState) => Object.fromEntries((s.openPaddock?.bars ?? []).map((b) => [b.kind, b.value]))
  const state = await readBridgeState(client)
  if (state.openPaddock?.index !== paddock) return { ok: false, error: `paddock ${paddock} is not open`, calls }
  const before = barsOf(state)
  const { storage, list } = await breedingStorage(client)
  const paddockUi = await client.liveInstance(LAYOUT.paddockUi)
  let mine: string | undefined
  for (const want of items) {
    const s = stock.find((x) => x.id === want.id)
    if (!s) return { ok: false, error: `extract ${want.id} not carried`, calls }
    if (want.qty > s.qty) return { ok: false, error: `extract ${want.id}: ${want.qty} wanted, ${s.qty} carried`, calls }
    const fake = await client.rpc({ cmd: 'newobj', klass: F.entry, fields: { [F.qty]: want.qty, [F.data]: { obj: s.data }, [F.ref]: { obj: s.ref } } })
    if (fake.ok !== true || typeof fake.addr !== 'string') return { ok: false, error: 'newobj entry failed', calls: [...calls, { what: 'newobj', result: fake }] }
    if (!mine) {
      // A copy of the inventory list gives a List of the right element type; then swap its entry.
      const idx = listItems(await client.dump({ addr: list }, 2, 256)).findIndex((x) => addrOf(x) === s.entry)
      const g = await client.rpc({ cmd: 'call', klass: '@this', method: 'GetRange', this: list, argc: 2, args: [Math.max(0, idx), 1] })
      if (g.ok !== true || typeof g.returned !== 'string') return { ok: false, error: 'copy of the item list failed', calls: [...calls, { what: 'GetRange', result: g }] }
      mine = g.returned
      const r = await client.rpc({ cmd: 'call', klass: '@this', method: 'set_Item', this: mine, argc: 2, args: [0, { obj: fake.addr }] })
      if (r.ok !== true) return { ok: false, error: 'set_Item failed', calls: [...calls, { what: 'set_Item', result: r }] }
    } else {
      const r = await client.rpc({ cmd: 'call', klass: '@this', method: 'Add', this: mine, argc: 1, args: [{ obj: fake.addr }] })
      if (r.ok !== true) return { ok: false, error: 'Add failed', calls: [...calls, { what: 'Add', result: r }] }
    }
    calls.push({ what: `item ${want.id} × ${want.qty}`, result: { uid: s.uid } })
  }
  if (!mine) return { ok: true, already: true, calls }
  const req = await client.rpc({ cmd: 'newobj', klass: F.request })
  if (typeof req.addr !== 'string') return { ok: false, error: 'newobj request failed', calls }
  const c = await client.rpc({ cmd: 'call', klass: F.request, method: '.ctor', this: req.addr, argc: 3, sig: ['System.Collections.Generic.List`1', 'Core.UILogic.Inventory.Uis.StorageUI', LAYOUT.paddockUi], args: [{ obj: mine }, { obj: storage }, { obj: paddockUi }] })
  if (c.ok !== true) return { ok: false, error: 'fill request ctor failed', calls: [...calls, { what: 'cep.ctor', result: c }] }
  const service = addrOf(await client.dump({ klass: F.service }, 0))
  if (!service) return { ok: false, error: 'no fill window service', calls }
  const o = await client.rpc({ cmd: 'call', klass: F.service, method: F.opener, this: service, argc: 1, sig: [F.request], args: [{ obj: req.addr }] })
  calls.push({ what: `${F.service}.${F.opener}(request)`, result: o })
  if (o.ok !== true) return { ok: false, error: 'fill window did not open', calls }
  await sleep(600)
  const w = await client.liveInstance(F.window).catch(() => undefined)
  if (!w) return { ok: false, error: 'no live fill window', calls }
  const sim = await client.rpc({ cmd: 'call', klass: F.window, method: 'SendSimulationRequest', this: w, argc: 0, args: [] })
  calls.push({ what: 'SendSimulationRequest()', result: sim })
  let simulated = false
  for (let t = 0; t < 12 && !simulated; t++) {
    await sleep(400)
    const dict = (await client.dump({ addr: w }, 2))[F.results] as Json | null
    simulated = Number(dict?._count) > 0
  }
  if (!simulated) return { ok: false, error: 'the server sent no simulation', calls }
  const a = await client.rpc({ cmd: 'call', klass: F.window, method: 'OnApply', this: w, argc: 1, sig: ['UnityEngine.UIElements.VisualElement'], args: [{ obj: w }] })
  calls.push({ what: 'OnApply()', result: a })
  if (a.ok !== true) return { ok: false, error: 'apply failed', calls }
  for (let t = 0; t < 16; t++) {
    await sleep(500)
    const s = await readBridgeState(client)
    if (s.openPaddock?.index !== paddock) continue
    const after = barsOf(s)
    if (Object.keys(after).some((k) => (after[Number(k)] ?? 0) > (before[Number(k)] ?? 0))) return { ok: true, calls, before, after }
  }
  return { ok: false, error: 'no bar rose after the apply', calls, before }
}

export interface RefuelOutcome {
  readonly ok: boolean
  readonly error?: string
  readonly filled: ReadonlyArray<{ readonly kind: number; readonly from: number; readonly to: number }>
  readonly short: Readonly<Record<number, number>>
  /** The inventory panel listed no extract at all: a panel we could not read, not an empty stock. */
  readonly unreadable?: boolean
  /** The open paddock's bars read before a fill that failed, by bar kind (for the log). */
  readonly before?: Readonly<Record<number, number>>
  readonly calls: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
}

/**
 * Refuel one paddock: open it, top every bar at or below `at` back up to `to` (planRefuel: one fill
 * per cap tier, cheapest first), then reopen the paddock that was open. Spends inventory items.
 */
export async function refuelPaddock(
  client: BridgeClient,
  paddock: number,
  opts: { readonly to?: number; readonly at?: number; readonly dryRun?: boolean } = {}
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
  if (back !== paddock && !(await select(paddock))) return done({ ok: false, error: `paddock ${paddock} did not open`, filled: [], short: {} })
  try {
    let state = await readBridgeState(client)
    const start = state.openPaddock?.bars ?? []
    let stock = await readExtracts(client)
    // 2026-12-16: just before a client freeze the panel listed a single mount item and no extract,
    // and both refuels then rested an hour on a false "short". No stack at all means unreadable.
    if (stock.length === 0)
      return done({ ok: false, error: 'the inventory panel lists no extract at all (unreadable)', filled: [], short: {}, unreadable: true })
    const plan = planRefuel(start, stock, opts)
    if (opts.dryRun || plan.passes.length === 0)
      return done({ ok: true, filled: [], short: plan.short })
    for (const pass of plan.passes) {
      const out = await fillPaddock(client, paddock, pass, stock)
      calls.push(...out.calls)
      if (!out.ok) return done({ ok: false, error: out.error, filled: [], short: plan.short, ...('before' in out && out.before ? { before: out.before } : {}) })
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

export { REFUEL_AT, REFUEL_TO }
