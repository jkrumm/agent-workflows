import type { Ledger } from './ledger.ts'
import type { Relay } from './live.ts'
import type { Logger } from './log.ts'
import { errorMessage } from './log.ts'
import type { Outbox } from './outbox.ts'
import type { Pools } from './pools/index.ts'
import type { GatewayProxy } from './proxy.ts'
import type { Reconciler } from './reconcile.ts'
import type { Telemetry } from './telemetry.ts'

/** Bun's cap per idle connection; every proxied request turns it off for itself. */
const IDLE_TIMEOUT_S = 255
/** Above `sttMaxUploadBytes`: the transcription door's uploads pass through here too. */
const MAX_REQUEST_BODY_BYTES = 128 * 1024 * 1024

// launchd kills a user agent 60 s after SIGTERM, whatever the plist's ExitTimeOut says: drain, flush, spans and the
// backstop all stay under it. The listener closes at SIGTERM, streams in flight finish within the drain, the rest are cut.
export const DRAIN_MS = 45_000
export const FLUSH_MS = 5000
export const SPANS_MS = 2000
/** The backstop of a shutdown that hangs (main.ts): above the drain, flush and spans, under launchd's kill. */
export const HARD_EXIT_MS = DRAIN_MS + 12_000

export interface GatewayServerOptions {
  port: number
  proxy: GatewayProxy
  pools: Pools
  ledger: Ledger
  /** null: `USAGE_PG_URL` is unset. */
  outbox: Outbox | null
  reconciler: Reconciler
  telemetry: Telemetry
  logger: Logger
  version: string
  build: string
  /** Quarantined rows this process put back at start. */
  requeuedAtStart?: number
  drainMs?: number
}

export interface GatewayServer {
  port: number
  /** Stops accepting, lets streams finish, flushes, closes the ledger. Resolves within DRAIN_MS + FLUSH_MS + SPANS_MS. */
  shutdown(): Promise<void>
}

const within = async (ms: number, work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([work.then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function startGateway(options: GatewayServerOptions): GatewayServer {
  const { proxy, pools, ledger, outbox, reconciler, telemetry, logger } = options
  let closing = false

  const health = (): Response => {
    const writeError = ledger.degraded()
    let stats: ReturnType<Ledger['stats']> | { error: string }
    try {
      stats = ledger.stats()
    } catch (error) {
      stats = { error: errorMessage(error) }
    }
    const poolStatus = pools.status()
    const enabled = poolStatus.filter((pool) => pool.enabled)
    // No enabled pool known to serve a normal call: only IU is left. One pool at its margin while another is
    // eligible stays ok; a registry with no enabled pool never had credit to lose. A refused pool whose mark expired
    // is picked again but counts only once it has served: else `/health` recovers each hour and fails on the retry.
    const noEligiblePool = enabled.length > 0 && !enabled.some((pool) => pool.eligible && !pool.unproven)
    const reasons = [
      ...(writeError === null && !('error' in stats) ? [] : ['ledger']),
      ...(noEligiblePool ? ['no-eligible-pool'] : []),
    ]
    const healthy = reasons.length === 0
    // The HTTP status says whether the door serves, and the monitor pages on it. With no eligible pool every request is
    // still answered (IU, or the 402 its caller's fallback takes), so only a ledger that cannot be written is a 503.
    const serving = !reasons.includes('ledger')
    return Response.json(
      {
        status: healthy ? 'ok' : 'degraded',
        ...(healthy ? {} : { reasons }),
        version: options.version,
        build: options.build,
        pools: poolStatus.map((pool) => ({ ...pool, ...reconciler.status(pool.id) })),
        ledger: {
          ...stats,
          requeuedAtStart: options.requeuedAtStart ?? 0,
          flush: outbox === null ? 'off' : 'on',
          ...(outbox?.lastError() ? { flushError: outbox.lastError() } : {}),
          ...(writeError === null ? {} : { writeError }),
        },
      },
      { status: serving ? 200 : 503 },
    )
  }

  const server = Bun.serve<Relay>({
    hostname: '127.0.0.1',
    port: options.port,
    idleTimeout: IDLE_TIMEOUT_S,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    async fetch(request, bunServer) {
      const { pathname } = new URL(request.url)
      if (pathname === '/health') return health()
      if (closing) {
        return Response.json(
          { type: 'error', error: { type: 'api_error', message: 'gateway is shutting down' } },
          { status: 503, headers: { connection: 'close' } },
        )
      }
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') return proxy.upgrade(request, bunServer)
      const response = await proxy.handle(request, bunServer)
      return (
        response ??
        Response.json(
          { type: 'error', error: { type: 'not_found_error', message: 'not found' } },
          {
            status: 404,
          },
        )
      )
    },
    websocket: proxy.websocket,
    error(error) {
      logger.error('request failed', { error: error.message })
      return Response.json({ type: 'error', error: { type: 'api_error', message: 'gateway error' } }, { status: 500 })
    },
  })

  return {
    port: server.port as number,
    async shutdown() {
      closing = true
      void server.stop(false)
      reconciler.stop()
      if (!(await within(options.drainMs ?? DRAIN_MS, proxy.drained()))) {
        logger.warn('shutdown: cutting the streams still open')
        proxy.abortAll()
      }
      if (outbox !== null) {
        await within(FLUSH_MS, outbox.flush())
        void outbox.close().catch(() => {})
      }
      await within(SPANS_MS, telemetry.shutdown())
      void server.stop(true)
      ledger.close()
    },
  }
}
