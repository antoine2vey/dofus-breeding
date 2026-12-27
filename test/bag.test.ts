import { describe, expect, it } from 'vitest'
import {
  type BridgeClient,
  LAYOUT,
  readExtracts,
  readMakinas
} from '../packages/live/src/bridge.js'

type Json = Record<string, unknown>
const F = LAYOUT.fill
const list = (items: unknown[]) => ({ _size: items.length, _items: { items } })

/** A dictionary entry as the bridge dumps it: hash, next, key, address. */
const place = (key: number, slot: number, next = -1) => {
  const b = Buffer.alloc(24)
  b.writeInt32LE(next, 4)
  b.writeInt32LE(key, 8)
  b.writeBigUInt64LE(BigInt(slot), 16)
  return { $hex: b.toString('hex') }
}
const item = (addr: string, id: number, typeId: number, qty: number, effects: string) => ({
  $addr: addr,
  $type: F.entry,
  [F.qty]: qty,
  [F.data]: {
    $addr: `${addr}d`,
    [F.uid]: id * 10,
    [F.template]: { id, typeId },
    [F.effects]: { $addr: effects }
  },
  [F.ref]: { $addr: `${addr}f` }
})

/** The breeding window on its cosmetics tab: the panel's own list is empty. */
const objects: Record<string, Json> = {
  [F.bag.service]: { [F.bag.inventory]: { $addr: '0x1' } },
  '0x1': { [F.bag.content]: { $addr: '0x2' } },
  '0x2': {
    _count: 4,
    _entries: { items: [place(1, 0x10), place(2, 0x11), place(3, 0x99, -3), place(4, 0x12)] }
  },
  '0x10': { [F.bag.item]: { $addr: '0xa0' } },
  '0x11': { [F.bag.item]: { $addr: '0xb0' } },
  '0x12': { [F.bag.item]: { $addr: '0xc0' } },
  '0xa0': item('0xa0', 33331, F.extractType, 34, '0xe1'),
  '0xb0': item('0xb0', 33377, 323, 36, '0xe2'),
  '0xc0': { ...item('0xc0', 7, 1, 1, '0xe1'), $type: 'mn' },
  '0xe1': list([{ actionId: 3820, gaugeValue: 6000, cap: 80000 }]),
  '0xe2': list([
    { actionId: 3838, value: 20 },
    { actionId: 3837, value: 4 }
  ])
}
const client = {
  dump: async (t: { klass?: string; addr?: string }) => {
    const o = objects[(t.klass ?? t.addr)!]
    if (!o) throw new Error(`nothing at ${t.klass ?? t.addr}`)
    return o
  },
  dumpMany: async (addrs: string[]) =>
    addrs.map((a) => {
      if (!objects[a]) throw new Error(`nothing at ${a}`)
      return objects[a]
    })
} as unknown as BridgeClient

describe('what the player carries, whatever tab the panel shows', () => {
  it('lists the extracts of the bag', async () => {
    expect(await readExtracts(client)).toEqual([
      {
        id: 33331,
        bar: 5,
        add: 6000,
        cap: 80000,
        qty: 34,
        uid: 333310,
        data: '0xa0d',
        ref: '0xa0f'
      }
    ])
  })

  it('lists the makinas of the bag', async () => {
    expect(await readMakinas(client)).toEqual([
      { entry: '0xb0', id: 33377, qty: 36, gen: 4, sexChoice: false, bonus: 20 }
    ])
  })
})
