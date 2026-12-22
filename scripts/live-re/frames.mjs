import fs from 'node:fs'
export function varint(b, o) {
  let r = 0n,
    s = 0n,
    x
  do {
    x = b[o++]
    r |= BigInt(x & 127) << s
    s += 7n
  } while (x & 128)
  return [r, o]
}
// schemaless decode: returns [{f, wt, v}] or null if not valid protobuf
export function pb(b) {
  const out = []
  let o = 0
  try {
    while (o < b.length) {
      let k
      ;[k, o] = varint(b, o)
      const f = Number(k >> 3n),
        wt = Number(k & 7n)
      if (f === 0) return null
      if (wt === 0) {
        let v
        ;[v, o] = varint(b, o)
        out.push({ f, wt, v })
      } else if (wt === 2) {
        let l
        ;[l, o] = varint(b, o)
        l = Number(l)
        if (o + l > b.length) return null
        out.push({ f, wt, v: b.subarray(o, o + l) })
        o += l
      } else if (wt === 5) {
        out.push({ f, wt, v: b.readFloatLE(o) })
        o += 4
      } else if (wt === 1) {
        out.push({ f, wt, v: b.readDoubleLE(o) })
        o += 8
      } else return null
    }
  } catch {
    return null
  }
  return out
}
const printable = (s) => /^[\x20-\x7e\u00a0-\uffff\n]*$/.test(s)
export function show(b, depth = 0) {
  const fields = pb(b)
  if (!fields || depth > 8) return null
  return fields.map(({ f, wt, v }) => {
    if (wt !== 2)
      return {
        [f]: typeof v === 'bigint' ? (v > 2n ** 53n ? (v - 2n ** 64n).toString() : Number(v)) : v
      }
    const s = v.toString('utf8')
    if (v.length && printable(s) && !pb(v)?.length) return { [f]: s }
    const sub = v.length ? show(v, depth + 1) : []
    if (sub && v.length > 1) return { [f]: sub }
    return { [f]: printable(s) ? s : `hex:${v.toString('hex')}` }
  })
}
export function frames(buf) {
  const msgs = []
  let o = 0
  while (o < buf.length) {
    let l, s
    ;[l, s] = varint(buf, o)
    l = Number(l)
    if (s + l > buf.length) break
    msgs.push(buf.subarray(s, s + l))
    o = s + l
  }
  return msgs
}
// envelope -> {kind, type, body}
export function unwrap(m) {
  const top = pb(m)
  if (!top) return null
  for (const t of top)
    if (t.wt === 2) {
      const inner = pb(t.v)
      const anyF = inner?.find(
        (x) => x.wt === 2 && pb(x.v)?.[0]?.v?.toString?.().startsWith('type.ankama.com/')
      )
      if (anyF) {
        const a = pb(anyF.v)
        return {
          env: t.f,
          type: a[0].v.toString().slice(16),
          body: a[1]?.v ?? Buffer.alloc(0),
          extra: inner.filter((x) => x !== anyF)
        }
      }
    }
  return { env: null, type: '?', body: m }
}
if (process.argv[1]?.endsWith('frames.mjs')) {
  for (const dir of ['s2c', 'c2s']) {
    const ms = frames(fs.readFileSync(`${process.argv[2]}/${dir}.bin`)).map(unwrap)
    const counts = {}
    for (const m of ms) {
      counts[m.type] ??= [0, 0]
      counts[m.type][0]++
      counts[m.type][1] += m.body.length
    }
    console.log(dir, ms.length, 'messages')
    console.log(
      Object.entries(counts)
        .sort((a, b) => b[1][1] - a[1][1])
        .map(([t, [n, s]]) => `${t} x${n} ${s}B`)
        .join(' | ')
    )
  }
}
