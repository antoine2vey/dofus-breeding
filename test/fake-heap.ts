export type Value = bigint | number | boolean

/** The client's memory, down to the class metadata: every field takes 8 bytes. */
export class Heap {
  constructor(private next = 0x10000n) {}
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
