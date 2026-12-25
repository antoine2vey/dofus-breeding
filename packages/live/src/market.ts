// The game side of the supply trip (`World` of supply.ts), through the bridge.
//
// - Reads go by field NAME, resolved in the client's own class metadata: a renamed field throws,
//   and offsets that move with an update do not matter.
// - Acts hand the client's own request to the service its windows use. Each is sent once, never
//   again: `NotSent` when the client was certainly not reached, `MaybeSent` when nobody can tell.
// - Kamas leave through `buy` only, and only for a lot read again just before.
// Mapped 2026-12-22 by reading the client's code; nothing here had been sent to the game by then.

import type { Offer, Purchase } from '@dd/core'
import type { BridgeClient } from './bridge.js'
import { FUEL_SHOP, type Place, RESOURCE_SHOP, type Shop, WORKSHOP, type World } from './supply.js'

type Kind = 'i32' | 'i64' | 'bool'
/** A request: its constructor's parameter types, and the field each one lands in. */
interface Request {
  readonly klass: string
  readonly params: ReadonlyArray<readonly [type: string, field: string, kind: Kind]>
}
/** A window, found in the registry of the hub that owns it. */
interface Window {
  readonly name: string
  readonly hub: string
  readonly klass: string
  /** What its own close button does. */
  readonly close: { readonly method: string; readonly request?: Request }
}

const NOTHING: Request['params'] = []

export const MARKET_LAYOUT = {
  player: {
    service: 'esj',
    map: 'bxqk',
    jobs: '<bxqq>k__BackingField',
    jobLevel: '<bley>k__BackingField',
    /** Either one makes the client refuse to travel (dead, by the look of it). */
    held: ['<bxqt>k__BackingField', '<bxqx>k__BackingField']
  },
  map: {
    id: 'm_mapId',
    x: '<bnvu>k__BackingField',
    y: '<bnvv>k__BackingField',
    /** Service of the map on screen, which lags behind the player's while a map loads. */
    shown: { service: 'epi', map: '<bwgo>k__BackingField' }
  },
  fight: {
    service: 'fxe',
    fight: '<cdqx>k__BackingField',
    /** Enum, 0 = none. */
    state: '<cdsy>k__BackingField'
  },
  travel: {
    service: 'faz',
    running: '<bzzn>k__BackingField',
    computing: 'bzzo',
    go: 'wwp',
    /** (map id, no confirmation window). */
    goRequest: {
      klass: 'dhr',
      params: [
        ['System.Int64', 'bqfk', 'i64'],
        ['System.Boolean', 'bqfl', 'bool']
      ]
    } as Request,
    stop: 'wwr',
    stopRequest: { klass: 'dhu', params: NOTHING } as Request
  },
  /** Finds the way of a journey, on world map data loaded the first time. */
  routes: { service: 'ezd', finder: 'bzlo', finderClass: 'ezf', load: 'wgr' },
  elements: {
    service: 'wo',
    all: 'bosj',
    /** Null on an element that cannot be used. */
    use: 'borh',
    useClass: 'dq',
    type: 'bjsa',
    skills: 'bjsb',
    skillId: 'bjrw',
    skillUid: 'bjrx',
    user: 'fci',
    act: 'imr'
  },
  auction: {
    type: 'currentAuctionHouseType',
    seller: 'sellerBuyerDescriptor',
    /** Lot sizes, in the order prices are listed. */
    lotSizes: 'bjze',
    service: 'fay',
    /** A new list each time the server opens a buying window. */
    cache: 'bzyy',
    requests: 'bzzg',
    typeItems: 'bzyk',
    itemId: 'bzyn',
    /** A new list with each answer to `follow`; later price changes edit it in place. */
    lots: 'bzym',
    lotItem: 'bzyo',
    lotPrices: 'bzyp',
    requestClass: 'faq',
    /** (item id, follow). A request equal to the last one is dropped by the client. */
    follow: 'wvh',
    followRequest: {
      klass: 'cxq',
      params: [
        ['System.Int32', 'bpsh', 'i32'],
        ['System.Boolean', 'bpsi', 'bool']
      ]
    } as Request,
    last: { item: 'bocf', follow: 'bocg', any: 'boch' },
    buy: 'wvj',
    /** (uid of the lot's item, lot size, price of the lot). */
    buyRequest: {
      klass: 'cxo',
      params: [
        ['System.Int32', 'bpsd', 'i32'],
        ['System.Int32', 'bpse', 'i32'],
        ['System.Int64', 'bpsf', 'i64']
      ]
    } as Request
  },
  item: { quantity: 'blkk', data: 'blko', uid: 'bliu', id: 'bliv' },
  bag: {
    service: 'fek',
    inventory: '<cazu>k__BackingField',
    content: '<content>k__BackingField',
    entryItem: 'item',
    kamas: '<kamas>k__BackingField'
  },
  averages: { service: 'ezr', prices: '<bzub>k__BackingField' },
  craft: {
    service: 'fak',
    skill: 'm_skillId',
    /** What the ingredients on the table make; a new object each time they change. */
    result: 'm_itemToCraft',
    count: 'm_craftQuantity',
    clear: 'RemoveAllItems',
    /** (id of the item to make). */
    choose: 'wrr',
    chooseRequest: { klass: 'cxx', params: [['System.Int32', 'bpsu', 'i32']] } as Request,
    setCount: 'wro',
    countRequest: { klass: 'cxu', params: [['System.Int32', 'bpsq', 'i32']] } as Request,
    launch: 'wrn',
    launchRequest: { klass: 'cyk', params: [['System.Boolean', 'bpts', 'bool']] } as Request
  },
  window: { registry: 'chsb', open: '<chow>k__BackingField' },
  windows: {
    auction: {
      name: 'auction house',
      hub: 'gmk',
      klass: 'Core.UILogic.TradeCenter.AuctionHouseUI',
      close: { method: 'OnCloseUi' }
    } as Window,
    workshop: {
      name: 'workshop',
      hub: 'ggx',
      klass: 'Core.UILogic.Crafting.CraftUi',
      close: { method: 'OnCloseRecipeAction', request: { klass: 'dia', params: NOTHING } }
    } as Window,
    paddocks: {
      name: 'paddocks',
      hub: 'gll',
      klass: 'Core.UILogic.Breeding.BreedingUi',
      close: { method: 'OnCloseBreedingUI', request: { klass: 'cdh', params: NOTHING } }
    } as Window
  }
} as const
const L = MARKET_LAYOUT

const ELEMENT = { creatureShop: 319, resourceShop: 313, paddock: 120 } as const
const SKILL = { shop: 355, workshop: 422, paddocks: [423, 424, 425, 426, 427, 428] } as const
const SHOPS: Readonly<Record<Shop, { element: number; type: number; place: Place }>> = {
  // ObjectFamilyTypeEnum: Creature = 6, Resource = 3.
  fuel: { element: ELEMENT.creatureShop, type: 6, place: FUEL_SHOP },
  resource: { element: ELEMENT.resourceShop, type: 3, place: RESOURCE_SHOP }
}
const BREEDER = 79
const samePlace = (a: Place, b: Place) => a.x === b.x && a.y === b.y

const MAP_IDS: ReadonlyArray<readonly [Place, number]> = [
  [FUEL_SHOP, 73532928],
  [RESOURCE_SHOP, 73400322],
  [WORKSHOP, 73533440],
  [{ x: -19, y: 2 }, 73532929]
]

/** The client was not reached: nothing left, nothing was spent. */
export class NotSent extends Error {
  override readonly name = 'NotSent'
  readonly sent = false
}
/** The request may have left all the same: only its effect in the game tells. */
export class MaybeSent extends Error {
  override readonly name = 'MaybeSent'
  readonly sent = true
}

export interface MappedPlace extends Place {
  /** Several maps can share coordinates (inside, outside): `travel` goes to this very one. */
  readonly mapId?: number
}

export interface MarketOptions {
  /** Before each act: false = the idle timer is not held off, do nothing in game. */
  readonly alive: () => Promise<boolean>
  readonly log?: (line: string) => void
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

const layoutChanged = (what: string) =>
  new Error(`bridge layout changed: ${what} — update MARKET_LAYOUT in packages/live/src/market.ts`)
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

// ── reading the client's memory ─────────────────────────────────────────────

/** Il2CppClass and FieldInfo, x64, as this Unity version lays them out. */
const IL2CPP = {
  className: 0x10,
  namespace: 0x18,
  parent: 0x58,
  fields: 0x80,
  fieldCount: 0x124,
  fieldSize: 0x20,
  fieldOffset: 0x18
} as const
const LIST = { items: 0x10, size: 0x18 } as const
const DICT = { entries: 0x18, count: 0x20, entrySize: 24, value: 16 } as const
const ARRAY_DATA = 0x20
const CHUNK = 0x8000
const BATCH = 500
const MAX_COUNT = 100_000
const MAX_PARENTS = 12
/** Finding an object by class walks the game's heap (0.8 s); after a new login it is another one. */
const SERVICE_MS = 5 * 60_000

type Addr = bigint
const NULL = 0n
const hex = (a: Addr) => `0x${a.toString(16)}`

type Entry = { readonly key: number; readonly value: Buffer }

const createMemory = (client: BridgeClient, now: () => number) => {
  const readMany = async (asks: ReadonlyArray<readonly [Addr, number]>): Promise<Buffer[]> => {
    const out: Buffer[] = []
    for (let i = 0; i < asks.length; i += BATCH) {
      const cmds = asks
        .slice(i, i + BATCH)
        .map(([addr, len]) => ({ cmd: 'readmem', addr: hex(addr), len }))
      const res =
        cmds.length === 1
          ? { ok: true, results: [await client.rpc(cmds[0]!)] }
          : await client.rpc({ cmd: 'batch', cmds })
      if (res.ok !== true) throw new Error(`batch failed: ${String(res.error)}`)
      for (const [k, r] of (res.results as Array<Record<string, unknown>>).entries()) {
        const { addr, len } = cmds[k]!
        const bytes = r.ok === true && typeof r.hex === 'string' ? Buffer.from(r.hex, 'hex') : null
        if (bytes?.length !== len) throw new Error(`cannot read ${len} bytes at ${addr}`)
        out.push(bytes)
      }
    }
    return out
  }
  const read = async (addr: Addr, len: number): Promise<Buffer> => {
    const asks = Array.from(
      { length: Math.ceil(len / CHUNK) },
      (_, i) => [addr + BigInt(i * CHUNK), Math.min(CHUNK, len - i * CHUNK)] as const
    )
    return Buffer.concat(await readMany(asks))
  }
  const pointer = async (addr: Addr) => (await read(addr, 8)).readBigUInt64LE()
  const pointers = async (addrs: ReadonlyArray<Addr>) =>
    (await readMany(addrs.map((a) => [a, 8] as const))).map((b) => b.readBigUInt64LE())

  const text = (b: Buffer) => b.toString('utf8', 0, Math.max(0, b.indexOf(0)))
  const NAME_MAX = 128
  const nameOf = async (at: Addr) => (at === NULL ? '' : text(await read(at, NAME_MAX)))

  const names = new Map<Addr, string>()
  const classNameOf = async (object: Addr): Promise<string> => {
    const klass = await pointer(object)
    const known = names.get(klass)
    if (known !== undefined) return known
    const head = await read(klass, IL2CPP.namespace + 8)
    const name = await nameOf(head.readBigUInt64LE(IL2CPP.className))
    const space = await nameOf(head.readBigUInt64LE(IL2CPP.namespace))
    const full = space ? `${space}.${name}` : name
    names.set(klass, full)
    return full
  }

  const layouts = new Map<Addr, ReadonlyMap<string, number>>()
  const layoutOf = async (klass: Addr): Promise<ReadonlyMap<string, number>> => {
    const known = layouts.get(klass)
    if (known) return known
    const offsets = new Map<string, number>()
    let k = klass
    for (let depth = 0; k !== NULL && depth < MAX_PARENTS; depth++) {
      const count = (await read(k + BigInt(IL2CPP.fieldCount), 2)).readUInt16LE()
      if (count > 0) {
        const infos = await read(await pointer(k + BigInt(IL2CPP.fields)), count * IL2CPP.fieldSize)
        const at = (i: number) => i * IL2CPP.fieldSize
        const own = await readMany(
          Array.from({ length: count }, (_, i) => [infos.readBigUInt64LE(at(i)), NAME_MAX] as const)
        )
        for (const [i, b] of own.entries())
          if (!offsets.has(text(b)))
            offsets.set(text(b), infos.readInt32LE(at(i) + IL2CPP.fieldOffset))
      }
      k = await pointer(k + BigInt(IL2CPP.parent))
    }
    layouts.set(klass, offsets)
    return offsets
  }
  const HEADER = 0x10
  const offsetIn = async (klass: Addr, field: string): Promise<number> => {
    const offset = (await layoutOf(klass)).get(field)
    if (offset === undefined || offset < HEADER) throw layoutChanged(`no field ${field}`)
    return offset
  }
  const at = async (object: Addr, field: string): Promise<Addr> => {
    if (object === NULL) throw new Error(`reading ${field} of nothing`)
    return object + BigInt(await offsetIn(await pointer(object), field))
  }

  const ref = async (object: Addr, field: string) => pointer(await at(object, field))
  const i32 = async (object: Addr, field: string) =>
    (await read(await at(object, field), 4)).readInt32LE()
  const i64 = async (object: Addr, field: string) => {
    const n = Number((await read(await at(object, field), 8)).readBigInt64LE())
    if (!Number.isSafeInteger(n)) throw layoutChanged(`${field} holds ${n}`)
    return n
  }
  const bool = async (object: Addr, field: string) => {
    const b = (await read(await at(object, field), 1)).readUInt8()
    if (b > 1) throw layoutChanged(`${field} holds ${b}, not a boolean`)
    return b === 1
  }
  /** A reference that has to be there. */
  const need = async (object: Addr, field: string) => {
    const target = await ref(object, field)
    if (target === NULL) throw new Error(`the client has no ${field} yet`)
    return target
  }

  const sized = (n: number, what: string) => {
    if (n < 0 || n > MAX_COUNT) throw layoutChanged(`${what} of ${n} elements`)
    return n
  }
  const listBytes = async (list: Addr, width: number): Promise<Buffer> => {
    const head = await read(list, LIST.size + 4)
    const size = sized(head.readInt32LE(LIST.size), 'a list')
    if (size === 0) return Buffer.alloc(0)
    return read(head.readBigUInt64LE(LIST.items) + BigInt(ARRAY_DATA), size * width)
  }
  const elements = <T>(bytes: Buffer, width: number, take: (at: number) => T): T[] =>
    Array.from({ length: bytes.length / width }, (_, i) => take(i * width))
  const refs = async (list: Addr) => {
    const bytes = await listBytes(list, 8)
    return elements(bytes, 8, (i) => bytes.readBigUInt64LE(i))
  }
  const ints = async (list: Addr) => {
    const bytes = await listBytes(list, 4)
    return elements(bytes, 4, (i) => bytes.readInt32LE(i))
  }
  const longs = async (list: Addr) => {
    const bytes = await listBytes(list, 8)
    return elements(bytes, 8, (i) => Number(bytes.readBigInt64LE(i)))
  }
  /** Live entries of a Dictionary whose key is an int (or an enum) and whose value takes 8 bytes. */
  const entries = async (dict: Addr): Promise<Entry[]> => {
    const head = await read(dict, DICT.count + 4)
    const count = sized(head.readInt32LE(DICT.count), 'a dictionary')
    if (count === 0) return []
    const first = head.readBigUInt64LE(DICT.entries) + BigInt(ARRAY_DATA)
    const bytes = await read(first, count * DICT.entrySize)
    return elements(bytes, DICT.entrySize, (i) => ({
      next: bytes.readInt32LE(i + 4),
      key: bytes.readInt32LE(i + 8),
      value: bytes.subarray(i + DICT.value, i + DICT.value + 8)
    })).filter(({ next }) => next >= -1)
  }

  const services = new Map<string, { readonly addr: Addr; readonly until: number }>()
  const service = async (klass: string): Promise<Addr> => {
    const known = services.get(klass)
    if (known && now() < known.until) return known.addr
    const res = await client.rpc({ cmd: 'objdump', klass, depth: 0, maxInstances: 2, maxItems: 1 })
    if (res.error === 'class_not_found') throw layoutChanged(`no class ${klass}`)
    const found = Array.isArray(res.objects) ? (res.objects as Array<{ $addr?: unknown }>) : []
    const addr = found[0]?.$addr
    if (res.ok !== true || typeof addr !== 'string')
      throw new Error(`the client has no ${klass} (${String(res.error ?? 'not logged in?')})`)
    if (found.length > 1) throw new Error(`the client holds several ${klass}`)
    services.set(klass, { addr: BigInt(addr), until: now() + SERVICE_MS })
    return BigInt(addr)
  }

  return {
    readMany,
    pointers,
    classNameOf,
    offsetIn,
    ref,
    need,
    i32,
    i64,
    bool,
    refs,
    ints,
    longs,
    entries,
    service
  }
}
type Memory = ReturnType<typeof createMemory>

// ── what the trip looks at (no act below this line until `createActs`) ───────

type Lot = { readonly uid: number; readonly prices: ReadonlyArray<number> }
type House = { readonly type: number; readonly cache: Addr; readonly sizes: ReadonlyArray<number> }
type Usable = { readonly type: number; readonly use: Addr; readonly skills: Map<number, number> }

const createReaders = (m: Memory) => {
  const openWindow = async ({ hub, klass }: Window): Promise<Addr | undefined> => {
    const registry = await m.ref(await m.service(hub), L.window.registry)
    if (registry === NULL) return undefined
    for (const { value } of await m.entries(registry)) {
      const ui = value.readBigUInt64LE()
      if (ui === NULL || (await m.classNameOf(ui)) !== klass) continue
      return (await m.bool(ui, L.window.open)) ? ui : undefined
    }
    return undefined
  }

  const map = async () => {
    const own = await m.ref(await m.service(L.player.service), L.player.map)
    const shown = await m.ref(await m.service(L.map.shown.service), L.map.shown.map)
    if (own === NULL || shown === NULL) return undefined
    const mapId = await m.i64(own, L.map.id)
    if (mapId !== (await m.i64(shown, L.map.id))) return undefined
    const elements = await m.need(await m.service(L.elements.service), L.elements.all)
    if ((await m.entries(elements)).length === 0) return undefined
    return { x: await m.i32(own, L.map.x), y: await m.i32(own, L.map.y), mapId }
  }

  const usables = async (): Promise<Usable[]> => {
    const E = L.elements
    const out: Usable[] = []
    for (const { value } of await m.entries(await m.need(await m.service(E.service), E.all))) {
      const element = value.readBigUInt64LE()
      const use = element === NULL ? NULL : await m.ref(element, E.use)
      const list = use === NULL ? NULL : await m.ref(use, E.skills)
      if (list === NULL) continue
      const skills = new Map<number, number>()
      for (const skill of await m.refs(list))
        skills.set(await m.i32(skill, E.skillId), await m.i32(skill, E.skillUid))
      out.push({ type: await m.i32(use, E.type), use, skills })
    }
    return out
  }

  const house = async (): Promise<House | undefined> => {
    const A = L.auction
    const ui = await openWindow(L.windows.auction)
    if (ui === undefined) return undefined
    const seller = await m.ref(ui, A.seller)
    const cache = await m.ref(await m.service(A.service), A.cache)
    if (seller === NULL || cache === NULL) return undefined
    const sizes = await m.ints(await m.need(seller, A.lotSizes))
    return { type: await m.i32(ui, A.type), cache, sizes }
  }

  const itemOf = async (item: Addr) => {
    const data = await m.need(item, L.item.data)
    return { uid: await m.i32(data, L.item.uid), id: await m.i32(data, L.item.id) }
  }

  /** The object holding what the client knows of the lots of an item on sale. */
  const lotListOf = async (cache: Addr, itemId: number): Promise<Addr> => {
    const A = L.auction
    for (const type of await m.refs(cache)) {
      const items = await m.ref(type, A.typeItems)
      for (const item of items === NULL ? [] : await m.refs(items))
        if ((await m.i32(item, A.itemId)) === itemId) return m.ref(item, A.lots)
    }
    return NULL
  }
  const lotsIn = async (list: Addr, itemId: number, sizes: ReadonlyArray<number>) => {
    const A = L.auction
    const lots: Lot[] = []
    for (const lot of await m.refs(list)) {
      const { uid, id } = await itemOf(await m.need(lot, A.lotItem))
      const prices = await m.longs(await m.need(lot, A.lotPrices))
      if (id !== itemId) throw layoutChanged(`lots of ${id} listed under ${itemId}`)
      if (prices.length !== sizes.length)
        throw layoutChanged(`${prices.length} prices for lots of ${sizes.join('/')}`)
      lots.push({ uid, prices })
    }
    return lots
  }

  const inventory = async () => m.need(await m.service(L.bag.service), L.bag.inventory)

  const carried = async (): Promise<Map<number, number>> => {
    const content = await m.entries(await m.need(await inventory(), L.bag.content))
    const slots = content.map(({ value }) => value.readBigUInt64LE()).filter((a) => a !== NULL)
    const follow = async (objects: ReadonlyArray<Addr>, field: string) => {
      const klasses = await m.pointers(objects)
      const offsets = new Map<Addr, number>()
      for (const k of new Set(klasses)) offsets.set(k, await m.offsetIn(k, field))
      return objects.map((o, i) => o + BigInt(offsets.get(klasses[i]!)!))
    }
    const ints = async (addrs: ReadonlyArray<Addr>) =>
      (await m.readMany(addrs.map((a) => [a, 4] as const))).map((b) => b.readInt32LE())

    const items = await m.pointers(await follow(slots, L.bag.entryItem))
    if (items.includes(NULL)) throw new Error('the bag is changing')
    const quantities = await ints(await follow(items, L.item.quantity))
    const data = await m.pointers(await follow(items, L.item.data))
    if (data.includes(NULL)) throw new Error('the bag is changing')
    const ids = await ints(await follow(data, L.item.id))

    const held = new Map<number, number>()
    for (const [i, id] of ids.entries()) {
      const quantity = quantities[i]!
      if (id <= 0 || quantity < 0) throw layoutChanged(`item ${id} carried ${quantity} times`)
      held.set(id, (held.get(id) ?? 0) + quantity)
    }
    return held
  }

  const averages = async (): Promise<Map<number, number>> => {
    const prices = await m.need(await m.service(L.averages.service), L.averages.prices)
    const all = new Map<number, number>()
    for (const { key, value } of await m.entries(prices))
      all.set(key, Number(value.readBigInt64LE()))
    if (all.size === 0) throw new Error('the client has no average prices yet')
    return all
  }

  const jobLevel = async (): Promise<number | undefined> => {
    const jobs = await m.need(await m.service(L.player.service), L.player.jobs)
    const job = (await m.entries(jobs)).find(({ key }) => key === BREEDER)
    return job && m.i32(job.value.readBigUInt64LE(), L.player.jobLevel)
  }

  const busy = async (): Promise<string | undefined> => {
    const fight = await m.ref(await m.service(L.fight.service), L.fight.fight)
    if (fight !== NULL && (await m.i32(fight, L.fight.state)) !== 0) return 'en combat'
    const player = await m.service(L.player.service)
    for (const flag of L.player.held)
      if (await m.bool(player, flag)) return 'le personnage ne peut pas voyager'
    return undefined
  }

  const kamas = async () => m.i64(await inventory(), L.bag.kamas)

  return {
    openWindow,
    map,
    usables,
    house,
    itemOf,
    lotListOf,
    lotsIn,
    carried,
    averages,
    jobLevel,
    busy,
    kamas
  }
}

// ── acting ──────────────────────────────────────────────────────────────────

const CONNECTION_REFUSED = /ECONNREFUSED/
/** The plugin's own refusals, given before it runs anything in the game. */
const NEVER_RUN = /class_not_found|no_instance|not found$|^bad obj arg|^unsupported arg|^plugin not/

const createActs = (client: BridgeClient, m: Memory, opts: Required<MarketOptions>) => {
  const { alive, log } = opts

  const build = async (request: Request, args: ReadonlyArray<number | boolean>) => {
    const made = await client.rpc({ cmd: 'newobj', klass: request.klass })
    if (made.ok !== true || typeof made.addr !== 'string')
      throw layoutChanged(`cannot make a ${request.klass}: ${String(made.error)}`)
    const done = await client.rpc({
      cmd: 'call',
      klass: request.klass,
      method: '.ctor',
      this: made.addr,
      argc: args.length,
      sig: request.params.map(([type]) => type),
      args
    })
    if (done.ok !== true) throw layoutChanged(`${request.klass}.ctor: ${String(done.error)}`)
    for (const [i, [, field, kind]] of request.params.entries()) {
      const holds = await m[kind](BigInt(made.addr), field)
      if (holds !== args[i])
        throw layoutChanged(`${request.klass}.${field} holds ${holds}, not ${args[i]}`)
    }
    return made.addr
  }

  /** The one and only place where something is done in the game. Never tried twice. */
  const run = async (what: string, cmd: Record<string, unknown>) => {
    let res: Record<string, unknown>
    try {
      res = await client.rpc({ cmd: 'call', ...cmd })
    } catch (err) {
      const message = `${what}: ${messageOf(err)}`
      log(`market: ${message}`)
      throw CONNECTION_REFUSED.test(message) ? new NotSent(message) : new MaybeSent(message)
    }
    log(`market: ${what} → ${JSON.stringify(res)}`)
    if (res.ok === true) return
    const error = String(res.error)
    if (NEVER_RUN.test(error)) throw new NotSent(`${what}: ${layoutChanged(error).message}`)
    throw new MaybeSent(`${what}: ${error}`)
  }

  const beforeSending = async <T>(what: string, prepare: () => Promise<T>): Promise<T> => {
    try {
      if (!(await alive())) throw new Error('the idle timer is not held off')
      return await prepare()
    } catch (err) {
      throw err instanceof NotSent ? err : new NotSent(`${what}: ${messageOf(err)}`)
    }
  }

  /** Hand `request` to `target.method`. `check` runs last, just before the send. */
  const send = async (
    what: string,
    target: { readonly klass: string; readonly addr: Addr; readonly method: string },
    request: Request | undefined,
    args: ReadonlyArray<number | boolean> = [],
    check: () => Promise<void> = async () => undefined
  ) => {
    const obj = await beforeSending(what, async () => {
      const made = request && (await build(request, args))
      await check()
      return made
    })
    await run(what, {
      klass: target.klass,
      method: target.method,
      this: hex(target.addr),
      argc: request ? 1 : 0,
      sig: request ? [request.klass] : [],
      args: obj ? [{ obj }] : []
    })
  }

  const use = async (what: string, { use: element, skills }: Usable, skill: number) => {
    const E = L.elements
    const user = await beforeSending(what, () => m.service(E.user))
    await run(`${what} (type and skill uid ${skills.get(skill)})`, {
      klass: E.user,
      method: E.act,
      this: hex(user),
      argc: 3,
      sig: [E.useClass, 'System.UInt32', 'System.Boolean'],
      args: [{ obj: hex(element) }, skills.get(skill), false]
    })
  }

  return { send, use }
}

// ── the World ───────────────────────────────────────────────────────────────

const POLL_MS = 200
/** Walking to the element included. */
const OPEN_MS = 20_000
const CLOSE_MS = 5_000
const ELEMENT_MS = 8_000
const LOTS_MS = 10_000
/** Answers took 0.3 s on the first trip. */
const EMPTY_MS = 3_000
const JOURNEY_END_MS = 10_000
const START_MS = 5_000
/** For the world map data to load. */
const ROUTES_MS = 5_000
const CRAFT_STEP_MS = 10_000
/** The recipe's ingredients arrive one by one: nothing moved for this long = all there. */
const SETTLED_MS = 1_000

export function createWorld(client: BridgeClient, options: MarketOptions): World {
  const opts: Required<MarketOptions> = {
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    ...options
  }
  const { log, sleep, now } = opts
  const m = createMemory(client, now)
  const see = createReaders(m)
  const act = createActs(client, m, opts)
  const mapIds: Array<readonly [Place, number]> = [...MAP_IDS]
  let entered: { readonly type: number; readonly cache: Addr } | undefined

  const until = async <T>(ms: number, look: () => Promise<T | undefined>) => {
    for (const end = now() + ms; ; await sleep(POLL_MS)) {
      const seen = await look()
      if (seen !== undefined || now() >= end) return seen
    }
  }

  const place = async (): Promise<MappedPlace | undefined> => {
    const here = await see.map()
    if (here && !mapIds.some(([p]) => samePlace(p, here))) mapIds.push([here, here.mapId])
    return here
  }

  /** What the client shows, for the journal, when something did not happen as expected. */
  const logState = async (what: string) => {
    const part = async (name: string, read: () => Promise<unknown>) => {
      const seen = await read().catch((err: unknown) => `unreadable (${messageOf(err)})`)
      return `${name} ${typeof seen === 'string' ? seen : JSON.stringify(seen ?? null)}`
    }
    const windows = async () => {
      const open: string[] = []
      for (const w of Object.values(L.windows))
        if ((await see.openWindow(w)) !== undefined) open.push(w.name)
      return open
    }
    const elements = async () =>
      (await see.usables()).map((e) => ({ type: e.type, skills: Object.fromEntries(e.skills) }))
    log(
      `market: ${what}: the client shows ${[
        await part('map', see.map),
        await part('travelling', travelling),
        await part('busy', see.busy),
        await part('windows', windows),
        await part('usable elements', elements)
      ].join(', ')}`
    )
  }

  const elementFor = async (what: string, skills: ReadonlyArray<number>, type?: number) => {
    const from = now()
    // The character is on the map before its journey is over, and a click before that is lost.
    const still = await until(JOURNEY_END_MS, async () => ((await travelling()) ? undefined : true))
    log(
      `market: ${what}: ${still ? 'the character stands still' : 'STILL TRAVELLING'} after ${now() - from} ms`
    )
    const found = await until(ELEMENT_MS, async () => {
      if (!(await see.map())) return undefined
      for (const e of await see.usables()) {
        const skill = skills.find((s) => e.skills.has(s))
        if (skill !== undefined && (type === undefined || e.type === type)) return { e, skill }
      }
      return undefined
    })
    if (!found) {
      await logState(what)
      throw new NotSent(`${what}: nothing on this map opens it`)
    }
    return found
  }

  const closeWindow = async () => {
    entered = undefined
    for (const window of Object.values(L.windows)) {
      const ui = await see.openWindow(window)
      if (ui === undefined) continue
      const { method, request } = window.close
      await act.send(`close ${window.name}`, { klass: window.klass, addr: ui, method }, request)
      const closed = await until(CLOSE_MS, async () =>
        (await see.openWindow(window)) === undefined ? true : undefined
      )
      if (!closed) {
        await logState(`close ${window.name}`)
        throw new Error(`the ${window.name} window stays open`)
      }
    }
  }

  const openShop = async (shop: Shop) => {
    const { element, type } = SHOPS[shop]
    const what = `open the ${shop} shop`
    await closeWindow()
    const { e, skill } = await elementFor(what, [SKILL.shop], element)
    const before = await m.ref(await m.service(L.auction.service), L.auction.cache)
    await act.use(what, e, skill)
    let seen: House | undefined
    const opened = await until(OPEN_MS, async () => {
      seen = await see.house()
      return seen?.type === type && seen.cache !== before ? seen : undefined
    })
    if (!opened) {
      await logState(what)
      throw new Error(
        `${what}: ${seen ? `house of type ${seen.type}, ${seen.cache === before ? 'old' : 'new'} listing` : 'no window'}`
      )
    }
    entered = { type, cache: opened.cache }
    log(`market: ${shop} shop open, lots of ${opened.sizes.join('/')}`)
  }

  /** The house entered with `openShop`, still open. */
  const inHouse = async (): Promise<House> => {
    const seen = await see.house()
    if (!entered || !seen) throw new Error('no auction house open')
    if (seen.type !== entered.type || seen.cache !== entered.cache)
      throw new Error(`another auction house is open (type ${seen.type}, not ${entered.type})`)
    return seen
  }
  const requests = async () => {
    const addr = await m.need(await m.service(L.auction.service), L.auction.requests)
    const last = L.auction.last
    const asked = (await m.bool(addr, last.any)) && (await m.bool(addr, last.follow))
    return { addr, following: asked ? await m.i32(addr, last.item) : undefined }
  }

  const offers = async (itemId: number): Promise<Offer[]> => {
    const { cache, sizes } = await inHouse()
    const follow = async (id: number, on: boolean) => {
      const target = { klass: L.auction.requestClass, addr: (await requests()).addr }
      const what = `${on ? 'follow' : 'unfollow'} item ${id}`
      await act.send(what, { ...target, method: L.auction.follow }, L.auction.followRequest, [
        id,
        on
      ])
    }
    const { following } = await requests()
    if (following !== undefined) await follow(following, false)
    const before = await see.lotListOf(cache, itemId)
    const askedAt = now()
    await follow(itemId, true)
    const list = await until(LOTS_MS, async () => {
      const current = await see.lotListOf(cache, itemId)
      return current !== before && current !== NULL ? current : undefined
    })
    if (list === undefined) throw new Error(`no fresh lots of ${itemId} from the server`)
    // Unfollowing empties the list, which looks like an answer: only a lasting one means unsold.
    const lots =
      (await until(EMPTY_MS, async () => {
        const current = await see.lotListOf(cache, itemId)
        if (current === before || current === NULL) return undefined
        const read = await see.lotsIn(current, itemId, sizes)
        return read.length > 0 ? read : undefined
      })) ?? []
    await inHouse()
    const found = sizes.flatMap((lot, i) => {
      const prices = lots.flatMap(({ prices }) => (prices[i]! > 0 ? prices[i]! : []))
      return prices.length > 0 ? [{ lot, price: Math.min(...prices) }] : []
    })
    log(
      `market: item ${itemId}, answered in ${now() - askedAt} ms: ${found.map((o) => `${o.lot} at ${o.price}`).join(', ') || 'none on sale'}`
    )
    return found
  }

  /** The uid to buy, when this very lot is on sale at this very price. */
  const uidOf = async ({ itemId, lot, price }: Purchase): Promise<number> => {
    const { cache, sizes } = await inHouse()
    if ((await requests()).following !== itemId)
      throw new Error(`item ${itemId} is not followed, its price may be old`)
    const list = await see.lotListOf(cache, itemId)
    if (list === NULL) throw new Error(`no lots of ${itemId} known`)
    const at = sizes.indexOf(lot)
    if (at < 0) throw new Error(`no lots of ${lot} here`)
    const lots = await see.lotsIn(list, itemId, sizes)
    const found = lots.find(({ prices }) => prices[at] === price)
    if (!found)
      throw new Error(`${lot} at ${price} is gone, now ${lots.map((l) => l.prices[at]).join(', ')}`)
    if (found.uid <= 0) throw layoutChanged(`lot uid ${found.uid}`)
    return found.uid
  }

  const buy = async (purchase: Purchase) => {
    const { itemId, lot, price } = purchase
    const what = `buy ${lot} × item ${itemId} at ${price}`
    if (!Number.isSafeInteger(price) || price <= 0) throw new NotSent(`${what}: not a price`)
    let uid: number
    let addr: Addr
    try {
      uid = await uidOf(purchase)
      addr = (await requests()).addr
    } catch (err) {
      throw new NotSent(`${what}: ${messageOf(err)}`)
    }
    const target = { klass: L.auction.requestClass, addr, method: L.auction.buy }
    await act.send(`${what} (uid ${uid})`, target, L.auction.buyRequest, [uid, lot, price], () =>
      uidOf(purchase).then((again) => {
        if (again !== uid) throw new Error('the lot has just changed')
      })
    )
  }

  const travelling = async () => {
    const addr = await m.service(L.travel.service)
    return (await m.bool(addr, L.travel.running)) || (await m.bool(addr, L.travel.computing))
  }
  let routesFor: Addr | undefined
  /**
   * A first journey that has to load the world map data itself fails: the client starts a search
   * inside the one that ends, refuses it ("Pathfinding already in progress"), and takes itself for
   * computing until it is closed (2026-12-25).
   */
  const loadRoutes = async () => {
    const R = L.routes
    const finder = await m.need(await m.service(R.service), R.finder)
    if (finder === routesFor) return
    await act.send(
      'load the world map',
      { klass: R.finderClass, addr: finder, method: R.load },
      undefined
    )
    routesFor = finder
    await sleep(ROUTES_MS)
  }

  const travel = async (to: MappedPlace) => {
    const mapId = to.mapId ?? mapIds.find(([p]) => samePlace(p, to))?.[1]
    const what = `travel to ${to.x},${to.y}`
    if (mapId === undefined) throw new NotSent(`${what}: unknown map`)
    const T = L.travel
    const addr = await m.service(T.service)
    if (await travelling()) {
      await act.send('stop the journey', { klass: T.service, addr, method: T.stop }, T.stopRequest)
      const stopped = await until(START_MS, async () => ((await travelling()) ? undefined : true))
      if (!stopped) {
        // A search that failed never ends. A journey that goes on must not be sent twice.
        if (await m.bool(addr, T.running))
          throw new NotSent(`${what}: the journey under way does not stop`)
        log(`market: ${what}: the search under way is dead, going anyway`)
      }
    }
    await loadRoutes()
    const from = (await see.map())?.mapId
    const target = { klass: T.service, addr, method: T.go }
    await act.send(`${what} (map ${mapId})`, target, T.goRequest, [mapId, true])
    const started = await until(START_MS, async () =>
      (await travelling()) || (await see.map())?.mapId !== from ? true : undefined
    )
    log(
      `market: ${what} from map ${from ?? 'unknown'}: ${started ? 'under way' : 'the client did not start'}`
    )
    if (!started) await logState(what)
  }

  const openWorkshop = async () => {
    const what = 'open the workshop'
    await closeWindow()
    const { e, skill } = await elementFor(what, [SKILL.workshop])
    await act.use(what, e, skill)
    const opened = await until(OPEN_MS, async () => {
      const ui = await see.openWindow(L.windows.workshop)
      return ui !== undefined && (await m.i32(ui, L.craft.skill)) === skill ? true : undefined
    })
    if (!opened) {
      await logState(what)
      throw new Error(`${what}: no window for skill ${skill}`)
    }
  }

  const paddocksOpen = async () => (await see.openWindow(L.windows.paddocks)) !== undefined

  const openPaddocks = async () => {
    const what = 'open the paddocks'
    if (await paddocksOpen()) {
      log(`market: ${what}: already open`)
      return
    }
    await closeWindow()
    const { e, skill } = await elementFor(what, SKILL.paddocks, ELEMENT.paddock)
    await act.use(what, e, skill)
    const opened = await until(OPEN_MS, () => see.openWindow(L.windows.paddocks))
    if (opened === undefined) {
      await logState(what)
      throw new Error(`${what}: no window`)
    }
  }

  const craft = async (fuelId: number, count: number) => {
    const C = L.craft
    const what = `craft ${count} × item ${fuelId}`
    if (!Number.isSafeInteger(count) || count <= 0) throw new NotSent(`${what}: not a count`)
    const window = async () => {
      const ui = await see.openWindow(L.windows.workshop)
      if (ui === undefined) throw new NotSent(`${what}: no workshop open`)
      return ui
    }
    const table = async () => {
      const ui = await window()
      const result = await m.ref(ui, C.result)
      const makes = result === NULL ? undefined : (await see.itemOf(result)).id
      return { result, makes, count: await m.i32(ui, C.count) }
    }
    type Table = Awaited<ReturnType<typeof table>>
    /** Waits until the table shows what `wanted` says and has stopped changing. */
    const settled = async (step: string, wanted: (t: Table) => boolean) => {
      let last: Table | undefined
      let since = now()
      const ready = await until(CRAFT_STEP_MS, async () => {
        const t = await table()
        if (t.result !== last?.result || t.count !== last.count) since = now()
        last = t
        return wanted(t) && now() - since >= SETTLED_MS ? t : undefined
      })
      log(`market: ${what}, ${step}: table makes ${last?.count} × ${last?.makes}`)
      if (!ready) throw new NotSent(`${what}: ${step} not seen, nothing launched`)
    }

    const service = { klass: C.service, addr: await m.service(C.service) }
    const ui = await window()
    const before = (await table()).result
    const clear = { klass: L.windows.workshop.klass, addr: ui, method: C.clear }
    await act.send('clear the craft table', clear, undefined)
    const choose = { ...service, method: C.choose }
    await act.send(`choose recipe ${fuelId}`, choose, C.chooseRequest, [fuelId])
    await settled('recipe', (t) => t.makes === fuelId && t.result !== before)
    if ((await table()).count !== count) {
      const setCount = { ...service, method: C.setCount }
      await act.send(`set the count to ${count}`, setCount, C.countRequest, [count])
    }
    await settled('count', (t) => t.makes === fuelId && t.count === count)
    const launch = { ...service, method: C.launch }
    await act.send(what, launch, C.launchRequest, [true], async () => {
      const t = await table()
      if (t.makes !== fuelId || t.count !== count) throw new Error('the craft table has changed')
    })
  }

  return {
    place,
    busy: see.busy,
    travel,
    openShop,
    openWorkshop,
    closeWindow,
    openPaddocks,
    paddocksOpen,
    averages: see.averages,
    carried: see.carried,
    kamas: see.kamas,
    jobLevel: see.jobLevel,
    offers,
    buy,
    craft
  }
}
