// What the desktop app ships besides its own executable: the web page, and in src-tauri/server the
// engine and the companion, each one file, with the Node that runs them and SQLite's native module.

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const server = join(root, 'packages/desktop/src-tauri/server')
const dll = join(root, 'packages/bridge/target/release/dofus_plugin.dll')
if (!existsSync(dll))
  throw new Error(`${dll} is missing: run "cargo build --release" in packages/bridge`)

const node = (script, args, cwd = root) =>
  execFileSync(process.execPath, [script, ...args], { cwd, stdio: 'inherit' })
const require = createRequire(join(root, 'package.json'))
const tsc = require.resolve('typescript/bin/tsc')

// The packages are used through their dist.
node(tsc, ['-b', 'packages/core', 'packages/protocol', 'packages/live'])
node(tsc, ['-b'], join(root, 'web'))
const vite = createRequire(join(root, 'web/package.json')).resolve('vite/package.json')
node(join(dirname(vite), 'bin/vite.js'), ['build'], join(root, 'web'))

rmSync(server, { recursive: true, force: true })
mkdirSync(server, { recursive: true })
await build({
  absWorkingDir: root,
  entryPoints: { engine: 'src/main.ts', companion: 'packages/live/src/cli.ts' },
  outdir: server,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // Better Auth is for the hosted version; the desktop app never loads it (src/Http.ts).
  external: ['better-sqlite3', './auth.js'],
  // CommonJS dependencies inside an ES module still ask for these.
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module'",
      "import { fileURLToPath as __fp } from 'node:url'",
      "import { dirname as __dn } from 'node:path'",
      'const require = __cr(import.meta.url)',
      'const __filename = __fp(import.meta.url)',
      'const __dirname = __dn(__filename)'
    ].join('\n')
  },
  logLevel: 'warning'
})

cpSync(process.execPath, join(server, 'node.exe'))
const sqlite = dirname(require.resolve('better-sqlite3/package.json'))
for (const part of ['package.json', 'lib', 'build/Release/better_sqlite3.node'])
  cpSync(join(sqlite, part), join(server, 'node_modules/better-sqlite3', part), { recursive: true })
const fromSqlite = createRequire(join(sqlite, 'package.json'))
const bindings = dirname(fromSqlite.resolve('bindings'))
cpSync(bindings, join(server, 'node_modules/bindings'), { recursive: true })
const uri = dirname(createRequire(join(bindings, 'package.json')).resolve('file-uri-to-path'))
cpSync(uri, join(server, 'node_modules/file-uri-to-path'), { recursive: true })

// They must at least load: SQLite's module fails here when it was built for another Node.
execFileSync(
  join(server, 'node.exe'),
  ['-e', "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"],
  { cwd: server, stdio: 'inherit' }
)
const mb = (f) => `${(statSync(join(server, f)).size / 1e6).toFixed(1)} MB`
console.log(
  `server: engine ${mb('engine.mjs')}, companion ${mb('companion.mjs')}, node ${mb('node.exe')}`
)
