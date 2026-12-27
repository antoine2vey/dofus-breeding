// A small Dofus behind the bridge's own protocol: the stable and paddock lists, the mating and
// cloning tabs, the makina slot and the idle detector, with latencies. It answers what the
// companion reads and calls, and keeps what the server really did, for the tests to assert on.
import { createServer, type Server, type Socket } from 'node:net'
import { CLONING, createBridgeClient, LAYOUT, MATING } from '../packages/live/src/bridge.js'
import { MARKET_LAYOUT } from '../packages/live/src/market.js'
import { Heap } from './fake-heap.js'

type Json = Record<string, unknown>

/** Milliseconds between a call and what the client shows of it. */
export interface Latency {
  /** A call waits for the next frame. */
  readonly frame: number
  /** The open paddock's index follows the tab click. */
  readonly select: number
  /** Then its list and bars are swapped in. */
  readonly load: number
  /** A double-clicked ride shows on the other side. */
  readonly move: number
  readonly gauge: number
  /** The mating or cloning tab shows. */
  readonly tab: number
  /** The server's preview after a slot changed. */
  readonly preview: number
  /** The result after Validate. */
  readonly result: number
}
export const FAST: Latency = {
  frame: 1,
  select: 5,
  load: 15,
  move: 20,
  gauge: 20,
  tab: 10,
  preview: 20,
  result: 30
}

export interface FakeRide {
  readonly uuid: string
  readonly sex: 'M' | 'F'
  /** 0 = étable. */
  at: number
  fertile: boolean
  readonly colourId: number
}
interface Listed {
  readonly uuid: string
  readonly addr: string
}

const UI = {
  paddock: '0x10000',
  inventory: '0x11800',
  bag: '0x11900',
  stableLine: '0x11000',
  paddockLine: '0x12000',
  tabs: '0x13000',
  service: '0x14000',
  counts: '0x15000',
  breeding: '0x20000',
  mating: '0x21000',
  strayMating: '0x22000',
  cloning: '0x23000',
  slots: '0x24000',
  slotA: '0x25000',
  slotB: '0x26000',
  storage: '0x30000',
  items: '0x31000',
  sexSwitch: '0x32000',
  detector: '0x40000',
  delegate: '0x41000'
}
const TIMERS = [0x50, 0x58, 0x60]
const CTS = 'System.Threading.CancellationTokenSource'
const ref = (addr: string) => ({ $addr: addr })
const list = (items: ReadonlyArray<unknown>) => ({ _size: items.length, _items: { items } })
const dict = (entries: ReadonlyArray<readonly [unknown, unknown]>) => ({
  _count: entries.length,
  _entries: { items: entries.map(([key, value]) => ({ key, value, next: -1 })) }
})
const le = (n: number | bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const imm = (v: number) => [0xb9, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]
const code = (offsets: number[]) =>
  Buffer.from([
    ...offsets.flatMap((o) => [0x48, 0x89, 0x5f, o]),
    ...imm(1_200_000),
    ...imm(1_800_000)
  ])

export class FakeGame {
  readonly rides = new Map<string, FakeRide>()
  readonly bars = new Map<number, Set<number>>()
  open = 1
  /** Every double-click that reached the server, in order. */
  readonly clicked: string[] = []
  /** The most rides any paddock ever held. */
  fullest = 0
  /** What was sent with Validate, in order. */
  readonly validated: Array<{
    a: string
    b: string
    makina: number | null
    sex: 'M' | 'F' | null
  }> = []
  resets = 0
  idleResets = 0
  shown: 'paddock' | 'mating' | 'cloning' = 'paddock'

  /** Double-clicks taken while others are under way; the rest are lost, as gauge clicks were. */
  clicksAtOnce = Number.POSITIVE_INFINITY
  /** Clicks the game drops (by ride) and rides that land late. */
  readonly dropOnce = new Set<string>()
  readonly moveDelay = new Map<string, number>()
  /** What the stable list does while a mating or cloning tab is shown. */
  underTab: 'live' | 'frozen' | 'gone' = 'gone'
  /** Makinas (item id) the server never calls useful. */
  readonly useless = new Set<number>()
  /** Rides the game will not mate (it leaves the slot empty). */
  readonly refused = new Set<string>()
  /** A ride the player puts in the second slot, over ours, before Validate. */
  intruder: string | undefined
  /** Validate is sent and nothing comes back for this ride's cross; the cross takes place or not. */
  readonly silent = new Map<string, 'crossed' | 'nothing'>()
  /** Rides whose cross gives two children. */
  readonly twins = new Set<string>()
  makinas: Array<{ id: number; qty: number; gen: number; sexChoice: boolean }> = []
  /** The sex a child gets when none is chosen; and what the switch really does. */
  nextSex: 'M' | 'F' = 'M'
  switchWorks = true
  /** Opening a tab this many times shows one that takes no ride. */
  deafTabs = 0

  private seq = 0x1000000
  private stable: Listed[] = []
  private paddock: Listed[] = []
  private readonly at = new Map<string, string>()
  private info = '0x50000'
  private pending = 0
  private tabReady = false
  private deaf = false
  private state = 0
  private awaiting = false
  private slots: Array<string | null> = [null, null]
  private makina: { id: number; gen: number; sexChoice: boolean } | null = null
  private useful = false
  private checked = false
  private results: Array<string | null> = [null, null]
  private kept: string | null = null
  private timers = [0x700100, 0x700200, 0x700300]
  private server: Server | undefined
  private readonly sockets: Socket[] = []
  /** What market.ts reads of the character: free to leave. */
  private readonly heap = new Heap(0x20000000n)
  private readonly services = new Map<string, bigint>()
  private readonly breedingUi: bigint

  constructor(
    readonly pens = 5,
    readonly lat: Latency = FAST
  ) {
    for (let i = 1; i <= pens; i++) this.bars.set(i, new Set())
    const { player, fight, window, windows } = MARKET_LAYOUT
    this.heap.define(player.service, [...player.held])
    this.heap.define(fight.service, [fight.fight])
    for (const name of [player.service, fight.service])
      this.services.set(name, this.heap.make(name))
    const { hub, klass } = windows.paddocks
    this.heap.define(klass, [window.open])
    this.heap.define(hub, [window.registry])
    this.breedingUi = this.heap.make(klass, { [window.open]: true })
    const registry = this.heap.dict([[1, this.breedingUi]])
    this.services.set(hub, this.heap.make(hub, { [window.registry]: registry }))
  }

  // ── what the server holds ──

  add(over: Partial<FakeRide> = {}): FakeRide {
    const n = this.rides.size + 1
    const r: FakeRide = {
      uuid: `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`,
      sex: n % 2 ? 'M' : 'F',
      at: 0,
      fertile: true,
      colourId: 20,
      ...over
    }
    this.rides.set(r.uuid, r)
    this.reload()
    return r
  }
  many(n: number, over: Partial<FakeRide> = {}): string[] {
    return Array.from({ length: n }, () => this.add(over).uuid)
  }
  /** The player puts a ride elsewhere; the lists show it at once. */
  rehouse(uuid: string, paddock: number) {
    this.rides.get(uuid)!.at = paddock
    this.reload()
  }
  where(uuid: string): number | undefined {
    return this.rides.get(uuid)?.at
  }
  in(paddock: number): string[] {
    return [...this.rides.values()].filter((r) => r.at === paddock).map((r) => r.uuid)
  }

  /** The window alone: what it showed stays in memory. */
  set windowOpen(open: boolean) {
    const { window, windows } = MARKET_LAYOUT
    this.heap.set(this.breedingUi, windows.paddocks.klass, window.open, open)
  }

  // ── what the client shows ──

  private entry(uuid: string): Listed {
    this.seq += 0x100
    const addr = `0x${this.seq.toString(16)}`
    this.at.set(addr, uuid)
    return { uuid, addr }
  }
  /** Both lists from the server, as when a paddock is loaded: new objects for its rides. */
  private reload() {
    const held = new Map(this.stable.map((e) => [e.uuid, e]))
    this.stable = this.in(0).map((u) => held.get(u) ?? this.entry(u))
    this.paddock = this.in(this.open).map((u) => this.entry(u))
    this.seq += 0x100
    this.info = `0x${this.seq.toString(16)}`
  }
  private later(ms: number, f: () => void) {
    setTimeout(f, ms)
  }
  private alive(addr: string): boolean {
    if (addr === UI.paddock) return this.shown === 'paddock' || this.underTab !== 'gone'
    return true
  }

  private select(paddock: number) {
    this.later(this.lat.select, () => {
      this.open = paddock
      this.later(this.lat.load, () => {
        if (this.open === paddock) this.reload()
      })
    })
  }

  private doubleClick(addr: string) {
    const uuid = this.at.get(addr)
    if (!uuid) return
    if (this.pending >= this.clicksAtOnce || this.dropOnce.delete(uuid)) return
    this.clicked.push(uuid)
    this.pending++
    this.later(this.moveDelay.get(uuid) ?? this.lat.move, () => {
      this.pending--
      const r = this.rides.get(uuid)!
      // A toggle: a second click takes the ride back where it was.
      if (r.at !== 0) r.at = 0
      else if (this.in(this.open).length < 10) r.at = this.open
      else return
      this.fullest = Math.max(this.fullest, this.in(this.open).length)
      this.stable = this.stable.filter((e) => e.uuid !== uuid)
      this.paddock = this.paddock.filter((e) => e.uuid !== uuid)
      if (r.at === 0) this.stable.push(this.entry(uuid))
      else if (r.at === this.open) this.paddock.push(this.entry(uuid))
    })
  }

  private showTab(tab: 'mating' | 'cloning') {
    this.shown = tab
    this.tabReady = false
    this.deaf = this.deafTabs > 0
    if (this.deaf) this.deafTabs--
    this.clear()
    this.later(this.lat.tab, () => {
      this.tabReady = true
    })
  }
  private clear() {
    this.state = 0
    this.awaiting = false
    this.slots = [null, null]
    this.makina = null
    this.useful = false
  }
  private preview() {
    this.later(this.lat.preview, () => {
      if (this.state === 1) this.useful = !!this.makina && !this.useless.has(this.makina.id)
    })
  }
  private setRide(addr: string) {
    const uuid = this.at.get(addr)
    const i = this.slots.indexOf(null)
    if (this.deaf || !uuid || i < 0 || this.refused.has(uuid)) return
    this.slots[i] = addr
    if (this.slots.every((s) => s)) {
      this.state = 1
      this.preview()
      const other = this.stable.find((e) => e.uuid === this.intruder)
      if (other) this.later(100, () => this.slots.splice(1, 1, other.addr))
    }
  }
  private action() {
    if (this.state === 2) {
      this.resets++
      return this.clear()
    }
    if (this.state !== 1 || this.awaiting) return
    this.awaiting = true
    const [a, b] = this.slots.map((s) => this.at.get(s!)!) as [string, string]
    const chosen = this.makina?.sexChoice && this.useful ? (this.checked ? 'M' : 'F') : null
    this.validated.push({ a, b, makina: this.makina?.id ?? null, sex: chosen })
    const stack = this.makinas.find((m) => m.id === this.makina?.id)
    if (stack) stack.qty--
    const silent = this.silent.get(a) ?? this.silent.get(b)
    this.later(this.lat.result, () => {
      if (silent === 'nothing') return
      if (this.shown === 'cloning') this.clone(a, b)
      else this.cross(a, b, chosen)
      if (silent) return
      this.awaiting = false
      this.state = 2
    })
  }
  private cross(a: string, b: string, chosen: 'M' | 'F' | null) {
    for (const u of [a, b]) this.rides.get(u)!.fertile = false
    const asked = chosen && !this.switchWorks ? (chosen === 'M' ? 'F' : 'M') : chosen
    // Like the game: a single child leaves the second name as the last twins wrote it.
    for (let i = 0; i < (this.twins.has(a) ? 2 : 1); i++) {
      const n = this.rides.size + 1
      const child: FakeRide = {
        uuid: `${String(n).padStart(8, '0')}-0000-4000-8000-00000000c111`,
        sex: asked ?? this.nextSex,
        at: 0,
        fertile: true,
        colourId: 21
      }
      this.rides.set(child.uuid, child)
      this.results[i] = child.uuid
      if (this.shown === 'paddock' || this.underTab === 'live')
        this.stable.push(this.entry(child.uuid))
    }
  }
  private clone(a: string, b: string) {
    this.rides.delete(b)
    this.rides.get(a)!.fertile = true
    this.kept = a
    if (this.shown === 'paddock' || this.underTab === 'live')
      this.stable = this.stable.filter((e) => e.uuid !== b)
  }

  // ── the bridge ──

  private object(addr: string): Json | undefined {
    const S = LAYOUT.service
    const uuid = this.at.get(addr)
    if (uuid) {
      const r = this.rides.get(uuid)
      const F = LAYOUT.ride
      return {
        $addr: addr,
        [F.uuid]: uuid,
        [F.name]: `r${uuid.slice(0, 8)}`,
        [F.family]: 'Dragodinde',
        [F.sex]: { v: r?.sex === 'F' ? 1 : 0 },
        [F.fertile]: r?.fertile ?? false,
        [F.line]: { v: r?.at ? 1 : 0 },
        [F.colourId]: r?.colourId ?? 0
      }
    }
    switch (addr) {
      case UI.paddock:
        return {
          $addr: addr,
          [LAYOUT.ui.stable]: ref(UI.stableLine),
          [LAYOUT.ui.paddock]: ref(UI.paddockLine),
          [LAYOUT.ui.info]: ref(this.info),
          [LAYOUT.ui.tabs]: ref(UI.tabs),
          [LAYOUT.ui.service]: ref(UI.service)
        }
      case UI.stableLine:
        return { [LAYOUT.line.list]: list(this.stable.map((e) => ref(e.addr))) }
      case UI.paddockLine:
        return { [LAYOUT.line.list]: list(this.paddock.map((e) => ref(e.addr))) }
      case UI.tabs:
        return dict([...this.bars.keys()].map((i) => [i, true]))
      case UI.service:
        return { [S.openPaddock]: this.open, [S.counts]: ref(UI.counts) }
      case UI.counts:
        return dict([...this.bars.keys()].map((i) => [i, this.in(i).length]))
      case this.info:
        return {
          [LAYOUT.info.gauges]: dict([1, 2, 3, 4, 5, 6].map((g) => [{ v: g }, 100_000])),
          [LAYOUT.info.active]: list([...this.bars.get(this.open)!].map((g) => ({ v: g })))
        }
      case UI.slots:
        return list([ref(UI.slotA), ref(UI.slotB)])
      case UI.slotA:
      case UI.slotB: {
        const held = this.slots[addr === UI.slotA ? 0 : 1]
        return { m_data: held ? ref(held) : null }
      }
      case UI.mating:
      case UI.cloning:
        return {
          $addr: addr,
          [MATING.owner]: ref(UI.breeding),
          [MATING.state]: { v: this.state },
          [MATING.awaiting]: this.awaiting,
          [MATING.slots]: ref(UI.slots),
          [MATING.results[0]]: this.results[0],
          [MATING.results[1]]: this.results[1],
          [CLONING.result]: this.kept
            ? ref(this.stable.find((e) => e.uuid === this.kept)!.addr)
            : null,
          m_isPreviewObjectUsefull: this.useful,
          m_canSelectGenderValue: this.useful && !!this.makina?.sexChoice
        }
      case UI.items:
        return list([]) // the panel on its cosmetics tab: the bag alone tells what is carried
      case UI.inventory:
        return { [LAYOUT.fill.bag.content]: ref(UI.bag) }
      case UI.bag: {
        const held = this.makinas.filter((m) => m.qty > 0)
        const place = (id: number, key: number) => {
          const bytes = Buffer.alloc(24)
          bytes.writeInt32LE(-1, 4)
          bytes.writeInt32LE(key, 8)
          bytes.writeBigUInt64LE(BigInt(`0x6${id}2`), 16)
          return { $hex: bytes.toString('hex') }
        }
        return { _count: held.length, _entries: { items: held.map((m, i) => place(m.id, i)) } }
      }
      case UI.sexSwitch:
        return {
          $type: 'Core.UILogic.Components.Figma.Switch',
          m_Name: 'switch_gender',
          m_isChecked: this.checked
        }
      case UI.delegate:
        return { m_target: { $addr: UI.detector, $type: 'idl' } }
      case UI.detector:
        return Object.fromEntries(
          this.timers.map((t, i) => [`t${i}`, { $type: CTS, $addr: `0x${t.toString(16)}` }])
        )
    }
    const m = this.makinas.find((x) => ['0', '1', '2'].some((end) => addr === `0x6${x.id}${end}`))
    if (m && addr.endsWith('2')) return { [LAYOUT.fill.bag.item]: ref(`0x6${m.id}0`) }
    if (m && addr.endsWith('0'))
      return {
        $addr: addr,
        $type: LAYOUT.fill.entry,
        [LAYOUT.fill.qty]: m.qty,
        [LAYOUT.fill.data]: {
          [LAYOUT.fill.template]: { typeId: 323, id: m.id },
          [LAYOUT.fill.effects]: ref(`0x6${m.id}1`)
        }
      }
    if (m)
      return list([
        { actionId: { v: 3837 }, value: m.gen },
        m.sexChoice ? { actionId: { v: 4069 }, value: 0 } : { actionId: { v: 3838 }, value: 20 }
      ])
    return undefined
  }

  private instances(klass: string): Json[] {
    const o = (addr: string) => this.object(addr) ?? { $addr: addr }
    const service = this.services.get(klass)
    if (klass === LAYOUT.fill.bag.service)
      return [
        {
          $addr: `0x${(service ?? 0n).toString(16)}`,
          [LAYOUT.fill.bag.inventory]: ref(UI.inventory)
        }
      ]
    if (service) return [{ $addr: `0x${service.toString(16)}` }]
    switch (klass) {
      case LAYOUT.paddockUi:
        return [o(UI.paddock)]
      case MATING.breedingUi:
        return [{ $addr: UI.breeding }]
      case MATING.matingUi: {
        const stray = { $addr: UI.strayMating, [MATING.owner]: null }
        return this.shown === 'mating' && this.tabReady ? [stray, o(UI.mating)] : [stray]
      }
      case CLONING.cloningUi:
        return this.shown === 'cloning' && this.tabReady ? [o(UI.cloning)] : []
      case LAYOUT.fill.storage:
        return [
          {
            $addr: UI.storage,
            [LAYOUT.fill.owner]: ref(UI.breeding),
            [LAYOUT.fill.items]: ref(UI.items)
          }
        ]
      case 'UnityEngine.InputSystem.InputManager': {
        const raw = Buffer.concat([le(0), le(1), le(BigInt(UI.delegate))])
        return [{ m_EventListeners: { $hex: raw.toString('hex') } }]
      }
    }
    return []
  }

  private memory(addr: bigint, len: number): Buffer {
    const held = this.heap.read(addr, len)
    if (held) return held
    const at = `0x${addr.toString(16)}`
    if (addr === BigInt(UI.mating) + 0x1a8n) return le(BigInt(UI.sexSwitch))
    if (addr === BigInt(UI.detector)) {
      const mem = Buffer.alloc(len)
      for (const [i, off] of TIMERS.entries()) mem.writeBigUInt64LE(BigInt(this.timers[i]!), off)
      return mem
    }
    if (at === '0x800000' || at === '0x800100') {
      const bytes = Buffer.alloc(len)
      code(at === '0x800000' ? TIMERS : TIMERS.slice(0, 2)).copy(bytes)
      return bytes
    }
    return le(this.alive(`0x${(addr - 0x10n).toString(16)}`) ? 1 : 0)
  }

  private call(m: Json): void {
    const args = (m.args as unknown[]) ?? []
    const obj = (args[0] as { obj?: string } | null)?.obj ?? ''
    switch (`${String(m.klass).split('.').pop()}.${String(m.method)}`) {
      case 'PaddockUi.OnPaddockSelected':
        this.select(Number(args[0]) + 1)
        return
      case 'BreedingLine.OnDoubleClick':
        this.doubleClick(obj)
        return
      case 'PaddockUi.OnGaugeClicked': {
        const bars = this.bars.get(this.open)!
        if (this.pending) return
        this.pending++
        this.later(this.lat.gauge, () => {
          this.pending--
          const g = Number(args[0])
          if (!bars.delete(g)) bars.add(g)
        })
        return
      }
      case 'BreedingUi.OpenMatingTab':
        this.showTab('mating')
        return
      case 'BreedingUi.OpenCloningTab':
        this.showTab('cloning')
        return
      case 'BreedingUi.OpenPaddockTab':
        this.clear()
        this.shown = 'paddock'
        this.reload()
        return
      case 'MatingUi.TrySetRide':
      case 'CloningUi.TrySetRide':
        this.setRide(obj)
        return
      case 'MatingUi.ResetDisplay':
      case 'CloningUi.ResetDisplay':
        this.resets++
        this.clear()
        return
      case 'MatingUi.OnBreedingAction':
      case 'CloningUi.OnBreedingAction':
        this.action()
        return
      case 'MatingUi.OnEquipObject':
        this.makina = this.makinas.find((x) => `0x6${x.id}0` === obj) ?? null
        this.preview()
        return
      case 'Switch.set_isChecked':
        this.checked = args[0] === true
        return
      case 'idl.reset':
        this.idleResets++
        this.timers = [this.timers[0]! + 1, this.timers[1]! + 1, this.timers[2]!]
        return
    }
    throw new Error(`fake game: no such method ${String(m.klass)}.${String(m.method)}`)
  }

  private answer(m: Json): Json {
    switch (m.cmd) {
      case 'ping':
        return { ok: true }
      case 'batch':
        return { ok: true, results: (m.cmds as Json[]).map((c) => this.answer(c)) }
      case 'objdump': {
        if (typeof m.klass === 'string') return { ok: true, objects: this.instances(m.klass) }
        const o = this.object(String(m.addr))
        return o ? { ok: true, objects: [o] } : { ok: false, error: `no object ${String(m.addr)}` }
      }
      case 'readmem':
        return {
          ok: true,
          hex: this.memory(BigInt(String(m.addr)), Number(m.len)).toString('hex')
        }
      case 'classinfo':
        return { ok: true, methods: ['setup', 'reset'] }
      case 'methodinfo':
        return {
          ok: true,
          overloads: [
            { declaring: 'idl', params: [], code: m.name === 'setup' ? '0x800000' : '0x800100' }
          ]
        }
      case 'call':
        this.call(m)
        return { ok: true, returned: null }
    }
    return { ok: false, error: `unknown cmd ${String(m.cmd)}` }
  }

  /** Serve the bridge protocol, on a free port by default. */
  async listen(port = 0): Promise<number> {
    this.server = createServer((s) => {
      this.sockets.push(s)
      let buf = ''
      s.on('error', () => {})
      s.on('data', (d) => {
        buf += d
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const m = JSON.parse(buf.slice(0, i)) as Json
          buf = buf.slice(i + 1)
          const reply = () => s.write(`${JSON.stringify(this.answer(m))}\n`)
          if (m.cmd === 'call') setTimeout(reply, this.lat.frame)
          else reply()
        }
      })
    })
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', () => r()))
    return (this.server.address() as { port: number }).port
  }
  async client() {
    return createBridgeClient({ port: await this.listen() })
  }
  close() {
    for (const s of this.sockets.splice(0)) s.destroy()
    this.server?.close()
  }
}
