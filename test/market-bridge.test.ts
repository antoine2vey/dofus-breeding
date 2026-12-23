import { FUELS } from '@dd/core'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BridgeClient } from '../packages/live/src/bridge.js'
import { createWorld, MARKET_LAYOUT as L, MaybeSent, NotSent } from '../packages/live/src/market.js'
import { FUEL_SHOP, WORKSHOP } from '../packages/live/src/supply.js'

type Json = Record<string, unknown>
type Value = bigint | number | boolean
type Call = { klass: string; method: string; this: string; args: unknown[] }

const FUEL = FUELS[0]!.id
const PHILTRE_LOTS = [1, 10, 100, 1000]
const MAP = { shop: 73532928, home: 73532929, workshop: 73533440 }

/** The client's memory, down to the class metadata: every field takes 8 bytes. */
class Heap {
  private next = 0x10000n
  private readonly blocks: Array<{ at: bigint; bytes: Buffer }> = []
  private readonly klasses = new Map<string, { at: bigint; fields: string[] }>()

  alloc(size: number): { at: bigint; bytes: Buffer } {
    const block = { at: this.next, bytes: Buffer.alloc(size) }
    this.next += BigInt(size + 0x100)
    this.blocks.push(block)
    return block
  }
  read(at: bigint, len: number): Buffer | undefined {
    const b = this.blocks.find(
      (x) => at >= x.at && at + BigInt(len) <= x.at + BigInt(x.bytes.length)
    )
    return b?.bytes.subarray(Number(at - b.at), Number(at - b.at) + len)
  }
  private text(s: string): bigint {
    const block = this.alloc(256)
    block.bytes.write(s)
    return block.at
  }
  define(name: string, own: string[], parent?: string) {
    const above = parent ? this.klasses.get(parent)! : undefined
    const first = above?.fields.length ?? 0
    const infos = this.alloc(Math.max(1, own.length) * 0x20)
    for (const [i, field] of own.entries()) {
      infos.bytes.writeBigUInt64LE(this.text(field), i * 0x20)
      infos.bytes.writeInt32LE(0x10 + 8 * (first + i), i * 0x20 + 0x18)
    }
    const klass = this.alloc(0x200)
    const dot = name.lastIndexOf('.')
    klass.bytes.writeBigUInt64LE(this.text(name.slice(dot + 1)), 0x10)
    klass.bytes.writeBigUInt64LE(this.text(dot < 0 ? '' : name.slice(0, dot)), 0x18)
    klass.bytes.writeBigUInt64LE(above?.at ?? 0n, 0x58)
    klass.bytes.writeBigUInt64LE(infos.at, 0x80)
    klass.bytes.writeUInt16LE(own.length, 0x124)
    this.klasses.set(name, { at: klass.at, fields: [...(above?.fields ?? []), ...own] })
  }
  has(name: string) {
    return this.klasses.has(name)
  }
  make(name: string, values: Record<string, Value> = {}): bigint {
    const klass = this.klasses.get(name)!
    const o = this.alloc(0x10 + 8 * klass.fields.length)
    o.bytes.writeBigUInt64LE(klass.at)
    for (const [field, v] of Object.entries(values)) this.set(o.at, name, field, v)
    return o.at
  }
  set(object: bigint, name: string, field: string, value: Value) {
    const i = this.klasses.get(name)!.fields.indexOf(field)
    if (i < 0) throw new Error(`fake ${name} has no ${field}`)
    this.read(object, 0x18 + 8 * i)!.writeBigInt64LE(BigInt(value), 0x10 + 8 * i)
  }
  fieldsOf(name: string) {
    return this.klasses.get(name)!.fields
  }
  list(values: Value[], width = 8): bigint {
    const items = this.alloc(0x20 + width * values.length)
    for (const [i, v] of values.entries())
      if (width === 4) items.bytes.writeInt32LE(Number(v), 0x20 + 4 * i)
      else items.bytes.writeBigInt64LE(BigInt(v), 0x20 + 8 * i)
    const list = this.alloc(0x20)
    list.bytes.writeBigUInt64LE(items.at, 0x10)
    list.bytes.writeInt32LE(values.length, 0x18)
    return list.at
  }
  dict(pairs: Array<readonly [number, Value]>): bigint {
    const entries = this.alloc(0x20 + 24 * (pairs.length + 1))
    for (const [i, [key, value]] of pairs.entries()) {
      entries.bytes.writeInt32LE(-1, 0x20 + 24 * i + 4)
      entries.bytes.writeInt32LE(key, 0x20 + 24 * i + 8)
      entries.bytes.writeBigInt64LE(BigInt(value), 0x20 + 24 * i + 16)
    }
    // A freed slot: .NET keeps it, and the reader has to skip it.
    entries.bytes.writeInt32LE(-3, 0x20 + 24 * pairs.length + 4)
    entries.bytes.writeInt32LE(999, 0x20 + 24 * pairs.length + 8)
    const dict = this.alloc(0x40)
    dict.bytes.writeBigUInt64LE(entries.at, 0x18)
    dict.bytes.writeInt32LE(pairs.length + 1, 0x20)
    return dict.at
  }
}

const A = L.auction
const E = L.elements
const C = L.craft
const { auction: SHOP_UI, workshop: CRAFT_UI, paddocks: BREED_UI } = L.windows

/** The game as `market.ts` sees it. `answers` / `lots` steer what the server does. */
class FakeGame {
  readonly heap = new Heap()
  readonly calls: Call[] = []
  readonly commands: string[] = []
  readonly at = new Map<string, bigint>()
  readonly ui = new Map<string, bigint>()
  /** Item id → prices per lot size; what the server answers with. */
  lots = new Map<number, number[]>()
  answers = true
  houseType = 6
  sizes = PHILTRE_LOTS
  acceptsCount = true
  makes: number | undefined
  onCall: ((c: Call) => Json | undefined) | undefined
  onBuilt: ((klass: string) => void) | undefined
  private readonly items = new Map<number, bigint>()

  constructor() {
    const h = this.heap
    h.define('window', [L.window.open])
    h.define('hub', [L.window.registry])
    for (const w of [SHOP_UI, CRAFT_UI, BREED_UI]) h.define(w.hub, [], 'hub')
    h.define(SHOP_UI.klass, [A.type, A.seller], 'window')
    h.define(CRAFT_UI.klass, [C.skill, C.result, C.count], 'window')
    h.define(BREED_UI.klass, [], 'window')
    h.define('seller', [A.lotSizes])
    h.define('worldpoint', [L.map.id])
    h.define('tk', [L.map.x, L.map.y], 'worldpoint')
    h.define('job', [L.player.jobLevel])
    h.define(L.player.service, [L.player.map, L.player.jobs, ...L.player.held])
    h.define(L.map.shown.service, [L.map.shown.map])
    h.define('fight', [L.fight.state])
    h.define(L.fight.service, [L.fight.fight])
    h.define(L.travel.service, [L.travel.running, L.travel.computing])
    h.define(E.service, [E.all])
    h.define('element', [E.use])
    h.define(E.useClass, [E.type, E.skills])
    h.define('skill', [E.skillId, E.skillUid])
    h.define(E.user, [])
    h.define(A.service, [A.cache, A.requests])
    h.define(A.requestClass, [A.last.item, A.last.follow, A.last.any])
    h.define('type', [A.typeItems])
    h.define('onsale', [A.itemId, A.lots])
    h.define('lot', [A.lotItem, A.lotPrices])
    h.define('item', [L.item.quantity, L.item.data])
    h.define('itemdata', [L.item.uid, L.item.id])
    h.define('slot', [L.bag.entryItem])
    h.define('bag', [L.bag.content, L.bag.kamas])
    h.define(L.bag.service, [L.bag.inventory])
    h.define(L.averages.service, [L.averages.prices])
    h.define(C.service, [])
    for (const r of [
      A.followRequest,
      A.buyRequest,
      L.travel.goRequest,
      L.travel.stopRequest,
      C.chooseRequest,
      C.countRequest,
      C.launchRequest,
      CRAFT_UI.close.request!,
      BREED_UI.close.request!
    ])
      h.define(
        r.klass,
        r.params.map(([, field]) => field)
      )

    const requests = h.make(A.requestClass)
    this.at.set(A.requestClass, requests)
    const jobs = h.dict([[79, h.make('job', { [L.player.jobLevel]: 172 })]])
    this.at.set(L.player.service, h.make(L.player.service, { [L.player.jobs]: jobs }))
    this.at.set(L.map.shown.service, h.make(L.map.shown.service))
    this.at.set(L.fight.service, h.make(L.fight.service))
    this.at.set(L.travel.service, h.make(L.travel.service))
    this.at.set(E.service, h.make(E.service))
    this.at.set(E.user, h.make(E.user))
    this.at.set(A.service, h.make(A.service, { [A.requests]: requests }))
    this.at.set(C.service, h.make(C.service))
    const prices = h.dict([
      [FUEL, 150],
      [17, 3]
    ])
    this.at.set(L.averages.service, h.make(L.averages.service, { [L.averages.prices]: prices }))
    const bag = h.make('bag', {
      [L.bag.kamas]: 58_000_000,
      [L.bag.content]: h.dict([
        [1, h.make('slot', { [L.bag.entryItem]: this.item(1, FUEL, 7) })],
        [2, h.make('slot', { [L.bag.entryItem]: this.item(2, 17, 40) })],
        [3, h.make('slot', { [L.bag.entryItem]: this.item(3, FUEL, 5) })]
      ])
    })
    this.at.set(L.bag.service, h.make(L.bag.service, { [L.bag.inventory]: bag }))
    for (const w of [SHOP_UI, CRAFT_UI, BREED_UI]) {
      const ui = h.make(w.klass)
      this.ui.set(w.klass, ui)
      const registry = h.dict([
        [7, h.make('job')],
        [1, ui]
      ])
      this.at.set(w.hub, h.make(w.hub, { [L.window.registry]: registry }))
    }
    this.go(MAP.shop, -19, 1)
  }

  item(uid: number, id: number, quantity: number): bigint {
    const data = this.heap.make('itemdata', { [L.item.uid]: uid, [L.item.id]: id })
    return this.heap.make('item', { [L.item.quantity]: quantity, [L.item.data]: data })
  }
  put(klass: string, field: string, value: Value) {
    this.heap.set((this.at.get(klass) ?? this.ui.get(klass))!, klass, field, value)
  }
  go(mapId: number, x: number, y: number) {
    const tk = this.heap.make('tk', { [L.map.id]: mapId, [L.map.x]: x, [L.map.y]: y })
    this.put(L.player.service, L.player.map, tk)
    this.put(L.map.shown.service, L.map.shown.map, tk)
    this.elements([
      [120, 427, 11],
      [319, 355, 12],
      [313, 355, 13],
      [94, 422, 14]
    ])
  }
  elements(all: Array<[type: number, skill: number, uid: number]>) {
    const h = this.heap
    const wls = all.map(([type, skill, uid]) => {
      const skills = h.list([h.make('skill', { [E.skillId]: skill, [E.skillUid]: uid })])
      const use = h.make(E.useClass, { [E.type]: type, [E.skills]: skills })
      return h.make('element', { [E.use]: use })
    })
    const unusable = h.make('element')
    this.put(E.service, E.all, h.dict([...wls, unusable].map((wl, i) => [i + 1, wl] as const)))
  }
  openHouse(type = this.houseType) {
    const seller = this.heap.make('seller', { [A.lotSizes]: this.heap.list(this.sizes, 4) })
    this.put(SHOP_UI.klass, A.type, type)
    this.put(SHOP_UI.klass, A.seller, seller)
    this.put(SHOP_UI.klass, L.window.open, true)
    this.items.clear()
    this.listed()
  }
  private listed() {
    const onSale = this.heap.make('type', {
      [A.typeItems]: this.heap.list([...this.items.values()])
    })
    const empty = this.heap.make('type')
    this.put(A.service, A.cache, this.heap.list([empty, onSale]))
  }
  /** The server's answer to a follow: a new list, in a new or in the known entry of the item. */
  answer(id: number, prices = this.lots.get(id)) {
    const h = this.heap
    const lots = prices?.length
      ? [h.make('lot', { [A.lotItem]: this.item(9000 + id, id, 1), [A.lotPrices]: h.list(prices) })]
      : []
    const known = this.items.get(id)
    if (known) h.set(known, 'onsale', A.lots, h.list(lots))
    else {
      this.items.set(id, h.make('onsale', { [A.itemId]: id, [A.lots]: h.list(lots) }))
      const cache = this.heap.read(this.at.get(A.service)!, 0x18)!.readBigUInt64LE(0x10)
      const array = this.heap.read(cache, 0x20)!.readBigUInt64LE(0x10)
      const type = this.heap.read(array, 0x30)!.readBigUInt64LE(0x28)
      h.set(type, 'type', A.typeItems, h.list([...this.items.values()]))
    }
  }
  /** Later price changes do not come with a new list. */
  reprice(id: number, prices: number[]) {
    const list = this.heap.read(this.items.get(id)!, 0x20)!.readBigUInt64LE(0x18)
    const array = this.heap.read(list, 0x20)!.readBigUInt64LE(0x10)
    const lot = this.heap.read(array, 0x28)!.readBigUInt64LE(0x20)
    this.heap.set(lot, 'lot', A.lotPrices, this.heap.list(prices))
  }

  private requestOf(c: Call): Value[] {
    const obj = (c.args[0] as { obj?: string } | undefined)?.obj
    if (!obj) return []
    return this.made.get(obj)?.args ?? []
  }
  /** As seen on the first trip: 30 ms after an unfollow the list is empty, the answer comes later. */
  emptiedIn: number | undefined
  answersIn = 0
  private timers: Array<{ at: number; run: () => void }> = []
  later(ms: number, run: () => void) {
    if (ms === 0) run()
    else this.timers.push({ at: clock + ms, run })
  }
  pass() {
    const due = this.timers.filter((t) => t.at <= clock)
    this.timers = this.timers.filter((t) => t.at > clock)
    for (const { run } of due) run()
  }
  private readonly made = new Map<string, { args: Value[] }>()

  private play(c: Call) {
    const args = this.requestOf(c)
    switch (`${c.klass}.${c.method}`) {
      case `${E.user}.${E.act}`:
        if (c.args[1] === 11) this.put(BREED_UI.klass, L.window.open, true)
        if (c.args[1] === 12 || c.args[1] === 13) this.openHouse()
        if (c.args[1] === 14) {
          this.put(CRAFT_UI.klass, C.skill, 422)
          this.put(CRAFT_UI.klass, L.window.open, true)
        }
        return
      case `${A.requestClass}.${A.follow}`: {
        const [id, on] = args as [number, boolean]
        this.put(A.requestClass, A.last.item, id)
        this.put(A.requestClass, A.last.follow, on)
        this.put(A.requestClass, A.last.any, true)
        if (!on && this.emptiedIn !== undefined && this.items.has(id))
          this.later(this.emptiedIn, () => this.answer(id, []))
        if (on && this.answers) this.later(this.answersIn, () => this.answer(id))
        return
      }
      case `${C.service}.${C.choose}`:
        this.put(CRAFT_UI.klass, C.result, this.item(0, this.makes ?? (args[0] as number), 1))
        this.put(CRAFT_UI.klass, C.count, 1)
        return
      case `${C.service}.${C.setCount}`:
        if (this.acceptsCount) this.put(CRAFT_UI.klass, C.count, args[0]!)
        return
      case `${L.travel.service}.${L.travel.go}`:
        this.put(L.travel.service, L.travel.running, true)
        return
      case `${L.travel.service}.${L.travel.stop}`:
        this.put(L.travel.service, L.travel.running, false)
        return
      default:
        if (Object.values(L.windows).some((w) => w.close.method === c.method))
          this.put(c.klass, L.window.open, false)
    }
  }

  readonly rpc = async (cmd: Json): Promise<Json> => {
    this.commands.push(String(cmd.cmd))
    switch (cmd.cmd) {
      case 'readmem': {
        const bytes = this.heap.read(BigInt(cmd.addr as string), cmd.len as number)
        return bytes ? { ok: true, hex: bytes.toString('hex') } : { ok: false, error: 'unreadable' }
      }
      case 'batch':
        return { ok: true, results: await Promise.all((cmd.cmds as Json[]).map(this.rpc)) }
      case 'objdump': {
        const addr = this.at.get(cmd.klass as string)
        return addr === undefined
          ? { ok: false, error: 'class_not_found' }
          : { ok: true, instances: 1, objects: [{ $addr: `0x${addr.toString(16)}` }] }
      }
      case 'newobj': {
        const klass = cmd.klass as string
        const addr = `0x${this.heap.make(klass).toString(16)}`
        this.made.set(addr, { args: [] })
        return { ok: true, addr }
      }
      case 'call': {
        const c = cmd as unknown as Call
        if (c.method === '.ctor') {
          const args = c.args as Value[]
          this.made.set(c.this, { args })
          for (const [i, field] of this.heap.fieldsOf(c.klass).entries())
            this.heap.set(BigInt(c.this), c.klass, field, args[i]!)
          this.onBuilt?.(c.klass)
          return { ok: true }
        }
        this.calls.push(c)
        const answer = this.onCall?.(c)
        if (answer) return answer
        this.play(c)
        return { ok: true, returned: null }
      }
      default:
        throw new Error(`unexpected command ${String(cmd.cmd)}`)
    }
  }

  sent(method: string) {
    return this.calls.filter((c) => c.method === method).map((c) => this.requestOf(c))
  }
}

let game: FakeGame
let clock: number
let awake: boolean
const world = () =>
  createWorld(game as unknown as BridgeClient, {
    alive: async () => awake,
    log: () => undefined,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      game.pass()
    }
  })
const caught = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => new Error('did not throw'),
    (err: Error) => err
  )
const inShop = async () => {
  const w = world()
  await w.openShop('fuel')
  return w
}

beforeEach(() => {
  game = new FakeGame()
  clock = 1_000_000
  awake = true
  game.lots.set(FUEL, [50, 480, 4700, 0])
})

describe('reading', () => {
  it('reads place, kamas, bag, averages, job and state without acting', async () => {
    const w = world()
    expect(await w.place()).toEqual({ ...FUEL_SHOP, mapId: MAP.shop })
    expect(await w.kamas()).toBe(58_000_000)
    expect(await w.carried()).toEqual(
      new Map([
        [FUEL, 12],
        [17, 40]
      ])
    )
    expect(await w.averages()).toEqual(
      new Map([
        [FUEL, 150],
        [17, 3]
      ])
    )
    expect(await w.jobLevel()).toBe(172)
    expect(await w.busy()).toBeUndefined()
    expect(new Set(game.commands)).toEqual(new Set(['readmem', 'batch', 'objdump']))
  })

  it('has no place while the map on screen is not yet the one of the character', async () => {
    const elsewhere = game.heap.make('tk', { [L.map.id]: MAP.home })
    game.put(L.map.shown.service, L.map.shown.map, elsewhere)
    expect(await world().place()).toBeUndefined()
  })

  it('is busy in a fight or unable to travel, not on a journey nor in our windows', async () => {
    const w = world()
    game.put(L.travel.service, L.travel.running, true)
    game.openHouse()
    game.put(BREED_UI.klass, L.window.open, true)
    expect(await w.busy()).toBeUndefined()
    game.put(L.player.service, L.player.held[0], true)
    expect(await w.busy()).toBe('le personnage ne peut pas voyager')
    game.put(L.fight.service, L.fight.fight, game.heap.make('fight', { [L.fight.state]: 2 }))
    expect(await w.busy()).toBe('en combat')
  })

  it('throws "layout changed" when a field is gone', async () => {
    game.heap.define('renamed', ['other'])
    game.at.set(L.bag.service, game.heap.make('renamed'))
    await expect(world().kamas()).rejects.toThrow(/layout changed.*cazu/)
  })
})

describe('windows', () => {
  it('opens the shop through the element of that shop', async () => {
    await world().openShop('fuel')
    expect(game.calls.map((c) => c.args[1])).toEqual([12])
  })

  it('refuses when nothing on the map opens it', async () => {
    game.elements([[313, 355, 13]])
    expect(await caught(world().openShop('fuel'))).toBeInstanceOf(NotSent)
    expect(game.calls).toEqual([])
  })

  it('does not take another house, or a listing from before, for the one asked', async () => {
    game.houseType = 3
    expect((await caught(world().openShop('fuel'))).message).toMatch(/house of type 3/)
    game.houseType = 6
    game.onCall = (c) => {
      if (c.method === E.act) game.put(SHOP_UI.klass, L.window.open, true)
      return c.method === E.act ? { ok: true } : undefined
    }
    game.openHouse()
    game.put(SHOP_UI.klass, L.window.open, false)
    expect((await caught(world().openShop('fuel'))).message).toMatch(/old listing/)
  })

  it('closes every window of ours, and does nothing when none is open', async () => {
    const w = world()
    await w.closeWindow()
    expect(game.calls).toEqual([])
    game.openHouse()
    game.put(BREED_UI.klass, L.window.open, true)
    await w.closeWindow()
    expect(game.calls.map((c) => c.method)).toEqual(['OnCloseUi', 'OnCloseBreedingUI'])
  })

  it('opens the paddocks, and leaves them alone when already open', async () => {
    const w = world()
    await w.openPaddocks()
    await w.openPaddocks()
    expect(game.calls.map((c) => c.args[1])).toEqual([11])
  })
})

describe('travel', () => {
  const trips = () => game.sent(L.travel.go)

  it('sends the known map of the place, without a confirmation window', async () => {
    await world().travel(WORKSHOP)
    expect(trips()).toEqual([[MAP.workshop, true]])
  })

  it('goes back to the very map it left, even unknown', async () => {
    game.go(4242, 7, -7)
    const w = world()
    const home = (await w.place())!
    game.go(MAP.shop, -19, 1)
    await w.travel(home)
    await world().travel(JSON.parse(JSON.stringify(home)))
    expect(trips()).toEqual([
      [4242, true],
      [4242, true]
    ])
  })

  it('stops the journey under way first', async () => {
    game.put(L.travel.service, L.travel.running, true)
    await world().travel(WORKSHOP)
    expect(game.calls.map((c) => c.method)).toEqual([L.travel.stop, L.travel.go])
  })

  it('does nothing for an unknown place, or once the idle timer is not held off', async () => {
    expect(await caught(world().travel({ x: 50, y: 50 }))).toBeInstanceOf(NotSent)
    awake = false
    expect(await caught(world().travel(WORKSHOP))).toBeInstanceOf(NotSent)
    expect(game.commands).not.toContain('call')
  })
})

describe('offers', () => {
  it('pairs prices with the lot sizes the house gives, and leaves out what is not on sale', async () => {
    game.sizes = [1, 10, 200, 1000]
    const w = await inShop()
    expect(await w.offers(FUEL)).toEqual([
      { lot: 1, price: 50 },
      { lot: 10, price: 480 },
      { lot: 200, price: 4700 }
    ])
  })

  it('asks the server again each time, unfollowing first or the client drops the request', async () => {
    const w = await inShop()
    await w.offers(FUEL)
    game.lots.set(FUEL, [55, 0, 0, 0])
    expect(await w.offers(FUEL)).toEqual([{ lot: 1, price: 55 }])
    expect(game.sent(A.follow)).toEqual([
      [FUEL, true],
      [FUEL, false],
      [FUEL, true]
    ])
  })

  it('waits for the answer instead of taking the emptied list for "none on sale"', async () => {
    const w = await inShop()
    await w.offers(FUEL)
    game.emptiedIn = 30
    game.answersIn = 250
    expect(await w.offers(FUEL)).toHaveLength(3)
  })

  it('opens a shop only once the journey is over: a click before that is lost', async () => {
    game.put(L.travel.service, L.travel.running, true)
    game.later(1500, () => game.put(L.travel.service, L.travel.running, false))
    await world().openShop('fuel')
    expect(clock).toBeGreaterThanOrEqual(1_001_500)
  })

  it('throws rather than give the lots it already had', async () => {
    const w = await inShop()
    await w.offers(FUEL)
    game.answers = false
    await expect(w.offers(FUEL)).rejects.toThrow(/no fresh lots/)
  })

  it('gives nothing when the server answers with no lot', async () => {
    const w = await inShop()
    expect(await w.offers(17)).toEqual([])
  })

  it('throws when the house entered is no longer the one open', async () => {
    const w = await inShop()
    game.openHouse(3)
    await expect(w.offers(FUEL)).rejects.toThrow(/another auction house/)
    game.put(SHOP_UI.klass, L.window.open, false)
    await expect(w.offers(FUEL)).rejects.toThrow(/no auction house open/)
  })
})

describe('buy', () => {
  const purchase = { itemId: FUEL, lot: 10, price: 480 } as const
  const buys = () => game.sent(A.buy)
  const ready = async () => {
    const w = await inShop()
    await w.offers(FUEL)
    return w
  }

  it('sends once: the uid, size and price of the same lot', async () => {
    await (await ready()).buy(purchase)
    expect(buys()).toEqual([[9000 + FUEL, 10, 480]])
  })

  const refused = async (w: Awaited<ReturnType<typeof ready>>, why: RegExp) => {
    const err = await caught(w.buy(purchase))
    expect(err).toBeInstanceOf(NotSent)
    expect(err.message).toMatch(why)
    expect(buys()).toEqual([])
  }

  it('does not buy at another price, higher or lower', async () => {
    const w = await ready()
    for (const price of [481, 479, 0]) {
      game.reprice(FUEL, [50, price, 4700, 0])
      await refused(w, /is gone/)
    }
  })

  it('does not buy when the price changes while the request is being built', async () => {
    const w = await ready()
    game.onBuilt = (klass) => {
      if (klass === A.buyRequest.klass) game.reprice(FUEL, [50, 9_999_999, 4700, 0])
    }
    await refused(w, /is gone/)
  })

  it('does not buy in another house', async () => {
    const w = await ready()
    game.openHouse(3)
    await refused(w, /another auction house/)
  })

  it('does not buy an item it no longer follows', async () => {
    const w = await ready()
    await w.offers(17)
    await refused(w, /not followed/)
  })

  it('does not buy once the idle timer is not held off', async () => {
    const w = await ready()
    awake = false
    await refused(w, /idle timer/)
  })

  it('does not know whether it was sent after a timeout, and does not try again', async () => {
    const w = await ready()
    game.onCall = (c) => {
      if (c.method === A.buy) throw new Error('bridge timeout on call')
      return undefined
    }
    const err = await caught(w.buy(purchase))
    expect(err).toBeInstanceOf(MaybeSent)
    expect(err).toMatchObject({ sent: true })
    expect(buys()).toHaveLength(1)
  })

  it('tells an exception inside the game from a method that is not there', async () => {
    const w = await ready()
    let error = 'game exception during invoke'
    game.onCall = (c) => (c.method === A.buy ? { ok: false, error } : undefined)
    expect(await caught(w.buy(purchase))).toMatchObject({ sent: true })
    error = 'method wvj(1) not found'
    expect(await caught(w.buy(purchase))).toMatchObject({ sent: false })
  })
})

describe('craft', () => {
  const launches = () => game.sent(C.launch)
  const atTable = async () => {
    const w = world()
    await w.openWorkshop()
    return w
  }

  it('chooses, counts, then launches once', async () => {
    await (await atTable()).craft(FUEL, 12)
    expect(game.calls.slice(1).map((c) => c.method)).toEqual([
      C.clear,
      C.choose,
      C.setCount,
      C.launch
    ])
    expect(launches()).toEqual([[true]])
  })

  it('does not launch another recipe, another count, or without a workshop', async () => {
    const w = await atTable()
    game.makes = 17
    expect(await caught(w.craft(FUEL, 12))).toBeInstanceOf(NotSent)
    game.makes = undefined
    game.acceptsCount = false
    expect(await caught(w.craft(FUEL, 12))).toBeInstanceOf(NotSent)
    game.put(CRAFT_UI.klass, L.window.open, false)
    expect(await caught(w.craft(FUEL, 12))).toBeInstanceOf(NotSent)
    expect(launches()).toEqual([])
  })

  it('does not take the recipe left on the table for the one it asked', async () => {
    const w = await atTable()
    await w.craft(FUEL, 2)
    game.onCall = (c) => (c.method === C.choose ? { ok: true } : undefined)
    expect(await caught(w.craft(FUEL, 2))).toBeInstanceOf(NotSent)
    expect(launches()).toHaveLength(1)
  })
})
