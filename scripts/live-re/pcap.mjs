// Minimal pcapng -> per-direction reassembled TCP payloads for port 5555.
import fs from 'node:fs'

const b = fs.readFileSync(process.argv[2])
let o = 0
const ifaces = []
const segs = { c2s: new Map(), s2c: new Map() }
let pk = 0
while (o + 12 <= b.length) {
  const type = b.readUInt32LE(o),
    len = b.readUInt32LE(o + 4)
  if (type === 1) ifaces.push(b.readUInt16LE(o + 8))
  if (type === 6) {
    const iface = b.readUInt32LE(o + 8),
      cap = b.readUInt32LE(o + 20)
    let p = b.subarray(o + 28, o + 28 + cap),
      lt = ifaces[iface]
    if (lt === 1) {
      let et = p.readUInt16BE(12),
        off = 14
      if (et === 0x8100) {
        et = p.readUInt16BE(16)
        off = 18
      }
      if (et !== 0x0800) {
        o += len
        continue
      }
      p = p.subarray(off)
    }
    if (p[0] >> 4 === 4 && p[9] === 6) {
      const ihl = (p[0] & 15) * 4,
        tot = p.readUInt16BE(2),
        t = p.subarray(ihl, tot)
      const sp = t.readUInt16BE(0),
        dp = t.readUInt16BE(2),
        seq = t.readUInt32BE(4),
        doff = (t[12] >> 4) * 4
      const pay = t.subarray(doff)
      pk++
      if (pay.length) {
        const dir = dp === 5555 ? 'c2s' : sp === 5555 ? 's2c' : null
        if (dir && !segs[dir].has(seq)) segs[dir].set(seq, Buffer.from(pay))
      }
    }
  }
  o += len
}
for (const dir of ['c2s', 's2c']) {
  const arr = [...segs[dir].entries()].sort((a, b) => (a[0] - b[0]) | 0)
  let out = [],
    next = null,
    gaps = 0
  for (const [seq, pay] of arr) {
    if (next === null) next = seq
    const d = (seq - next) | 0
    if (d < 0) {
      if (-d < pay.length) {
        out.push(pay.subarray(-d))
        next = (seq + pay.length) >>> 0
      }
      continue
    }
    if (d > 0) gaps++
    out.push(pay)
    next = (seq + pay.length) >>> 0
  }
  const buf = Buffer.concat(out)
  fs.writeFileSync(`${process.argv[3]}/${dir}.bin`, buf)
  console.log(dir, 'segments', arr.length, 'bytes', buf.length, 'gaps', gaps)
}
console.log('tcp packets', pk, 'linktypes', ifaces)
