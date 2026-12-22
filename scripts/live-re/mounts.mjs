import fs from 'node:fs'
import { frames, pb, unwrap } from './frames.mjs'

const ms = frames(fs.readFileSync(`${process.argv[2]}/s2c.bin`)).map(unwrap)
const h = ms.find((m) => m.type === 'hti')
const sv = (v) => {
  const n = BigInt.asIntN(64, v)
  return Number(n)
}
const top = pb(h.body)
console.log('top fields', [...new Set(top.map((t) => t.f))])
for (const grp of top) {
  const items = pb(grp.v).filter((x) => x.f === 1)
  console.log(`\n== top.${grp.f}: ${items.length} entries`)
  for (const it of items) {
    const e = pb(it.v),
      id = e.find((x) => x.f === 1).v.toString(),
      d = pb(e.find((x) => x.f === 2).v)
    const g = (f) => d.filter((x) => x.f === f)
    const one = (f) => {
      const x = g(f)[0]
      return x ? (x.wt === 0 ? sv(x.v) : x.v.toString()) : 0
    }
    const gauges = g(8).map((x) => {
      const p = pb(x.v)
      return `${p.find((y) => y.f === 2) ? Number(p.find((y) => y.f === 2).v) : 0}:${p.find((y) => y.f === 3) ? Number(p.find((y) => y.f === 3).v) : 0}`
    })
    const eff = g(10).map((x) => {
      const p = pb(x.v)
      const k = p.find((y) => y.f === 8)
      const v = p.find((y) => y.f === 2)
      return `${k ? Number(k.v) : '?'}=${v ? sv(v.v) : p.find((y) => y.f === 11) ? 'obj' : 0}`
    })
    const t12 = g(12)[0]
      ? pb(g(12)[0].v)
          .map((x) => Number(x.v))
          .join('/')
      : ''
    const other = [...new Set(d.map((x) => x.f))].filter(
      (f) => ![1, 4, 5, 6, 7, 8, 10, 11, 12].includes(f)
    )
    console.log(
      [
        id.slice(0, 8),
        `f1=${one(1)}`,
        `f4=${one(4)}`,
        `f5=${one(5)}`,
        `name=${one(6)}`,
        `f7=${one(7)}`,
        `f11=${one(11)}`,
        `f12=${t12}`,
        `g=${gauges.join(',')}`,
        eff.filter((s) => !/^(2819|2821|3829|3830|3831|3833|3834|3835)=/.test(s)).join(' '),
        other.length ? `OTHER${other}` : ''
      ].join('  ')
    )
  }
}
