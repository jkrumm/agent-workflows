import { tempDir as trackedDir } from '@agent-workflows/testing/tmp'
import type { ServerWebSocket } from 'bun'
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@opentelemetry/api'
import { Ledger, type PickRow, type RecordRow } from '../src/ledger.ts'
import { Outbox, pgUsageSink } from '../src/outbox.ts'
import type { Logger } from '../src/log.ts'
import { createPools, type Pools, type RegistryPool } from '../src/pools/index.ts'
import { createProxy, type GatewayProxy } from '../src/proxy.ts'
import { Reconciler } from '../src/reconcile.ts'
import { type GatewayServer, startGateway } from '../src/server.ts'
import { createTelemetry, type Telemetry } from '../src/telemetry.ts'

export const API_SECRET = 'a'.repeat(32)
export const DOOR_TOKEN = 'b'.repeat(32)
export const HERMES_TOKEN = 'c'.repeat(32)
export const OPENCODE_TOKEN = 'd'.repeat(32)
export const MODELPICK_TOKEN = 'e'.repeat(32)
export const IU_KEY = 'fake-iu-key'
export const POOL_KEY = 'fake-pool-key'

export const silentLogger = (): Logger & {
  lines: { level: string; message: string; fields?: unknown; context?: Context }[]
} => {
  const lines: { level: string; message: string; fields?: unknown; context?: Context }[] = []
  const at = (level: string) => (message: string, fields?: Record<string, unknown>, context?: Context) =>
    void lines.push({ level, message, fields, context })
  return { lines, info: at('info'), warn: at('warn'), error: at('error') }
}

export function tempDir(): { path: string; remove(): void } {
  const path = trackedDir('gateway-test-')
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) }
}

export interface Seen {
  method: string
  path: string
  headers: Headers
  body: Uint8Array
}

export type Reply = (seen: Seen) => Response | Promise<Response>

/** A fake upstream: records what arrives, answers with the current reply. */
export function fakeUpstream(initial: Reply = () => Response.json({ ok: true })) {
  const seen: Seen[] = []
  let reply = initial
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const one: Seen = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
        body: new Uint8Array(await request.arrayBuffer()),
      }
      seen.push(one)
      return reply(one)
    },
  })
  return {
    seen,
    url: `http://127.0.0.1:${server.port}`,
    reply(next: Reply) {
      reply = next
    },
    stop() {
      void server.stop(true)
    },
  }
}

export type Upstream = ReturnType<typeof fakeUpstream>

export interface FakeSocket {
  path: string
  headers: Headers
  socket: ServerWebSocket<number>
  received: (string | number[])[]
  closed: { code: number; reason: string } | null
}

/** A fake upstream of the live doors: records each handshake and frame; `refuse` answers a handshake with a status. */
export function fakeSocketUpstream() {
  const sockets: FakeSocket[] = []
  const handshakes: { path: string }[] = []
  const state: { refuse: number | null; onopen: (socket: ServerWebSocket<number>) => void } = {
    refuse: null,
    onopen: () => {},
  }
  const server = Bun.serve<number>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, bunServer) {
      const url = new URL(request.url)
      const path = `${url.pathname}${url.search}`
      handshakes.push({ path })
      if (state.refuse !== null) return new Response('refused', { status: state.refuse })
      const index = sockets.length
      sockets.push({ path, headers: request.headers, socket: undefined as never, received: [], closed: null })
      return bunServer.upgrade(request, { data: index }) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      open(socket) {
        sockets[socket.data]!.socket = socket
        state.onopen(socket)
      },
      message(socket, message) {
        sockets[socket.data]!.received.push(typeof message === 'string' ? message : [...message])
      },
      close(socket, code, reason) {
        sockets[socket.data]!.closed = { code, reason }
      },
    },
  })
  return {
    seen: [] as Seen[],
    url: `http://127.0.0.1:${server.port}`,
    sockets,
    handshakes,
    state,
    reply(_next: Reply) {},
    stop() {
      void server.stop(true)
    },
  }
}

export const pool = (id: string, over: Partial<RegistryPool> = {}): RegistryPool => ({
  id,
  creditUsd: 100,
  cycleDay: 15,
  headroomUsd: 1,
  enabled: true,
  apiKeyRef: `op://test/${id}`,
  ...over,
})

export interface Harness {
  url: string
  ledger: Ledger
  pools: Pools
  proxy: GatewayProxy
  server: GatewayServer
  logger: ReturnType<typeof silentLogger>
  call(path: string, init?: RequestInit & { token?: string }): Promise<Response>
  rows(): ReturnType<Ledger['pending']>
  close(): Promise<void>
}

/** A gateway on port 0 against fake upstreams and a temp ledger. */
export function harness(input: {
  anthropic: Upstream
  iu: Upstream
  registry?: RegistryPool[]
  /** The API key of a pool, one per organization; the same `POOL_KEY` for every pool when absent. */
  poolKey?: (id: string) => string
  telemetry?: Telemetry
  /** A real flush loop against this database. */
  usage?: { connectionString: string; debounceMs: number }
  hangGuardMs?: number
  ledgerPath?: string
  drainMs?: number
  /** The pools' and the model cache's clock: moves a refusal's mark or a cached list to its expiry. */
  now?: () => Date
}): Harness {
  const dir = tempDir()
  const logger = silentLogger()
  const ledger = new Ledger(input.ledgerPath ?? join(dir.path, 'ledger.sqlite'))
  const registry = input.registry ?? []
  const keys = new Map(registry.map((p) => [p.id, input.poolKey?.(p.id) ?? POOL_KEY]))
  const pools = createPools({ registry, keys, meter: ledger, proofs: ledger, ...(input.now ? { now: input.now } : {}) })
  const telemetry = input.telemetry ?? createTelemetry({ env: {}, logger })
  const outbox =
    input.usage === undefined
      ? null
      : new Outbox({
          ledger,
          sink: pgUsageSink({ connectionString: input.usage.connectionString, logger }),
          logger,
          debounceMs: input.usage.debounceMs,
        })
  outbox?.start()
  const proxy = createProxy({
    pools,
    poolKeys: keys,
    ledger,
    outbox,
    telemetry,
    logger,
    doorTokens: new Map([
      ['oc', DOOR_TOKEN],
      ['hermes', HERMES_TOKEN],
      ['agw-opencode', OPENCODE_TOKEN],
      ['modelpick', MODELPICK_TOKEN],
    ]),
    apiSecret: API_SECRET,
    iu: {
      apiKey: IU_KEY,
      anthropicBase: `${input.iu.url}/prefix/anthropic`,
      root: `${input.iu.url}/prefix`,
      origin: input.iu.url,
    },
    anthropicBase: input.anthropic.url,
    machine: 'test-machine',
    ...(input.hangGuardMs === undefined ? {} : { hangGuardMs: input.hangGuardMs }),
    ...(input.now ? { now: () => input.now!().getTime() } : {}),
  })
  const reconciler = new Reconciler({
    registry: [],
    adminKeys: new Map(),
    pools,
    ledger,
    logger,
    baseUrl: input.anthropic.url,
  })
  const server = startGateway({
    port: 0,
    proxy,
    pools,
    ledger,
    outbox,
    reconciler,
    telemetry,
    logger,
    version: 'test',
    build: 'test-build',
    ...(input.drainMs === undefined ? {} : { drainMs: input.drainMs }),
  })
  const url = `http://127.0.0.1:${server.port}`
  let closed = false
  return {
    url,
    ledger,
    pools,
    proxy,
    server,
    logger,
    call(path, init = {}) {
      const { token = DOOR_TOKEN, ...rest } = init
      const headers = new Headers(rest.headers)
      if (!headers.has('authorization') && !headers.has('x-api-key')) headers.set('x-api-key', token)
      return fetch(`${url}${path}`, { ...rest, headers })
    },
    rows: () => ledger.pending(1000),
    async close() {
      if (closed) return
      closed = true
      await server.shutdown()
      dir.remove()
    },
  }
}

export const jsonBody = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const sse = (events: unknown[]): string =>
  events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join('')

export const sseResponse = (text: string, headers: Record<string, string> = {}): Response =>
  new Response(text, { headers: { 'content-type': 'text/event-stream', ...headers } })

export const recordRow = (id: string, over: Partial<RecordRow> = {}): RecordRow => ({
  source: 'gateway',
  source_id: id,
  grain: 'message',
  ts: '2026-11-01T10:00:00.000Z',
  model_raw: 'priced-model',
  model: 'priced-model',
  repo: null,
  project_raw: null,
  workspace: null,
  billing: 'api_credit',
  account: 'iu',
  api_key: null,
  machine: 'test-machine',
  outcome: 'ok',
  lane: 'other',
  lane_detail: { caller: 'oc', pool: 'iu' },
  run_id: null,
  input_tokens: 10,
  output_tokens: 20,
  cache_read_tokens: 0,
  cache_write_5m_tokens: 0,
  cache_write_1h_tokens: 0,
  reasoning_tokens: 0,
  duration_ms: 5,
  cost_reported_usd: 1,
  raw: {},
  ...over,
})

export const pickRow = (id: string, picked = 'iu', over: Partial<PickRow> = {}): PickRow => ({
  ts: '2026-11-01T10:00:00.000Z',
  caller: 'oc',
  session: 's',
  picked,
  reason: 'soonest-expiry',
  machine: 'test-machine',
  request_id: id,
  ...over,
})

export const BALANCE_REFUSAL = {
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade.',
  },
}

export const refusalResponse = (): Response => Response.json(BALANCE_REFUSAL, { status: 400 })

/** The documented refusal of a spend limit the owner set (platform.claude.com/docs/en/api/rate-limits, §Spend limits). */
export const OWNER_LIMIT_REFUSAL = {
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.',
  },
}

/** The documented refusal of the tier's own monthly cap: a 429 told from a rate limit by `error_code`. */
export const TIER_CAP_REFUSAL = {
  type: 'error',
  error: {
    type: 'rate_limit_error',
    details: { error_code: 'enforced_spend_limit_reached' },
    message: 'You have reached your API usage limits: tier cap. You will regain access on 2026-12-01 at 00:00 UTC.',
  },
}

/** An ordinary rate limit: the same status as the tier cap, no `error_code`. */
export const RATE_LIMIT_REFUSAL = {
  type: 'error',
  error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit.' },
}

const MAIN = resolve(import.meta.dir, '..', 'src', 'main.ts')

/** The real entry as its own process. */
export function spawnGateway(env: Record<string, string>): Bun.Subprocess<'ignore', 'pipe', 'pipe'> {
  return Bun.spawn(['bun', MAIN], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/** Reads the process's log until it listens; its port. */
export async function listening(proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): Promise<number> {
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of proc.stderr) {
    text += decoder.decode(chunk)
    const match = /"message":"listening","port":(\d+)/.exec(text)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  throw new Error(`gateway did not start: ${text}`)
}

/** What a process start needs: a door file, an accounts file, the env naming them. */
export function processEnv(dir: string, iuBaseUrl: string): Record<string, string> {
  const door = join(dir, 'door-tokens')
  writeFileSync(door, `oc=${DOOR_TOKEN}\n`, { mode: 0o600 })
  const accounts = join(dir, 'accounts.json')
  writeJson(accounts, { accounts: { me: {} } })
  return {
    HOME: dir,
    AGW_GATEWAY_PORT: '0',
    AGW_GATEWAY_STATE_DIR: join(dir, 'state'),
    AGW_GATEWAY_ACCOUNTS_FILE: accounts,
    AGW_DOOR_CALLERS_FILE: door,
    AGW_API_SECRET: API_SECRET,
    IU_API_KEY: IU_KEY,
    IU_BASE_URL: iuBaseUrl,
  }
}

export const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value))
