// Bridge reader — read-only. Talks to the in-process module (packages/bridge) over its line-JSON door
// on 127.0.0.1:47777 and flattens the client's own breeding objects into a BridgeState. Only
// `objdump` is used here: no `call`, nothing that can change the game.
//
// The client is IL2CPP with obfuscated member names. Every obfuscated name lives in LAYOUT below;
// a client update that renames them makes `readBridgeState` throw a "layout changed" error instead of
// returning half-true state. Field meanings were established on 2026-12-14 (HANDOFF_NATIVE.md §4b).

import net from 'node:net'
import type { BridgeRide, BridgeState } from '@dd/core'

export const LAYOUT = {
  paddockUi: 'Core.UILogic.Breeding.PaddockUi',
  ui: {
    stable: 'm_stable', // BreedingLine — rides in the stable (mj)
    paddock: 'paddock', // BreedingLine — rides in the OPEN paddock (verified 2026-12-14)
    info: 'm_paddockInfo', // PaddockInfo of the paddock the client holds details for
    tabs: 'paddockTabs', // Dictionary<int, bool>: paddock index → unlocked
    service: 'm_breedingService' // ffy
  },
  line: { list: '<initialList>k__BackingField' },
  info: { rides: 'rides', gauges: 'gaugesValues', active: 'activeGauges' },
  service: { openPaddock: '<dvbo>k__BackingField' }, // index of the open paddock (verified: 3 → 1)
  ride: {
    uuid: 'dfjm',
    colourId: 'dfjn',
    name: 'dfjr',
    family: 'dfjs',
    level: 'dfjt',
    sex: 'dfju', // enum n: 0 = male, 1 = female
    xp: 'dfjv',
    line: 'dfjw', // BreedingLineType: 0 = Stable, 1 = Paddock
    parentA: 'dfjx',
    parentB: 'dfjy',
    fertile: 'dfjz', // false = stérile
    serenity: 'dfkb',
    gauges: 'dfkc' // Dictionary<l, int>: protocol gauge kind → value
  }
} as const

type Json = Record<string, unknown>

export interface BridgeClientOptions {
  readonly host?: string
  readonly port?: number
  readonly timeoutMs?: number
}

export const createBridgeClient = (opts: BridgeClientOptions = {}) => {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 47777
  const timeoutMs = opts.timeoutMs ?? 20000

  const rpc = (cmd: Json): Promise<Json> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => socket.write(`${JSON.stringify(cmd)}\n`))
      let buf = ''
      socket.setEncoding('utf8')
      socket.setTimeout(timeoutMs, () => {
        socket.destroy()
        reject(new Error(`bridge timeout on ${String(cmd.cmd)}`))
      })
      socket.on('data', (d: string) => {
        buf += d
        if (!buf.endsWith('\n')) return
        socket.end()
        try {
          resolve(JSON.parse(buf) as Json)
        } catch (err) {
          reject(err as Error)
        }
      })
      socket.on('error', reject)
    })

  /** objdump one object (by class or address) and return its root, or throw. */
  const dump = async (target: { klass: string } | { addr: string }, depth: number, maxItems = 300) => {
    const res = await rpc({ cmd: 'objdump', ...target, depth, maxItems })
    if (res.ok !== true) throw new Error(`objdump failed: ${JSON.stringify(res).slice(0, 200)}`)
    const root = (Array.isArray(res.objects) ? res.objects[0] : res) as Json | undefined
    if (!root) throw new Error(`objdump returned nothing for ${JSON.stringify(target)}`)
    return root
  }

  return { rpc, dump, ping: () => rpc({ cmd: 'ping' }) }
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

const readRide = async (
  client: BridgeClient,
  addr: string,
  inOpenPaddock: (uuid: string) => boolean,
  openIndex: number | undefined
): Promise<BridgeRide> => {
  const F = LAYOUT.ride
  const o = await client.dump({ addr }, 1)
  const uuid = o[F.uuid]
  if (typeof uuid !== 'string' || !UUID.test(uuid)) throw layoutChanged(`ride uuid (${F.uuid})`)
  if (typeof o[F.name] !== 'string' || typeof o[F.fertile] !== 'boolean')
    throw layoutChanged('ride name/fertile')
  const gaugesAddr = addrOf(o[F.gauges])
  const gauges = gaugesAddr
    ? dictEntries(await client.dump({ addr: gaugesAddr }, 3)).map((e) => ({
        kind: enumV(e.key) ?? -1,
        value: Number(e.value) || 0
      }))
    : []
  const parents = [Number(o[F.parentA]) || 0, Number(o[F.parentB]) || 0]
  const line = enumV(o[F.line])
  // Membership in the open paddock's own list beats the line flag; a paddock ride we cannot place
  // stays unnamed rather than being claimed for the étable.
  const location: BridgeRide['location'] =
    inOpenPaddock(uuid) && openIndex !== undefined
      ? { kind: 'paddock', index: openIndex }
      : line === 0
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
export async function readBridgeState(client: BridgeClient): Promise<BridgeState> {
  const ui = await client.dump({ klass: LAYOUT.paddockUi }, 1)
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

  const infoAddr = addrOf(ui[U.info])
  const info = infoAddr ? await client.dump({ addr: infoAddr }, 4) : undefined
  const openUuids = new Map<string, string>() // uuid → object address
  // The open paddock's rides: its BreedingLine (where the client actually lists them), plus
  // PaddockInfo.rides in case a build fills that one instead.
  const paddockLineAddr = addrOf(ui[U.paddock])
  const paddockLine = paddockLineAddr ? await client.dump({ addr: paddockLineAddr }, 3) : undefined
  const openRideRefs = [
    ...listItems(paddockLine?.[LAYOUT.line.list]),
    ...(info ? listItems(info[LAYOUT.info.rides]) : [])
  ]
  {
    for (const r of openRideRefs) {
      const a = addrOf(r)
      if (!a) continue
      const ride = await client.dump({ addr: a }, 1)
      const uuid = ride[LAYOUT.ride.uuid]
      if (typeof uuid === 'string') openUuids.set(uuid, a)
    }
  }
  const openPaddock =
    info && openIndex !== undefined
      ? {
          index: openIndex,
          // PaddockGauge enum = protocol bar kind + 1; enum 0 is an unused slot.
          bars: dictEntries(info[LAYOUT.info.gauges])
            .map((e) => ({ kind: (enumV(e.key) ?? 0) - 1, value: Number(e.value) || 0 }))
            .filter((b) => b.kind >= 0)
            .sort((a, b) => a.kind - b.kind),
          checked: listItems(info[LAYOUT.info.active])
            .map((v) => (enumV(v) ?? 0) - 1)
            .filter((k) => k >= 0)
        }
      : null

  // Every ride.
  const stableAddr = addrOf(ui[U.stable])
  if (!stableAddr) throw layoutChanged(`${U.stable} missing on PaddockUi`)
  const line = await client.dump({ addr: stableAddr }, 3)
  const list = line[LAYOUT.line.list]
  if (!list) throw layoutChanged(`${LAYOUT.line.list} missing on BreedingLine`)
  const rides: BridgeRide[] = []
  for (const item of listItems(list)) {
    const a = addrOf(item)
    if (a) rides.push(await readRide(client, a, (u) => openUuids.has(u), openIndex))
  }
  // A ride listed only by the open paddock (not by the stable line) is still part of the herd.
  const seen = new Set(rides.map((r) => r.uuid))
  for (const [uuid, a] of openUuids)
    if (!seen.has(uuid)) rides.push(await readRide(client, a, () => true, openIndex))

  return { rides, openPaddock, paddocks, readAt: Date.now() }
}
