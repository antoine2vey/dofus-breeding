// Keep the character out of "Vous êtes en état inactif" during long automated runs.
//
// The client's inactivity detector listens to Unity input events; our bridge calls are not input,
// so they never reset it, and simulated input is dropped while Dofus is in the background. So the
// detector's own timer reset is called, from inside the game:
//
//   1. The detector is the only listener of `UnityEngine.InputSystem.InputManager.m_EventListeners`
//      (a CallbackArray struct: count at +8, first delegate at +16) — its `m_target`. Its class name
//      is obfuscated and changes with each client update (`esl`, then `eqq` on 2026-12-15), so it is
//      always rediscovered from the readable InputManager anchor.
//   2. It holds three CancellationTokenSource timers. Setup stores all three and arms Task.Delay
//      with 1 200 000 ms and 1 800 000 ms; the reset is the parameterless method that stores exactly
//      two of them with the same two constants (a real click does the same). Found from machine
//      code only (methodinfo → readmem): nothing is called to find out what it does — `Reset()`
//      unsubscribes the detector (game restart needed), another method enters the inactive state.
//   3. Look-alikes store the same two fields with tiny delays; they never match (no constants).
//   4. Fail closed: no unique setup and reset → refuse, with the reason. After each call, the two
//      timers must have been recreated, else the caller stops acting.

import type { BridgeClient } from './bridge.js'

type Json = Record<string, unknown>

const INPUT_MANAGER = 'UnityEngine.InputSystem.InputManager'
const LISTENERS = 'm_EventListeners'
const CTS = 'System.Threading.CancellationTokenSource'
const POPUP_MS = 1_200_000
const NEXT_MS = 1_800_000
const NEVER = new Set(['.ctor', '.cctor', 'Reset', 'Finalize'])
const OBJECT_METHODS = new Set([
  'Equals',
  'Finalize',
  'GetHashCode',
  'GetType',
  'MemberwiseClone',
  'ToString',
  'ReferenceEquals',
  'InternalGetHashCode',
  'FieldGetter',
  'FieldSetter'
])

export interface IdleReset {
  readonly detector: string
  readonly klass: string
  readonly method: string
  /** Offsets of the three timers, and the two the reset recreates. */
  readonly timers: ReadonlyArray<number>
  readonly resets: ReadonlyArray<number>
  readonly setup: string
}

const addrOf = (v: unknown) => (v as Json | null)?.$addr as string | undefined
const hex = (n: bigint) => `0x${n.toString(16)}`

/** Timer fields this code stores: `REX.W 89 /r` to [reg+disp] (disp8 or disp32), never rsp-based. */
export function storedOffsets(code: Uint8Array, offsets: ReadonlyArray<number>): Set<number> {
  const out = new Set<number>()
  for (let i = 0; i + 3 < code.length; i++) {
    const rex = code[i]!
    if ((rex & 0xf8) !== 0x48 || code[i + 1] !== 0x89) continue
    const modrm = code[i + 2]!
    const mod = modrm >> 6
    const rm = modrm & 7
    if (rm === 4) continue // SIB: a stack slot, not a field of `this`
    let disp: number | undefined
    if (mod === 1) disp = code[i + 3]!
    else if (mod === 2 && i + 6 < code.length)
      disp = code[i + 3]! | (code[i + 4]! << 8) | (code[i + 5]! << 16) | (code[i + 6]! << 24)
    if (disp !== undefined && offsets.includes(disp)) out.add(disp)
  }
  return out
}

/** Does the code hold this 32-bit immediate (little endian)? */
export function hasImm32(code: Uint8Array, v: number): boolean {
  const b = [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]
  for (let i = 0; i + 3 < code.length; i++)
    if (code[i] === b[0] && code[i + 1] === b[1] && code[i + 2] === b[2] && code[i + 3] === b[3])
      return true
  return false
}

export interface MethodCode {
  readonly name: string
  readonly params: ReadonlyArray<string>
  readonly code: Uint8Array
}

/** Pick setup and reset among the detector's methods, or say why not (pure). */
export function pickIdleReset(
  methods: ReadonlyArray<MethodCode>,
  timers: ReadonlyArray<number>
): { setup: string; reset: string; resets: number[] } | { error: string } {
  const info = methods.map((m) => ({
    ...m,
    stores: storedOffsets(m.code, timers),
    delays: hasImm32(m.code, POPUP_MS) && hasImm32(m.code, NEXT_MS)
  }))
  const setups = info.filter((m) => m.stores.size === timers.length && m.delays)
  if (setups.length !== 1)
    return {
      error: `expected one setup method (stores all ${timers.length} timers, 20/30 min delays), found ${setups.map((m) => m.name).join(', ') || 'none'}`
    }
  const resets = info.filter(
    (m) =>
      !NEVER.has(m.name) &&
      m.params.length === 0 &&
      m.stores.size === 2 &&
      m.delays &&
      m !== setups[0]
  )
  if (resets.length !== 1)
    return {
      error: `expected one reset method (no parameters, stores 2 timers, 20/30 min delays), found ${resets.map((m) => m.name).join(', ') || 'none'}`
    }
  return {
    setup: setups[0]!.name,
    reset: resets[0]!.name,
    resets: [...resets[0]!.stores].sort((a, b) => a - b)
  }
}

const readBytes = async (client: BridgeClient, addr: bigint, len: number) => {
  const r = await client.rpc({ cmd: 'readmem', addr: hex(addr), len })
  if (typeof r.hex !== 'string') throw new Error(`readmem ${hex(addr)} failed`)
  return Buffer.from(r.hex, 'hex')
}

/** Find the detector and its reset method from the readable InputManager anchor (read-only). */
export async function findIdleReset(client: BridgeClient): Promise<IdleReset> {
  const im = await client.rpc({
    cmd: 'objdump',
    klass: INPUT_MANAGER,
    depth: 1,
    maxInstances: 2,
    maxItems: 1
  })
  const ims = (Array.isArray(im.objects) ? im.objects : []) as Json[]
  if (ims.length !== 1) throw new Error(`expected one ${INPUT_MANAGER}, found ${ims.length}`)
  const arr = ims[0]![LISTENERS] as Json | undefined
  if (typeof arr?.$hex !== 'string') throw new Error(`${LISTENERS} not readable`)
  const raw = Buffer.from(arr.$hex, 'hex')
  const count = raw.readInt32LE(8)
  if (count !== 1) throw new Error(`expected one input listener (the detector), found ${count}`)
  const delegate = raw.readBigUInt64LE(16)
  if (!delegate) throw new Error('input listener delegate is null')
  const del = await client.dump({ addr: hex(delegate) }, 1, 1)
  const target = del.m_target as Json | null
  const detector = addrOf(target)
  const klass = target?.$type as string | undefined
  if (!detector || !klass) throw new Error('input listener has no target object')

  // The three timers and their offsets (one refreshes every ~5 s: read until all three line up).
  let timers: number[] = []
  for (let t = 0; t < 5 && timers.length !== 3; t++) {
    const o = await client.dump({ addr: detector }, 1, 1)
    const want = new Map(
      Object.entries(o)
        .filter(([, v]) => (v as Json | null)?.$type === CTS)
        .map(([k, v]) => [BigInt(addrOf(v)!), k])
    )
    if (want.size !== 3) throw new Error(`expected 3 timers on ${klass}, found ${want.size}`)
    const mem = await readBytes(client, BigInt(detector), 0x200)
    timers = []
    for (let off = 0x10; off + 8 <= mem.length; off += 8)
      if (want.has(mem.readBigUInt64LE(off))) timers.push(off)
  }
  if (timers.length !== 3) throw new Error(`could not place the 3 timers of ${klass}`)

  // Its methods' machine code, each up to the next method of the class (IL2CPP lays them out
  // contiguously); a method sharing its code with another is skipped.
  const ci = await client.rpc({ cmd: 'classinfo', klass })
  const names = [...new Set((ci.methods as string[] | undefined) ?? [])].filter(
    (n) => !OBJECT_METHODS.has(n)
  )
  const found: Array<{ name: string; params: string[]; code: bigint }> = []
  for (const name of names) {
    const mi = await client.rpc({ cmd: 'methodinfo', klass, name })
    for (const o of (mi.overloads as Json[] | undefined) ?? [])
      if (o.declaring === klass && typeof o.code === 'string' && BigInt(o.code) !== 0n)
        found.push({ name, params: (o.params as string[]) ?? [], code: BigInt(o.code) })
  }
  found.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
  const methods: MethodCode[] = []
  for (let i = 0; i < found.length; i++) {
    const m = found[i]!
    const next = found.slice(i + 1).find((x) => x.code > m.code)?.code
    if (found[i + 1]?.code === m.code) continue
    const len = next && next - m.code <= 4096n ? Number(next - m.code) : 2048
    methods.push({ name: m.name, params: m.params, code: await readBytes(client, m.code, len) })
  }
  const pick = pickIdleReset(methods, timers)
  if ('error' in pick) throw new Error(`idle reset not identified on ${klass}: ${pick.error}`)
  return { detector, klass, method: pick.reset, timers, resets: pick.resets, setup: pick.setup }
}

/**
 * Call the reset once and check it worked: the two timers it recreates must now be new objects.
 * Returns false (and why) rather than going on blind.
 */
export async function keepAlive(
  client: BridgeClient,
  r: IdleReset
): Promise<{ ok: boolean; error?: string }> {
  const read = async () => {
    const mem = await readBytes(client, BigInt(r.detector), Math.max(...r.timers) + 8)
    return r.resets.map((off) => mem.readBigUInt64LE(off))
  }
  const before = await read()
  const res = await client.rpc({
    cmd: 'call',
    klass: r.klass,
    method: r.method,
    this: r.detector,
    argc: 0,
    sig: [],
    args: []
  })
  if (res.ok !== true)
    return {
      ok: false,
      error: `${r.klass}.${r.method} call failed: ${JSON.stringify(res).slice(0, 160)}`
    }
  const after = await read()
  const renewed = before.filter((b, i) => after[i] !== b && after[i] !== 0n).length
  if (renewed !== r.resets.length)
    return {
      ok: false,
      error: `${r.klass}.${r.method} did not recreate its ${r.resets.length} timers (${renewed} changed)`
    }
  return { ok: true }
}

/** Keeps one IdleReset per bridge session; re-discovers once when a call or check fails. */
export function createKeepAlive(client: () => BridgeClient, log: (msg: string) => void) {
  let found: IdleReset | undefined
  let dead = ''
  return {
    get dead() {
      return dead
    },
    /** True when the reset was called and checked. False = stop acting (the reason is logged). */
    async ping(): Promise<boolean> {
      if (dead) return false
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!found) {
            found = await findIdleReset(client())
            log(
              `keep-alive: ${found.klass}.${found.method} (setup ${found.setup}, timers ${found.resets.map((o) => `+0x${o.toString(16)}`).join('/')})`
            )
          }
          const r = await keepAlive(client(), found)
          if (r.ok) return true
          log(`keep-alive: ${r.error}`)
        } catch (err) {
          log(`keep-alive: ${(err as Error).message}`)
        }
        found = undefined // the game restarted or the detector changed: look again once
      }
      dead = 'idle reset unavailable'
      return false
    },
    /** A new bridge (re-injected game): find the detector again. */
    reset() {
      found = undefined
      dead = ''
    }
  }
}
