import 'dotenv/config' // load .env into process.env BEFORE any Config is read
import { createServer } from 'node:http'
import { HttpServer } from '@effect/platform'
// Import the specific submodules (not the @effect/platform-node barrel): the barrel re-exports
// NodeClusterHttp, which needs @effect/cluster — a package we don't use and don't install.
import * as NodeContext from '@effect/platform-node/NodeContext'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Effect, Layer, Schedule } from 'effect'
import { AlertsLive } from './Alerts.js'
import { BACKUP_EVERY_MS, backup, prepareDatabase } from './Backup.js'
import { SqlLive } from './Database.js'
import { Discord } from './Discord.js'
import { ForecastLive } from './Forecast.js'
import { authGate, DESKTOP, desktopCors, router } from './Http.js'
import { Repo } from './Repo.js'
import { TickerLive } from './Ticker.js'

const PORT = Number(process.env.PORT) || 3000
// This machine only, unless told otherwise (the Docker image sets HOST=0.0.0.0).
const HOST = process.env.HOST || '127.0.0.1'
const DATABASE_FILE = process.env.DATABASE_FILE || 'data.db'
const BACKUP_DIR = process.env.BACKUP_DIR

if (BACKUP_DIR) await prepareDatabase(DATABASE_FILE, BACKUP_DIR)

const BackupsLive = Layer.scopedDiscard(
  BACKUP_DIR
    ? Effect.tryPromise(() => backup(DATABASE_FILE, BACKUP_DIR)).pipe(
        Effect.flatMap((file) => Effect.logInfo(`database copied to ${file}`)),
        Effect.catchAllCause((cause) => Effect.logError('database copy failed', cause)),
        Effect.schedule(Schedule.spaced(BACKUP_EVERY_MS)),
        Effect.forkScoped
      )
    : Effect.void
)

/** The desktop app's key is the only way in, whatever tokens the database came with. */
const DesktopLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const token = process.env.DD_APP_TOKEN
    if (!DESKTOP) return
    if (!token || token.length < 32) return yield* Effect.dieMessage('DD_APP_TOKEN is required')
    yield* (yield* Repo).claimForDesktop(token)
  })
)

// The desktop app closes our stdin to ask for a clean stop (Windows has no SIGTERM to send).
if (process.env.DD_SUPERVISED) {
  process.stdin.resume()
  process.stdin.on('end', () => process.emit('SIGTERM'))
}

// One shared Repo (one DB connection) feeds both the HTTP routes and the ticker.
const RepoLive = Repo.Default.pipe(Layer.provideMerge(SqlLive))
const ServicesLive = Discord.Default.pipe(
  Layer.provideMerge(RepoLive),
  Layer.provide(NodeHttpClient.layer)
)

const ServerLive = NodeHttpServer.layer(() => createServer(), { port: PORT, host: HOST })

const HttpLive = HttpServer.serve(router, (app) =>
  DESKTOP ? desktopCors(authGate(app)) : authGate(app)
).pipe(HttpServer.withLogAddress, Layer.provide(ServerLive))

const MainLive = Layer.mergeAll(HttpLive, TickerLive, AlertsLive, BackupsLive, ForecastLive).pipe(
  Layer.provide(DesktopLive),
  Layer.provide(ServicesLive),
  Layer.provide(NodeContext.layer)
)

NodeRuntime.runMain(Layer.launch(MainLive))
