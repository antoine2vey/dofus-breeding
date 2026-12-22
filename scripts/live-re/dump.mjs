import fs from 'node:fs'
import { frames, show, unwrap } from './frames.mjs'

const dir = process.argv[2],
  types = process.argv.slice(3)
const ms = ['s2c', 'c2s'].flatMap((d) =>
  frames(fs.readFileSync(`${dir}/${d}.bin`)).map((m) => ({ d, ...unwrap(m) }))
)
for (const ty of types)
  for (const m of ms.filter((m) => m.type === ty))
    console.log(`## ${m.d} ${ty} (${m.body.length}B)`, JSON.stringify(show(m.body)))
