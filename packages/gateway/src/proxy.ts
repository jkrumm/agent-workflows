import { createHash } from 'node:crypto'
import type { Attributes } from '@opentelemetry/api'
import { BEARER_CHALLENGE, CALLER_PATTERN } from '@agent-workflows/host/auth'
import { callerAuth, PLATFORM_CALLER } from '@agent-workflows/host/door-tokens'
import { BALANCE_MARKER, isBalanceFailure, resolveModelAlias } from '@agent-workflows/routes/pricing'
import { chargeOf, type RequestShape } from './charge.ts'
import type { IuUpstream } from './config.ts'
import { isRecord } from './json.ts'
import { createLiveRelay, type LiveHandlers, type LiveServer } from './live.ts'
import type { Attribution, Ledger, RecordRow } from './ledger.ts'
import { errorMessage, type Logger } from './log.ts'
import { createModelsCache } from './models-cache.ts'
import { isClaudeCodeShaped, type Pick, type Pools, sessionId } from './pools/index.ts'
import { isSpendLimitFailure } from './spend-limit.ts'
import { decodeBody, type TeeResult, UsageTee } from './tee.ts'
import type { RequestSpan, Telemetry } from './telemetry.ts'

/** The label of the IU passthrough everywhere: a credit pool is itself named `iu`. */
const IU_API = 'iu-api'
const REFUSED = 'refused'
type RefuseReason = Extract<Pick, { kind: 'refuse' }>['reason']
/** An `eval` request with no pool above its reserve; see `refusalFor`. */
const EVAL_REFUSAL_STATUS = 403
/** The reason on a path with no pick: IU is the only upstream. */
const PASSTHROUGH = 'passthrough'
/** nginx's status for a caller that left before the request was read; no upstream saw it. */
const CALLER_LEFT = 499
/** What a caller sends is unbounded: past this a session id is stored and bound by its hash, an attribution is dropped. */
const MAX_CALLER_VALUE_CHARS = 200
/** `repoOf` of packages/middleware/src/usage.ts; the bundle rule keeps middleware out of this process. */
const REPO_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The id `Bun.randomUUIDv7()` mints for `x-agw-request-id`: what `x-agw-route-fallback` may name. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** `x-agw-route-fallback` from a site that cannot see the refused response (OpenCode's error text). */
const FALLBACK_UNKNOWN = 'unknown'

/** rules/agent-limits: a hang guard of 30 minutes on silence from upstream, never a cap on a long stream. */
const HANG_GUARD_MS = 30 * 60 * 1000
const MESSAGES_PATH = '/anthropic/v1/messages'
const COUNT_TOKENS_PATH = '/anthropic/v1/messages/count_tokens'
const MODELS_PATH = '/anthropic/v1/models'
/** One path segment: the personal key must not carry an encoded slash to IU. */
const MODEL_ID = /^[A-Za-z0-9._:-]+$/
/** The same for the IU passthrough, whose paths have real slashes: an encoded slash or backslash has no route. */
const ENCODED_SEPARATOR = /%2f|%5c/i
/** An IU catalog read when it is a GET: a path ending in `/models` or `/models/<one segment>`. */
const IU_CATALOG = /\/models(?:\/[A-Za-z0-9._:-]+)?$/
/** The media agw prices itself, per minute, per character or per image. */
const CALLER_PRICED_PREFIXES = [
  '/openai/v1/images/',
  '/openai/v1/audio/',
  '/openai/v1/live/',
  '/gemini/v1beta/',
  '/gemini/ws/',
  '/replicate/v1/',
] as const
/** Statuses a credit org's balance or spend-limit refusal can carry; only these are read before they are answered. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 402, 429, 503])
const REFUSAL_LOG_CHARS = 300
/** Upstream statuses that say the caller's request was wrong: the relay worked, the span is no Error. */
const CALLER_FAULT_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 413, 415, 422])
/** Its calls are measurements: whatever status the upstream answers is the result (docs/gateway.md §Span status). */
const PROBE_CALLER = 'modelpick'
/** A hand-run probe of agw's says so in `x-agw-purpose`; no other caller's purpose is believed. */
const PROBE_PURPOSE = 'probe'
/**
 * IU's LiteLLM answers every Anthropic 4xx as `503 text/plain`: `[Anthropic API StatusCode: <Name>] <the error JSON>`.
 * Only the two a thread request can meet are unwrapped (`docs/gateway.md` §Message threads).
 */
const IU_WRAPPED_ERROR = /^\[Anthropic API StatusCode: (BadRequest|NotFound)\] (\{[\s\S]*\})\s*$/
const IU_WRAPPED_STATUS = { BadRequest: 400, NotFound: 404 } as const
/** A `Response` refuses a body on these. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304])
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
/** Header carriers of a door token beside `authorization`: the Anthropic, Gemini and Azure-style SDKs. */
const CREDENTIAL_HEADERS = ['x-api-key', 'x-goog-api-key', 'api-key'] as const
/** The query carrier (Gemini-style SDKs). */
const CREDENTIAL_PARAM = 'key'
/** Replaced (the caller's credentials) or recomputed by `fetch`. */
const NOT_FORWARDED: ReadonlySet<string> = new Set(['authorization', ...CREDENTIAL_HEADERS, 'host', 'content-length'])

export interface ProxyOptions {
  pools: Pools
  /** Resolved API keys of the credit pools. */
  poolKeys: ReadonlyMap<string, string | undefined>
  ledger: Ledger
  /** Told about each written row; null when the flush loop is off. */
  outbox: { poke(): void } | null
  telemetry: Telemetry
  logger: Logger
  doorTokens: ReadonlyMap<string, string>
  apiSecret: string
  iu: IuUpstream
  /** `https://api.anthropic.com`; a fake in tests. Not an env: spend must not be redirectable by configuration. */
  anthropicBase: string
  machine: string
  hangGuardMs?: number
  /** The model list cache's clock, in ms. */
  now?: () => number
}

export interface GatewayProxy {
  /** Answers a gateway path, undefined for any other. */
  handle(request: Request, server: { timeout(request: Request, seconds: number): void }): Promise<Response | undefined>
  /** Answers a WebSocket upgrade: undefined once the caller's socket is accepted, else the refusal. */
  upgrade(request: Request, server: LiveServer): Promise<Response | undefined>
  /** The relay of the accepted sockets, for `Bun.serve`. */
  websocket: LiveHandlers
  /** Requests in flight, an upload in progress included: resolves when the last one is settled. */
  drained(): Promise<void>
  /** Cuts every request in flight and finalizes it before returning: row, charge and span, with what it knows. */
  abortAll(): void
}

/** Where a path goes: a credit-eligible Anthropic call, IU's model catalog, or IU by path. */
type Route =
  | { kind: 'messages'; countTokens: boolean }
  | { kind: 'models'; url: string }
  | { kind: 'iu'; url: string; system: string; catalog: boolean }

/** Who answers one attempt. `label` is the pool id or `iu-api`. */
interface Target {
  label: string
  url: string
  credential: [header: string, value: string]
}

/** One request through the gateway. */
interface Exchange {
  requestId: string
  startedAtMs: number
  caller: string
  session: string | null
  method: string
  path: string
  /** The query string with its `?`; the SDK's beta calls send `?beta=true`. */
  search: string
  inbound: Headers
  /** The bytes that go upstream: the caller's, or the alias rewrite. */
  body: Bytes | undefined
  /** The model as the caller named it. */
  requestedModel: string | null
  /** After the alias. */
  model: string | null
  /** What an estimate needs of the request. */
  shape: RequestShape
  /** The effort the request body names; null when it names none. */
  bodyEffort: string | null
  /** `thread.type` of a message-threads request (`create` | `continue`), else null. */
  thread: string | null
  system: string
  span: RequestSpan
  abort: AbortController
  /** The gateway itself aborted (the hang guard, the drain): any other abort is the caller leaving. */
  cutByGateway: boolean
  guard: { arm(): void; disarm(): void }
  /** What an abort means now: the phase the exchange is in sets it. */
  onCut: () => void
  /** Row written, span ended; set once by `close`. */
  closed: boolean
  /** After a WebSocket upgrade the request's signal fires when the socket closes: its close handler reports that. */
  ignoreRequestSignal: () => void
  /** Drops the exchange from the in-flight set. */
  settled: () => void
}

type Bytes = Uint8Array<ArrayBuffer>

/** How a request ended. */
type Ended = 'complete' | 'aborted' | 'failed'

const errorResponse = (status: number, type: string, message: string, headers?: Record<string, string>): Response =>
  Response.json({ type: 'error', error: { type, message } }, { status, ...(headers ? { headers } : {}) })

/** What goes upstream: the end-to-end headers, the upstream's credential. `x-agw-*` is the gateway's own. */
function upstreamHeaders(inbound: Headers, credential: Target['credential']): Headers {
  const named = (inbound.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase())
  const headers = new Headers()
  for (const [name, value] of inbound) {
    if (NOT_FORWARDED.has(name) || HOP_BY_HOP.has(name) || named.includes(name) || name.startsWith('x-agw-')) continue
    headers.append(name, value)
  }
  headers.set(...credential)
  return headers
}

/** The query string without the credential parameter; every other pair keeps its bytes. */
function withoutCredential(search: string): string {
  const kept = search
    .slice(1)
    .split('&')
    .filter((pair) => pair !== '' && ![...new URLSearchParams(pair).keys()].includes(CREDENTIAL_PARAM))
  return kept.length === 0 ? '' : `?${kept.join('&')}`
}

function responseHeaders(upstream: Headers, x: { requestId: string }, pool: string): Headers {
  const headers = new Headers()
  for (const [name, value] of upstream) if (!HOP_BY_HOP.has(name)) headers.append(name, value)
  headers.set('x-agw-request-id', x.requestId)
  headers.set('x-agw-pool', pool)
  return headers
}

function parseBody(bytes: Uint8Array, contentType: string | null, always: boolean): Record<string, unknown> | null {
  if (!always && !(contentType ?? '').toLowerCase().includes('json')) return null
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** The doc's one body edit, on the Anthropic paths only: an exact alias becomes the concrete id. Else the bytes stay. */
function rewriteAlias(
  bytes: Bytes,
  parsed: Record<string, unknown> | null,
  anthropic: boolean,
): { body: Bytes; requested: string | null; model: string | null } {
  const requested = typeof parsed?.model === 'string' ? parsed.model : null
  if (requested === null) return { body: bytes, requested, model: null }
  if (!anthropic) return { body: bytes, requested, model: requested }
  const model = resolveModelAlias(requested)
  if (model === requested) return { body: bytes, requested, model }
  return { body: new TextEncoder().encode(JSON.stringify({ ...parsed, model })), requested, model }
}

/** The wires that name the model in the path, not the body. */
function modelFromPath(path: string): string | null {
  const gemini = /^\/gemini\/v1beta\/models\/([^/:]+)/.exec(path)
  if (gemini?.[1] !== undefined) return gemini[1]
  const replicate = /^\/replicate\/v1\/models\/(.+?)\/predictions/.exec(path)
  return replicate?.[1] ?? null
}

/** The prefixes whose `/models/<id>` is a catalog read: the four IU routes and the Anthropic one. */
const CATALOG_READ = /^(\/(?:openai\/v1|anthropic\/v1|gemini\/v1beta|replicate\/v1|decisions\/v1)\/models)\/[^/]+$/
const GEMINI_MODEL = /^(\/gemini\/v1beta\/models)\/[^/:]+(:[^/]*)?$/
const REPLICATE_MODEL = /^(\/replicate\/v1\/models)\/[^/]+\/[^/]+(?:\/(.+))?$/
const REPLICATE_PREDICTION = /^(\/replicate\/v1\/predictions)\/[^/]+(\/cancel)?$/

const LIVE_SESSIONS_PATH = '/openai/v1/live/sessions'
const LIVE_ATTACH = /^\/openai\/v1\/live\/sessions\/[^/]+\/attach$/
const GEMINI_LIVE_PATH = '/gemini/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

/** The WebSocket doors: these paths only, so the gateway stays a list of known ones. Returns the span's system. */
function liveSystem(pathname: string): string | null {
  if (pathname === GEMINI_LIVE_PATH) return 'gcp.gemini'
  if (pathname === LIVE_SESSIONS_PATH) return 'openai'
  return LIVE_ATTACH.test(pathname) && !ENCODED_SEPARATOR.test(pathname) ? 'openai' : null
}

/**
 * The bounded name of a path for the span (`http.route`): a model id or a Replicate owner and name is a placeholder,
 * every other path is its own template. The model stays in `gen_ai.request.model`.
 */
export function routeTemplate(pathname: string): string {
  if (LIVE_ATTACH.test(pathname)) return '/openai/v1/live/sessions/{id}/attach'
  const gemini = GEMINI_MODEL.exec(pathname)
  if (gemini !== null) return `${gemini[1]}/{model}${gemini[2] ?? ''}`
  const replicate = REPLICATE_MODEL.exec(pathname)
  if (replicate !== null)
    return `${replicate[1]}/{owner}/{name}${replicate[2] === undefined ? '' : `/${replicate[2].replace(/^versions\/[^/]+$/, 'versions/{id}')}`}`
  const prediction = REPLICATE_PREDICTION.exec(pathname)
  if (prediction !== null) return `${prediction[1]}/{id}${prediction[2] ?? ''}`
  const catalog = CATALOG_READ.exec(pathname)
  if (catalog !== null) return `${catalog[1]}/{model}`
  return pathname
}

/** The media type of a content-type header, for a failure no body code explains. */
const mediaType = (contentType: string | null | undefined): string =>
  contentType?.split(';')[0]?.trim().toLowerCase() || 'none'

/** A provider prefix IU puts before a model in its echo (`openai.`, `deepseek/`, `vertex_ai_eu/`): one segment. */
const PROVIDER_PREFIX = /^[A-Za-z0-9_-]+$/

/**
 * Bedrock's cross-region `global.`, with the vendor namespace it may carry (`global.openai.<model>`): the row and its
 * price name the model, as usage-tracker's normalizeModel reads it. Only behind `global.`, so a bare `openai.` echo
 * stays the model as IU gave it.
 */
const CROSS_REGION_PREFIX = /^global\.(?:(?:openai|anthropic)\.)?/

function bareModel(model: string | null): string | null {
  return model === null ? null : model.replace(CROSS_REGION_PREFIX, '')
}

/**
 * The row's `model` and `model_raw`. IU echoes some models behind a provider prefix (`openai.<model>`); when the
 * echo is the requested concrete model after `<prefix>/` or `<prefix>.`, the row names the requested id and `model_raw`
 * keeps the echo. Otherwise `model` is the echo, else the request, and `model_raw` the name the caller sent.
 */
function rowModel(
  echo: string | null,
  x: { requestedModel: string | null; model: string | null },
): { model: string | null; model_raw: string | null } {
  const requested = x.model
  if (echo !== null && requested !== null && echo.length > requested.length + 1 && echo.endsWith(requested)) {
    const prefix = echo.slice(0, echo.length - requested.length)
    const separator = prefix.at(-1)
    if ((separator === '/' || separator === '.') && PROVIDER_PREFIX.test(prefix.slice(0, -1))) {
      return { model: requested, model_raw: echo }
    }
  }
  const model = echo ?? requested
  return { model: echo === null ? model : bareModel(model), model_raw: x.requestedModel ?? model }
}

/** Every use of a session id (pick, binding, row, span) takes this form. */
function boundedSession(session: string | null): string | null {
  if (session === null || session.length <= MAX_CALLER_VALUE_CHARS) return session
  return `h:${createHash('sha256').update(session).digest('hex').slice(0, 32)}`
}

/** `agw-opencode` is the OpenCode server's token: agw's workflows, through OpenCode. */
const laneOf = (caller: string): RecordRow['lane'] =>
  caller === 'agw' || caller === 'agw-opencode' ? 'agw_workflow' : caller === 'hermes' ? 'hermes' : 'other'

/** The session id a factory lead on OpenCode sends through the `oc` door: `lead-<issue>-<attempt>`. */
const LEAD_SESSION = /^lead-(\d+)-\d+$/

/** The Issue an `oc` lead session works on, else null. No other caller's session names one. */
const leadIssueOf = (caller: string, session: string | null): string | null =>
  caller === 'oc' && session !== null ? (LEAD_SESSION.exec(session)?.[1] ?? null) : null

/** Who asked agw (`x-agw-origin`): a caller name, else no value. Attribution only; it never changes a pick. */
function originOf(inbound: Headers): string | null {
  const value = inbound.get('x-agw-origin')
  return value !== null && CALLER_PATTERN.test(value) ? value : null
}

/** The refused request this call replaces (`x-agw-route-fallback`): a request id as minted here, or `unknown`; else no value. */
function routeFallbackOf(inbound: Headers): string | null {
  const value = inbound.get('x-agw-route-fallback')
  return value !== null && (value === FALLBACK_UNKNOWN || REQUEST_ID.test(value)) ? value : null
}

/** A caller's header value, bounded: an empty or an overlong value is no value. */
const boundedHeader = (inbound: Headers, name: string): string | null => {
  const value = inbound.get(name)
  return value === null || value === '' || value.length > MAX_CALLER_VALUE_CHARS ? null : value
}

/** The paths a model answers in text, each with an effort control: a call there without one runs at the model's default. */
const EFFORT_PATHS: ReadonlySet<string> = new Set([
  MESSAGES_PATH,
  '/openai/v1/chat/completions',
  '/openai/v1/responses',
])
const EFFORT_VALUE = /^[a-z]{1,16}$/
/** The call named no effort: the model's own default ran. */
const DEFAULT_EFFORT = 'default'

/**
 * The effort in a request body, as each wire spells it: `output_config.effort` (Messages), `reasoning_effort` (chat
 * completions), `reasoning.effort` (Responses); thinking switched off is `none`. Null when the body names none.
 */
function bodyEffort(parsed: Record<string, unknown> | null): string | null {
  if (parsed === null) return null
  const nested = (key: string): unknown => (isRecord(parsed[key]) ? parsed[key].effort : undefined)
  for (const value of [nested('output_config'), parsed.reasoning_effort, nested('reasoning')]) {
    if (typeof value === 'string' && EFFORT_VALUE.test(value)) return value
  }
  return isRecord(parsed.thinking) && parsed.thinking.type === 'disabled' ? 'none' : null
}

/**
 * What the call is, beside who it is for: the route id (`x-agw-route`) and the effort it ran at. The body says what the
 * model was told, so it wins over the caller's `x-agw-effort`; no caller can leave the effort of a text call unknown.
 */
const callOf = (x: Exchange): { route: string | null; effort: string | null } => ({
  route: boundedHeader(x.inbound, 'x-agw-route'),
  effort:
    x.bodyEffort ?? boundedHeader(x.inbound, 'x-agw-effort') ?? (EFFORT_PATHS.has(x.path) ? DEFAULT_EFFORT : null),
})

const routeAttributes = (x: Exchange): Attributes => {
  const { route, effort } = callOf(x)
  return {
    ...(route === null ? {} : { 'agw.gateway.route': route }),
    ...(effort === null ? {} : { 'agw.gateway.effort': effort }),
  }
}

/** `x-agw-project` and `x-agw-workspace` as `usage.records` takes them; an empty or an overlong value is no value. */
function attributionOf(inbound: Headers): Attribution {
  const bounded = (name: string) => boundedHeader(inbound, name)
  const project = bounded('x-agw-project')
  const declared = bounded('x-agw-workspace')
  const workspace = declared === 'work' || declared === 'private' ? declared : null
  return {
    repo: project !== null && workspace !== 'work' && REPO_SLUG.test(project) ? project : null,
    project_raw: project,
    workspace,
  }
}

/** agw writes this request's row itself, because only it can price it. Any other caller or path keeps the gateway's row. */
const callerWritesUsage = (x: Exchange): boolean =>
  x.caller === PLATFORM_CALLER &&
  CALLER_PRICED_PREFIXES.some((prefix) => x.path.startsWith(prefix)) &&
  x.inbound.get('x-agw-usage')?.trim().toLowerCase() === 'caller'

/** The caller asked for IU itself; the credit pools are skipped as for a Claude-Code-shaped request. */
const callerForcesIu = (inbound: Headers): boolean => inbound.get('x-agw-upstream')?.trim().toLowerCase() === 'iu'

/** A measurement, not a use of the gateway: modelpick's every call, and agw's own that declare it. */
const isProbe = (x: Exchange): boolean =>
  x.caller === PROBE_CALLER ||
  (x.caller === PLATFORM_CALLER && x.inbound.get('x-agw-purpose')?.trim().toLowerCase() === PROBE_PURPOSE)

/**
 * The request path: door auth, the pick, the byte-exact forward, the usage tee, the ledger row, the span. A stream
 * goes through unbuffered and pull-driven, so a caller that hangs up cancels the upstream instead of paying for the rest.
 */
export function createProxy(options: ProxyOptions): GatewayProxy {
  const { pools, ledger, telemetry, logger, iu, machine } = options
  const hangGuardMs = options.hangGuardMs ?? HANG_GUARD_MS
  const auth = callerAuth({ tokens: options.doorTokens, secret: options.apiSecret })
  const inflight = new Map<Exchange, Promise<void>>()
  const models = createModelsCache(options.now ?? Date.now)
  const live = createLiveRelay()

  const callerOf = (headers: Headers, query: URLSearchParams): string | null => {
    const bearer = auth(headers.get('authorization'))
    if (bearer !== null) return bearer
    const carried = [...CREDENTIAL_HEADERS.map((name) => headers.get(name)), ...query.getAll(CREDENTIAL_PARAM)]
    for (const token of carried) {
      const caller = token ? auth(`Bearer ${token}`) : null
      if (caller !== null) return caller
    }
    return null
  }

  const routeOf = (pathname: string, search: string): Route | null => {
    if (pathname === MESSAGES_PATH) return { kind: 'messages', countTokens: false }
    if (pathname === COUNT_TOKENS_PATH) return { kind: 'messages', countTokens: true }
    const modelId = pathname.startsWith(`${MODELS_PATH}/`) ? pathname.slice(MODELS_PATH.length + 1) : null
    if (pathname === MODELS_PATH || (modelId !== null && MODEL_ID.test(modelId))) {
      return { kind: 'models', url: `${iu.anthropicBase}${pathname.slice('/anthropic'.length)}${search}` }
    }
    const iuRoutes: [prefix: string, base: string, system: string][] = [
      ['/openai/v1/', iu.root, 'openai'],
      ['/gemini/v1beta/', iu.root, 'gcp.gemini'],
      ['/replicate/v1/', iu.root, 'replicate'],
      ['/decisions/v1/', iu.origin, 'iu.decisions'],
    ]
    for (const [prefix, base, system] of iuRoutes) {
      if (pathname.startsWith(prefix) && !ENCODED_SEPARATOR.test(pathname)) {
        return { kind: 'iu', url: `${base}${pathname}${search}`, system, catalog: IU_CATALOG.test(pathname) }
      }
    }
    return null
  }

  const targetOf = (pick: Exclude<Pick, { kind: 'refuse' }>, x: Exchange): Target => {
    const upstreamPath = `${x.path.slice('/anthropic'.length)}${x.search}`
    if (pick.kind === 'iu') {
      return {
        label: IU_API,
        url: `${iu.anthropicBase}${upstreamPath}`,
        credential: ['authorization', `Bearer ${iu.apiKey}`],
      }
    }
    return {
      label: pick.pool,
      url: `${options.anthropicBase}${upstreamPath}`,
      credential: ['x-api-key', options.poolKeys.get(pick.pool) ?? ''],
    }
  }

  const send = (x: Exchange, target: Target): Promise<Response> => {
    x.guard.arm()
    const init = {
      method: x.method,
      headers: upstreamHeaders(x.inbound, target.credential),
      ...(x.body === undefined ? {} : { body: x.body }),
      redirect: 'manual',
      signal: x.abort.signal,
      // Bun's default decodes the body but keeps `content-encoding`; the caller must get the bytes as they came.
      decompress: false,
    } satisfies RequestInit & { decompress: boolean }
    return fetch(target.url, init).finally(() => x.guard.disarm())
  }

  /** What the response reported, with a row or without one. Cost stays with the row: it is what the meter counted. */
  const spanUsage = (x: Exchange, tee: TeeResult): void => {
    const tokens = tee.tokens
    const model = tee.model ?? x.model
    x.span.set({
      'gen_ai.usage.input_tokens': tokens?.input ?? 0,
      'gen_ai.usage.output_tokens': tokens?.output ?? 0,
      'agw.gateway.cache_read_tokens': tokens?.cacheRead ?? 0,
      'agw.gateway.cache_write_tokens': (tokens?.cacheWrite5m ?? 0) + (tokens?.cacheWrite1h ?? 0),
      ...(model === null ? {} : { 'gen_ai.response.model': model }),
    })
  }

  /** The row and the charge: row first, so the meter's `rowAt` is the row's instant. Never throws into a stream. */
  const writeRow = (
    x: Exchange,
    input: { status: number; answered: boolean; pick: PickLabel; tee: TeeResult; ended: Ended },
  ): void => {
    const { status, answered, pick, tee, ended } = input
    const creditPool = pick.pool !== IU_API
    const { model, model_raw } = rowModel(tee.model, x)
    const ok = (status >= 200 && status < 300) || status === 101
    const billable = ok || !answered
    const routedModel = x.path.startsWith('/anthropic/') ? null : x.model
    const cost = chargeOf({ tee, model, routedModel, creditPool, billable, request: x.shape })
    const chargeUsd = cost.reportedUsd ?? cost.estimateUsd
    const tokens = tee.tokens
    const durationMs = Date.now() - x.startedAtMs
    const leadIssue = leadIssueOf(x.caller, x.session)
    const lane = leadIssue === null ? laneOf(x.caller) : 'lead'
    const origin = originOf(x.inbound)
    const routeFallback = routeFallbackOf(x.inbound)
    const call = callOf(x)
    const row: RecordRow = {
      source: 'gateway',
      source_id: x.requestId,
      grain: 'message',
      ts: new Date(x.startedAtMs).toISOString(),
      model_raw,
      model,
      ...attributionOf(x.inbound),
      billing: creditPool ? 'api_credit' : 'api_key',
      account: creditPool ? pick.pool : null,
      api_key: creditPool ? null : 'personal',
      machine,
      effort: call.effort,
      outcome: ok && ended === 'complete' && !tee.streamError ? 'ok' : 'error',
      lane,
      issue_id: leadIssue,
      lane_detail: {
        caller: x.caller,
        // Argo labels an `other` row from this key.
        ...(lane === 'other' ? { raw: x.caller } : {}),
        ...(lane === 'lead' ? { role: 'lead' } : {}),
        session: x.session,
        run_id: x.inbound.get('x-agw-run-id'),
        workflow: x.inbound.get('x-agw-workflow'),
        step: x.inbound.get('x-agw-step'),
        purpose: x.inbound.get('x-agw-purpose'),
        ...(call.route === null ? {} : { route: call.route }),
        ...(origin === null ? {} : { origin }),
        ...(routeFallback === null ? {} : { routeFallback }),
        pool: pick.pool,
        // `forced` is the caller's choice, not a fallback; `gateway_picks` keeps the reason.
        fallback: creditPool || pick.reason === 'forced' ? null : pick.reason,
        ...(cost.estimateUsd === null ? {} : { costEstimated: true, costEstimatedUsd: cost.estimateUsd }),
      },
      run_id: x.inbound.get('x-agw-run-id'),
      input_tokens: tokens?.input ?? 0,
      output_tokens: tokens?.output ?? 0,
      cache_read_tokens: tokens?.cacheRead ?? 0,
      cache_write_5m_tokens: tokens?.cacheWrite5m ?? 0,
      cache_write_1h_tokens: tokens?.cacheWrite1h ?? 0,
      reasoning_tokens: tokens?.reasoning ?? 0,
      duration_ms: durationMs,
      cost_reported_usd: cost.reportedUsd,
      raw: {
        path: x.path,
        status,
        ended,
        usageReported: tokens !== null,
        usageComplete: tee.complete,
        // A live socket reports no usage: its length is what there is to count.
        ...(status === 101 ? { seconds: Math.round(durationMs / 1000) } : {}),
      },
    }
    x.span.set({
      ...(chargeUsd === null ? {} : { 'agw.cost.usd': chargeUsd }),
      ...(cost.estimateUsd === null ? {} : { 'agw.cost.estimated': true }),
    })
    let rowAt: Date
    try {
      rowAt = ledger.writeRecord(row, chargeUsd)
    } catch (error) {
      // /health degrades; the meter still counts it for this process's life.
      logger.error(
        'ledger write failed; the row is lost',
        { requestId: x.requestId, error: errorMessage(error), pool: pick.pool, usd: chargeUsd },
        x.span.context(),
      )
      rowAt = new Date()
    }
    if (creditPool && chargeUsd !== null) pools.charge(pick.pool, chargeUsd, rowAt)
    options.outbox?.poke()
  }

  /** The class of a failed exchange: its HTTP status, else whether the gateway cut the stream or the stream failed. */
  const errorType = (x: Exchange, status: number): string => {
    if (status >= 400) return String(status)
    return x.cutByGateway ? 'aborted' : 'stream_failed'
  }

  /** The end of an exchange, once, whichever of the stream, the abort listener or the error path gets here first. */
  const close = (x: Exchange, status: number, failed: boolean, write?: () => void, cause?: string): void => {
    if (x.closed) return
    x.closed = true
    try {
      write?.()
    } catch (error) {
      logger.error('row not recorded', { requestId: x.requestId, error: errorMessage(error) }, x.span.context())
    }
    x.span.set({ 'agw.gateway.status': status, 'http.response.status_code': status })
    if (failed) x.span.set({ 'error.type': errorType(x, status) })
    x.span.end(failed, cause)
    x.settled()
  }

  /** Closes the request with its row, unless it is a `count_tokens`. */
  const finisher = (
    x: Exchange,
    input: {
      status: number
      answered: boolean
      pick: PickLabel
      record: boolean
      /** The upstream's content-type, to name a 5xx whose body gives no code. */
      contentType?: string | null
      /** The failure is the request's own: no Error on the span. */
      excused?: boolean
    },
  ) => {
    return (tee: TeeResult, ended: Ended): void => {
      // The span is an Error when the gateway or its upstream failed. A caller that left is neither, and the row still
      // says `error`: `oc` cuts finished streams, `hermes` gives up on a slow model list after 10 s.
      const callerLeft = ended === 'aborted' && !x.cutByGateway
      const refused = input.answered && input.status >= 400 && !CALLER_FAULT_STATUSES.has(input.status) && !isProbe(x)
      // The tee flags a 4xx JSON error body too: only under a success status is it a failure the status does not say.
      const brokenAnswer = input.status < 400 && tee.streamError
      const failed = !input.excused && (refused || (ended !== 'complete' && !callerLeft) || brokenAnswer)
      if (ended !== 'complete') x.span.set({ 'agw.gateway.ended': ended })
      if (brokenAnswer && tee.streamErrorCode !== undefined) {
        x.span.set({ 'agw.gateway.stream_error': tee.streamErrorCode })
      }
      // A failed 5xx the upstream answered names its cause: its code or type, never its text (decision issue_6885).
      const cause =
        failed && input.answered && input.status >= 500
          ? (tee.streamErrorCode ?? tee.bodyErrorCode ?? `unclassified:${mediaType(input.contentType)}`)
          : undefined
      if (cause !== undefined) x.span.set({ 'agw.gateway.upstream_error': cause })
      close(
        x,
        input.status,
        failed,
        () => {
          spanUsage(x, tee)
          if (input.record) writeRow(x, { ...input, tee, ended })
        },
        cause,
      )
    }
  }

  /** The caller's stream: every upstream chunk goes on as it arrives, the tee reads a copy. */
  const streamed = (
    x: Exchange,
    body: ReadableStream<Uint8Array>,
    tee: UsageTee,
    finish: (tee: TeeResult, ended: Ended) => void,
  ): ReadableStream<Uint8Array> => {
    const reader = body.getReader()
    let first = true
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    // No pull need be pending (a stalled caller, a cut before the first one): the abort itself finishes the exchange.
    x.onCut = () => {
      finish(tee.finish(), 'aborted')
      void reader.cancel().catch(() => {})
      // No reason: Bun dumps one it is given to stderr, and the caller's connection is reset either way. The row and
      // the span already say the stream was cut.
      stream?.error()
    }
    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          stream = controller
        },
        async pull(controller) {
          x.guard.arm()
          try {
            const { done, value } = await reader.read()
            x.guard.disarm()
            if (done) {
              finish(tee.finish(), 'complete')
              controller.close()
              return
            }
            if (first) {
              first = false
              x.span.set({ 'agw.gateway.ttft_ms': Date.now() - x.startedAtMs })
            }
            tee.push(value)
            controller.enqueue(value)
          } catch (error) {
            x.guard.disarm()
            finish(tee.finish(), x.abort.signal.aborted ? 'aborted' : 'failed')
            controller.error(error)
          }
        },
        async cancel() {
          finish(tee.finish(), 'aborted')
          x.abort.abort()
          await reader.cancel().catch(() => {})
        },
      },
      { highWaterMark: 0 },
    )
  }

  /** Answers the caller from an upstream response, tee attached. */
  const answer = (
    x: Exchange,
    upstream: Response,
    body: ReadableStream<Uint8Array> | null,
    pick: PickLabel,
    record: boolean,
  ): Response => {
    const headers = responseHeaders(upstream.headers, x, pick.pool)
    const tee = new UsageTee({
      contentType: upstream.headers.get('content-type'),
      contentEncoding: upstream.headers.get('content-encoding'),
      wire: x.system === 'anthropic' || x.system === 'openai' ? x.system : null,
    })
    const finish = finisher(x, {
      status: upstream.status,
      answered: true,
      pick,
      record,
      contentType: upstream.headers.get('content-type'),
    })
    if (body === null || NULL_BODY_STATUSES.has(upstream.status)) {
      finish(tee.finish(), 'complete')
      return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers })
    }
    const stream = streamed(x, body, tee, finish)
    return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers })
  }

  const noUsage: TeeResult = {
    usage: null,
    tokens: null,
    model: null,
    streamError: false,
    complete: false,
    bytesReceived: 0,
  }
  const CUT_STATUS = 504

  /** Sent upstream, no response yet: an abort closes the exchange here. */
  const awaitingUpstream = (x: Exchange, pick: PickLabel, record: boolean): void => {
    x.onCut = () => finisher(x, { status: CUT_STATUS, answered: false, pick, record })(noUsage, 'aborted')
  }

  /** No response came: the caller left, the guard fired or the network failed. */
  const unreachable = (x: Exchange, pick: PickLabel, record: boolean, error: unknown): Response => {
    const aborted = x.abort.signal.aborted
    const status = aborted ? CUT_STATUS : 502
    if (!aborted)
      logger.warn(
        'upstream unreachable',
        { requestId: x.requestId, pool: pick.pool, error: errorMessage(error) },
        x.span.context(),
      )
    finisher(x, { status, answered: false, pick, record })(noUsage, aborted ? 'aborted' : 'failed')
    return errorResponse(status, 'api_error', aborted ? 'upstream cut' : 'upstream unreachable', {
      'x-agw-request-id': x.requestId,
      'x-agw-pool': pick.pool,
    })
  }

  /**
   * Every refusal the pick can end in. The 402 of `x-agw-fallback: none` hands the caller's own route fallback the
   * word. An `eval` request never reaches IU, so it is refused with a 403 `permission_error`: not a 402
   * (`isBalanceFailure`: the agw route would fall back onto GPT and spend IU, corrupting the arm), not 408/409/429/5xx
   * (the transports and the Anthropic, OpenAI and AI SDKs retry those): nothing classifies or retries a 403. The body is
   * fixed text: the refusal path reads no pool state, so it costs no ledger read.
   */
  const refusalFor = (
    reason: RefuseReason,
  ): { status: number; type: string; message: string; headers: Record<string, string> } => {
    const evalRefusal = (message: string) => ({
      status: EVAL_REFUSAL_STATUS,
      type: 'permission_error',
      message,
      headers: { 'x-agw-pick-reason': reason },
    })
    switch (reason) {
      case 'eval-reserve':
        return evalRefusal(
          'eval reserve: no credit pool has credit above its production reserve; see evalAvailableUsd of each pool on the gateway /health',
        )
      case 'eval-forced':
        return evalRefusal('eval refused: an eval request is never sent to IU, and x-agw-upstream: iu asks for IU')
      case 'eval-claude-code':
        return evalRefusal(
          'eval refused: a Claude-Code-shaped request cannot use a credit pool, and an eval request is never sent to IU',
        )
      case 'no-pool':
      case 'claude-code':
      case 'drained-retry':
        return {
          status: 402,
          type: 'balance_error',
          message: `${BALANCE_MARKER}: no credit pool eligible`,
          headers: {},
        }
      default:
        return reason satisfies never
    }
  }

  const refuse = (x: Exchange, reason: RefuseReason): Response => {
    const { status, type, message, headers } = refusalFor(reason)
    x.span.set({ 'agw.gateway.pool': REFUSED, 'agw.gateway.pick_reason': reason })
    // A refusal is the designed answer, not a gateway fault: its span is not an Error.
    close(x, status, false)
    return errorResponse(status, type, message, { ...headers, 'x-agw-request-id': x.requestId, 'x-agw-pool': REFUSED })
  }

  /**
   * Reads a possible refusal: the body is held so it can still be answered byte for byte. `said` is the start of a
   * refusal's body, for the log: it alone tells why a provider refused a pool the meter counts as funded.
   */
  const refusalOf = async (
    x: Exchange,
    upstream: Response,
  ): Promise<{ refusal: 'balance' | 'spend-limit' | null; bytes: Uint8Array | null; said?: string }> => {
    if (!REFUSAL_STATUSES.has(upstream.status) || upstream.body === null) return { refusal: null, bytes: null }
    x.guard.arm()
    const bytes = new Uint8Array(await upstream.arrayBuffer())
    x.guard.disarm()
    let text: string
    try {
      text = new TextDecoder().decode(decodeBody(bytes, upstream.headers.get('content-encoding')))
    } catch {
      return { refusal: null, bytes }
    }
    const failure = { status: upstream.status, text }
    const said = text.slice(0, REFUSAL_LOG_CHARS)
    if (isBalanceFailure(failure)) return { refusal: 'balance', bytes, said }
    return { refusal: isSpendLimitFailure(failure) ? 'spend-limit' : null, bytes, said }
  }

  /**
   * A thread request that IU answered with its wrapper: the error as Anthropic sent it, so the SDK's replay on
   * `thread_not_found` fires (a 503 is retried and never replayed). Any other IU answer, and any request without a
   * `thread`, is left alone: the wrapper is IU's behaviour for every caller, and callers classify it as it is.
   */
  const unwrapIuError = async (
    x: Exchange,
    upstream: Response,
  ): Promise<{ upstream: Response; bytes: Uint8Array | null }> => {
    const wrapped =
      x.thread !== null &&
      upstream.status === 503 &&
      upstream.body !== null &&
      (upstream.headers.get('content-type') ?? '').toLowerCase().startsWith('text/plain')
    if (!wrapped) return { upstream, bytes: null }
    x.guard.arm()
    const bytes = new Uint8Array(await upstream.arrayBuffer())
    x.guard.disarm()
    let match: RegExpExecArray | null
    try {
      match = IU_WRAPPED_ERROR.exec(
        new TextDecoder().decode(decodeBody(bytes, upstream.headers.get('content-encoding'))),
      )
    } catch {
      return { upstream, bytes }
    }
    const status = match?.[1] === undefined ? undefined : IU_WRAPPED_STATUS[match[1] as keyof typeof IU_WRAPPED_STATUS]
    const json = match?.[2]
    if (status === undefined || json === undefined) return { upstream, bytes }
    const headers = new Headers({ 'content-type': 'application/json' })
    return { upstream: new Response(json, { status, headers }), bytes: null }
  }

  const heldBody = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })

  const servesPick = (x: Exchange, pick: Pick): void => {
    if (pick.kind === 'iu' || pick.kind === 'pool') {
      x.span.set({
        'agw.gateway.pool': pick.kind === 'pool' ? pick.pool : IU_API,
        'agw.gateway.pick_reason': pick.reason,
      })
    }
  }

  const recordPick = (x: Exchange, pick: Pick, record: boolean): void => {
    if (!record) return
    const picked = pick.kind === 'pool' ? pick.pool : pick.kind === 'iu' ? IU_API : REFUSED
    try {
      ledger.writePick({
        ts: new Date().toISOString(),
        caller: x.caller,
        session: x.session,
        picked,
        reason: pick.reason,
        machine,
        request_id: x.requestId,
      })
    } catch (error) {
      logger.error(
        'ledger write failed; the pick is lost',
        { requestId: x.requestId, error: errorMessage(error) },
        x.span.context(),
      )
    }
    options.outbox?.poke()
  }

  /**
   * §Picking a pool: the pick and the forward. A balance or spend-limit refusal marks that pool out and picks again
   * without it, until the pick is no pool: the loop ends after at most one attempt per pool, on IU or on the 402.
   */
  const serveMessages = async (
    x: Exchange,
    picking: { forceIu: boolean; claudeCodeShaped: boolean; fallbackNone: boolean; evalOnly: boolean },
    countTokens: boolean,
  ): Promise<Response> => {
    const record = !countTokens
    const input = { caller: x.caller, session: x.session, ...picking }
    const exclude: string[] = []
    for (;;) {
      const pick = pools.pick({ ...input, exclude })
      recordPick(x, pick, record)
      if (pick.kind === 'refuse') return refuse(x, pick.reason)
      servesPick(x, pick)
      const target = targetOf(pick, x)
      const label: PickLabel = { pool: target.label, reason: pick.reason }
      let upstream: Response
      let held: Uint8Array | null = null
      awaitingUpstream(x, label, record)
      try {
        upstream = await send(x, target)
        if (pick.kind === 'iu') {
          const unwrapped = await unwrapIuError(x, upstream)
          upstream = unwrapped.upstream
          held = unwrapped.bytes
        }
        if (pick.kind === 'pool') {
          const refusal = await refusalOf(x, upstream)
          held = refusal.bytes
          if (refusal.refusal !== null) {
            logger.warn(
              'pool refused',
              {
                requestId: x.requestId,
                pool: pick.pool,
                refusal: refusal.refusal,
                status: upstream.status,
                said: refusal.said,
              },
              x.span.context(),
            )
            if (refusal.refusal === 'balance') pools.drained(pick.pool, pick.cycleStart)
            else pools.spendLimited(pick.pool)
            exclude.push(pick.pool)
            continue
          }
        }
      } catch (error) {
        return unreachable(x, label, record, error)
      }
      // `served` with no pool clears the binding, and a forced request must leave the session's pool as it found it.
      if (upstream.ok && record && !picking.forceIu) {
        pools.served(x.caller, x.session, pick.kind === 'pool' ? pick.pool : null)
      }
      return answer(x, upstream, held === null ? upstream.body : heldBody(held), label, record)
    }
  }

  const servePassthrough = async (
    x: Exchange,
    url: string,
    record: boolean,
    bodyOf: (upstream: Response) => ReadableStream<Uint8Array> | null = (upstream) => upstream.body,
  ): Promise<Response> => {
    const label: PickLabel = { pool: IU_API, reason: PASSTHROUGH }
    x.span.set({ 'agw.gateway.pool': IU_API, 'agw.gateway.pick_reason': PASSTHROUGH })
    const target: Target = { label: IU_API, url, credential: ['authorization', `Bearer ${iu.apiKey}`] }
    awaitingUpstream(x, label, record)
    try {
      const upstream = await send(x, target)
      return answer(x, upstream, bodyOf(upstream), label, record)
    } catch (error) {
      return unreachable(x, label, record, error)
    }
  }

  /** The model list is the same for every caller: a 200 answer of IU is served again from the cache. No row, no pick. */
  const serveModels = (x: Exchange, url: string): Response | Promise<Response> => {
    const key = models.keyOf(url, x.inbound)
    if (key === null) return servePassthrough(x, url, false)
    const hit = models.get(key)
    if (hit === null) {
      return servePassthrough(x, url, false, ({ status, headers, body }) =>
        status === 200 && body !== null ? models.keep(key, headers, body) : body,
      )
    }
    x.span.set({ 'agw.gateway.pool': IU_API, 'agw.gateway.pick_reason': PASSTHROUGH, 'agw.gateway.cache': 'hit' })
    close(x, 200, false)
    return new Response(hit.body, { headers: responseHeaders(hit.headers, x, IU_API) })
  }

  /** The caller left before its request was read: nothing went upstream, so no row and (unless cut here) no Error. */
  const closeUnread = (x: Exchange): void => {
    x.span.set({ 'agw.gateway.ended': 'aborted' })
    close(x, CALLER_LEFT, x.cutByGateway)
  }

  const open = (request: Request, url: URL, search: string, caller: string, system: string): Exchange => {
    const route = routeTemplate(url.pathname)
    const span = telemetry.span(`gateway ${request.method} ${route}`, request.headers)
    span.set({ 'http.request.method': request.method, 'http.route': route })
    const abort = new AbortController()
    const callerGone = () => abort.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    let settle = () => {}
    const settledPromise = new Promise<void>((resolve) => {
      settle = resolve
    })
    const x: Exchange = {
      requestId: Bun.randomUUIDv7(),
      startedAtMs: Date.now(),
      caller,
      session: null,
      method: request.method,
      path: url.pathname,
      search,
      inbound: request.headers,
      body: undefined,
      requestedModel: null,
      model: null,
      shape: { bytes: 0, maxTokens: null, streamed: false },
      bodyEffort: null,
      thread: null,
      system,
      span,
      abort,
      cutByGateway: false,
      onCut: () => {},
      closed: false,
      guard: {
        arm() {
          clearTimeout(timer)
          timer = setTimeout(() => {
            x.cutByGateway = true
            abort.abort()
          }, hangGuardMs)
        },
        disarm: () => clearTimeout(timer),
      },
      ignoreRequestSignal: () => request.signal.removeEventListener('abort', callerGone),
      settled() {
        clearTimeout(timer)
        inflight.delete(x)
        settle()
      },
    }
    inflight.set(x, settledPromise)
    // Reading the request: nothing went upstream, so an abort closes it without a row.
    x.onCut = () => closeUnread(x)
    abort.signal.addEventListener(
      'abort',
      () => {
        if (!x.closed) x.onCut()
      },
      { once: true },
    )
    request.signal.addEventListener('abort', callerGone, { once: true })
    return x
  }

  const prepare = (
    x: Exchange,
    bytes: Bytes | undefined,
    parsed: Record<string, unknown> | null,
    anthropic: boolean,
  ): void => {
    if (bytes !== undefined) {
      const { body, requested, model } = rewriteAlias(bytes, parsed, anthropic)
      x.body = body
      x.requestedModel = requested
      x.model = model
    }
    x.requestedModel ??= modelFromPath(x.path)
    x.model ??= x.requestedModel
    x.session = boundedSession(sessionId(x.inbound, parsed))
    x.bodyEffort = bodyEffort(parsed)
    x.shape = {
      bytes: bytes?.byteLength ?? 0,
      maxTokens: typeof parsed?.max_tokens === 'number' ? parsed.max_tokens : null,
      streamed: parsed?.stream === true,
    }
    x.thread =
      anthropic && isRecord(parsed?.thread) && typeof parsed.thread.type === 'string' ? parsed.thread.type : null
    x.span.set({
      'gen_ai.system': x.system,
      'agw.gateway.caller': x.caller,
      'agw.gateway.request_id': x.requestId,
      ...(isProbe(x) ? { 'agw.gateway.probe': true } : {}),
      ...routeAttributes(x),
      ...(x.thread === null ? {} : { 'agw.gateway.thread': x.thread }),
      ...(x.session === null ? {} : { 'agw.gateway.session': x.session }),
      ...(x.model === null ? {} : { 'gen_ai.request.model': x.model }),
    })
  }

  /**
   * A WebSocket door (`live.ts` relays the frames): the same door auth, IU's socket first, then the caller's. One row
   * per socket, with its seconds and no cost, unless agw writes its own.
   */
  const upgrade = async (request: Request, server: LiveServer): Promise<Response | undefined> => {
    const url = new URL(request.url)
    const system = liveSystem(url.pathname)
    if (system === null) return errorResponse(404, 'not_found_error', 'not found')
    const caller = callerOf(request.headers, url.searchParams)
    if (caller === null) return errorResponse(401, 'authentication_error', 'unauthorized', { ...BEARER_CHALLENGE })
    server.timeout(request, 0)
    // The caller's query string is not passed on: it can carry a credential, and no door needs one.
    const x = open(request, url, '', caller, system)
    prepare(x, undefined, null, false)
    x.span.set({ 'agw.gateway.pool': IU_API, 'agw.gateway.pick_reason': PASSTHROUGH })
    const pick: PickLabel = { pool: IU_API, reason: PASSTHROUGH }
    const record = !callerWritesUsage(x)
    const answered = { 'x-agw-request-id': x.requestId, 'x-agw-pool': IU_API }
    awaitingUpstream(x, pick, record)
    const headers = upstreamHeaders(x.inbound, ['authorization', `Bearer ${iu.apiKey}`])
    const dialed = await live.dial(`${iu.root.replace(/^http/, 'ws')}${url.pathname}`, headers, x.abort.signal)
    if (!dialed.open) {
      if (x.closed) return errorResponse(CALLER_LEFT, 'api_error', 'upstream cut', answered)
      logger.warn(
        'upstream refused the socket',
        { requestId: x.requestId, status: dialed.status, error: dialed.error },
        x.span.context(),
      )
      // As over HTTP, a refusal that is the caller's fault or a probe's result is no failure of the gateway.
      const excused = dialed.status !== null && (CALLER_FAULT_STATUSES.has(dialed.status) || isProbe(x))
      finisher(x, { status: 502, answered: false, pick, record, excused })(noUsage, 'failed')
      const said = dialed.status === null ? 'did not open' : `answered ${dialed.status}`
      return errorResponse(502, 'api_error', `upstream socket ${said}`, answered)
    }
    const finish = finisher(x, { status: 101, answered: true, pick, record })
    const relay = live.relay(dialed.socket, {
      guard: x.guard,
      end: (ended) => finish(noUsage, ended),
    })
    x.onCut = () => relay.cut()
    x.ignoreRequestSignal()
    if (x.abort.signal.aborted || !server.upgrade(request, { data: relay, headers: answered })) {
      relay.cut()
      return errorResponse(400, 'invalid_request_error', 'upgrade failed', answered)
    }
    return undefined
  }

  return {
    upgrade,
    websocket: live.handlers,

    async handle(request, server) {
      const url = new URL(request.url)
      const search = withoutCredential(url.search)
      const route = routeOf(url.pathname, search)
      const caller = callerOf(request.headers, url.searchParams)
      if (caller === null) {
        return route === null
          ? undefined
          : errorResponse(401, 'authentication_error', 'unauthorized', { ...BEARER_CHALLENGE })
      }
      if (route === null) return undefined
      if (route.kind === 'messages' && request.method !== 'POST') {
        return errorResponse(405, 'invalid_request_error', 'POST only')
      }
      if (route.kind === 'models' && request.method !== 'GET') {
        return errorResponse(405, 'invalid_request_error', 'GET only')
      }
      // A non-streamed call is silent for as long as the model works, so no proxied request gets an idle cut.
      server.timeout(request, 0)
      const anthropic = route.kind === 'messages'
      const x = open(request, url, search, caller, route.kind === 'iu' ? route.system : 'anthropic')
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
      let bytes: Bytes | undefined
      try {
        bytes = hasBody ? new Uint8Array(await request.arrayBuffer()) : undefined
      } catch {
        closeUnread(x)
      }
      if (x.closed) return errorResponse(CALLER_LEFT, 'invalid_request_error', 'request not read')
      const parsed = bytes === undefined ? null : parseBody(bytes, request.headers.get('content-type'), anthropic)
      prepare(x, bytes, parsed, anthropic)
      if (route.kind === 'models') return serveModels(x, route.url)
      // A catalog read is a GET like `/anthropic/v1/models`: no row. A POST to `models/<id>:generateContent` is a call.
      const catalogRead = route.kind === 'iu' && route.catalog && request.method === 'GET'
      if (route.kind === 'iu') return servePassthrough(x, route.url, !catalogRead && !callerWritesUsage(x))
      const picking = {
        forceIu: callerForcesIu(request.headers),
        claudeCodeShaped: isClaudeCodeShaped(request.headers, parsed),
        fallbackNone: request.headers.get('x-agw-fallback')?.trim().toLowerCase() === 'none',
        evalOnly: request.headers.get('x-agw-purpose')?.trim().toLowerCase() === 'eval',
      }
      return serveMessages(x, picking, route.countTokens)
    },

    async drained() {
      await Promise.all(inflight.values())
    },

    abortAll() {
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the abort listeners mutate the collection while it is walked
      for (const x of [...inflight.keys()]) {
        x.cutByGateway = true
        x.abort.abort()
      }
    },
  }
}

type PickLabel = { pool: string; reason: string }
