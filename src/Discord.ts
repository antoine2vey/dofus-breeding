import { HttpClient, type HttpClientError, HttpClientRequest } from '@effect/platform'
import { Config, Effect } from 'effect'
import { Repo } from './Repo.js'

export interface DiscordEmbed {
  readonly title?: string
  readonly description?: string
  readonly color?: number
}

export interface SendResult {
  readonly ok: boolean
  readonly reason?: string
  /** Not ok, but it may have arrived all the same: sending it again could show it twice. */
  readonly unsure?: true
}

/** Longer than Windows takes to give up on a connection (21 s): that one certainly sent nothing. */
const SEND_MS = 30_000

/** The name was not found or no connection was made: nothing left this PC. */
const neverConnected = (cause: unknown): boolean => {
  if (cause instanceof AggregateError) return cause.errors.every(neverConnected)
  const at = (cause as NodeJS.ErrnoException | undefined)?.syscall
  return at === 'connect' || at === 'getaddrinfo'
}
const mayHaveArrived = (err: { readonly _tag: string }): boolean => {
  if (err._tag === 'HttpBodyError') return false
  if (err._tag !== 'RequestError') return true
  const { reason, cause } = err as HttpClientError.RequestError
  return reason === 'Transport' && !neverConnected(cause)
}

export class Discord extends Effect.Service<Discord>()('app/Discord', {
  effect: Effect.gen(function* () {
    const repo = yield* Repo
    const client = yield* HttpClient.HttpClient
    const envUrl = yield* Config.string('DISCORD_WEBHOOK_URL').pipe(Config.withDefault(''))

    const resolveUrl = Effect.gen(function* () {
      const fromDb = yield* repo.getWebhook
      return fromDb || envUrl
    })

    const isConfigured = resolveUrl.pipe(Effect.map((u) => u.length > 0))

    /** POST a message to an explicit webhook URL ('' → skip). */
    const post = (
      url: string,
      content: string,
      embeds?: ReadonlyArray<DiscordEmbed>
    ): Effect.Effect<SendResult> =>
      Effect.gen(function* () {
        if (!url) {
          yield* Effect.logWarning('No Discord webhook configured — skipping notification.')
          return { ok: false, reason: 'no-webhook' } satisfies SendResult
        }
        if (!/^https?:/.test(url)) return { ok: false, reason: 'invalid-url' } satisfies SendResult
        const req = yield* HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyJson({ content, embeds })
        )
        const res = yield* client.execute(req).pipe(Effect.timeout(SEND_MS))
        if (res.status >= 200 && res.status < 300) return { ok: true } satisfies SendResult
        return { ok: false, reason: `http-${res.status}` } satisfies SendResult
      }).pipe(
        Effect.catchAll((err) =>
          // The address is a secret, and the page shows the log.
          Effect.as(Effect.logError(`Discord webhook failed: ${String(err).replace(url, '…')}`), {
            ok: false,
            reason: 'request-failed',
            ...(mayHaveArrived(err) ? { unsure: true } : {})
          } satisfies SendResult)
        )
      )

    /** Send to the current user's webhook (or env fallback) — used by /api/test-notify. */
    const send = (
      content: string,
      embeds?: ReadonlyArray<DiscordEmbed>
    ): Effect.Effect<SendResult> =>
      resolveUrl.pipe(
        Effect.flatMap((url) => post(url, content, embeds)),
        Effect.catchAll(() =>
          Effect.succeed({ ok: false, reason: 'no-webhook' } satisfies SendResult)
        )
      )

    return { send, post, isConfigured } as const
  })
}) {}
