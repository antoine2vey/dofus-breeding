import { Config, Duration, Effect, Layer, Schedule } from 'effect'
import { Repo } from './Repo.js'

/** Every 30 s, advance and persist the enclos that have ticked since last time. State is computed
 *  elapsed-time on read as well, so this only keeps the stored gauges up to date between reads. */
export const TickerLive = Layer.scopedDiscard(
  Effect.gen(function* () {
    const repo = yield* Repo
    const sweepMs = yield* Config.integer('SWEEP_MS').pipe(Config.withDefault(30000))

    const runSweep = repo
      .sweep()
      .pipe(Effect.catchAllCause((cause) => Effect.logError('sweep failed', cause)))

    yield* Effect.logInfo(`Gauge sweep started (every ${sweepMs}ms)`)
    yield* Effect.forkScoped(Effect.repeat(runSweep, Schedule.spaced(Duration.millis(sweepMs))))
  })
)
