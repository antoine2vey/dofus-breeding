import fs from 'node:fs'

const b = fs.readFileSync(process.argv[2])
const u = (i) => b.readUInt32LE(i)
const tri = []
for (let i = 8; i < 8 + 12 * 12; i += 12) tri.push([u(i), u(i + 4), u(i + 8)])
console.log(tri)
const [sl, sd, st] = tri
// v39: stringLiteral = array of u32 data offsets (count+1 sentinel-ish); length = next - cur
const offs = []
for (let i = 0; i < sl[1]; i += 4) offs.push(u(sl[0] + i))
const lits = []
for (let i = 0; i < offs.length - 1; i++)
  lits.push(b.toString('utf8', sd[0] + offs[i], sd[0] + offs[i + 1]))
fs.writeFileSync(process.argv[3], JSON.stringify(lits))
fs.writeFileSync(
  process.argv[4],
  b
    .toString('utf8', st[0], st[0] + st[1])
    .split('\0')
    .join('\n')
)
console.log('literals', lits.length, 'sample', lits.slice(100, 105))
