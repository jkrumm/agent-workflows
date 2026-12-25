import {
  type Capability,
  errorResponse,
  notFoundResponse,
  operationIdOf,
  type RequestContext,
  type RouterNode,
} from '@agent-workflows/capabilities'
import type { Telemetry } from '@agent-workflows/middleware'
import type { FrictionStatus } from './friction/settings.ts'
import type { Logger, Runtime } from '@agent-workflows/runtime'
import { OpenAPIGenerator } from '@orpc/openapi'
import { OpenAPIHandler } from '@orpc/openapi/fetch'
import { onError } from '@orpc/server'
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4'
import { assertSecret, bearerMatches, resolveWho, stampWho, WhoHeaderError } from './auth.ts'
import { CONTRACT_FIELD, contractSha } from './canonical.ts'
import { type CapabilityWorkflows, capabilityRuns } from './capability-runs.ts'
import { routeMatcher } from './route-template.ts'
import {
  type Annotate,
  assertNoReservedFlags,
  type HostContext,
  type HostOperation,
  type HostWorkflow,
  routesOperation,
  runOperations,
  workflowOperation,
} from './operations.ts'
import { type RunStore, runtimeRunStore } from './store.ts'

/** What the host reads of a capability registry; any `createRegistry(...)` fits. */
interface RegistryLike {
  readonly served: readonly Capability[]
  readonly router: RouterNode
  readonly requestContext: RequestContext
}

export interface HostOptions {
  runtime: Runtime
  registry: RegistryLike
  workflows: HostWorkflow[]
  /** The `cap.<id>` workflows direct capability calls run as; the runtime must have been given the same map. */
  capabilityWorkflows: CapabilityWorkflows
  /** Read operations that start no run (`agw agents`, `quota`): served and listed in the contract beside the run operations. */
  reads?: Record<string, HostOperation>
  /** Run state bodies and the `/health` probe. Default: the runtime's own read API. */
  store?: RunStore
  /** `AGW_API_SECRET`: at least 32 characters, else creation throws. */
  secret: string
  version: string
  /** False while the runtime is not open (before `open()`, after `close()`): `/health` is degraded and every other route is a 503. */
  isOpen?: () => boolean
  /** Door requests in flight: `/health` names them (`inFlight`) while there are any, and the deploy waits for them. */
  doorsInFlight?: () => number
  /**
   * The friction job's state, reported by `/health` (informational: it never makes the probe degraded). `/health` is
   * unauthenticated, so this is a state and never a reason.
   */
  friction?: FrictionStatus
  /**
   * Serves `agw routes`, the plain route table. Set by the process that serves capabilities only: the CLI refuses a
   * command two processes declare, so the audio process leaves it out.
   */
  serveRoutes?: boolean
  /** Upper bound of the Postgres probe behind `/health`. Default 2 s. */
  healthTimeoutMs?: number
  /** Opens the server span of one request (`Telemetry.serverSpan`); absent, no request is traced. */
  serverSpan?: Telemetry['serverSpan']
  logger: Logger
}

export interface Host {
  fetch: (request: Request) => Promise<Response>
  /** The OpenAPI 3.1 document of the process, `info['x-contract-sha']` included. Built once. */
  openapi: () => Promise<Record<string, unknown>>
}

type Document = Record<string, unknown>

/** A process that is starting or stopping is back within seconds. */
const RETRY_AFTER_S = '5'
/** Says a refusal ran nothing, so a client sends the same request again, keyed or not (`packages/cli`). */
const NOT_RUN_HEADER = 'agw-not-run'

/** The host's own envelopes (auth, contract, readiness) are never `defined`: only errors a procedure declares are. */
const json = (status: number, code: string, message: string, data?: unknown) =>
  Response.json({ defined: false, code, status, message, ...(data === undefined ? {} : { data }) }, { status })

const unauthorized = () => {
  const response = json(401, 'UNAUTHORIZED', 'Missing or wrong bearer token')
  response.headers.set('www-authenticate', 'Bearer')
  return response
}

/** A handler's success status (only on a success) and extra headers (on every answer, errors included). */
function applyResponse(response: Response, { status, headers }: HostContext['response']): Response {
  const overrideStatus = status !== undefined && status !== response.status && response.ok
  if (!overrideStatus && !headers) return response
  const merged = new Headers(response.headers)
  for (const [name, value] of Object.entries(headers ?? {})) merged.set(name, value)
  return new Response(response.body, { status: overrideStatus ? status : response.status, headers: merged })
}

/**
 * Every command (capabilities, workflows, run ops) is unique, and a command sits below a shorter one only when the
 * shorter declares no positional arguments: then a bare word after it can only be a subcommand, never its value.
 */
function assertCommands(commands: { owner: string; command: string[]; positional: readonly string[] }[]) {
  for (const [i, a] of commands.entries()) {
    for (const b of commands.slice(i + 1)) {
      const [short, long] = a.command.length <= b.command.length ? [a, b] : [b, a]
      const below = short.command.length < long.command.length && short.positional.length === 0
      if (!below && short.command.every((part, n) => part === long.command[n])) {
        throw new Error(
          `command collision: \`agw ${long.command.join(' ')}\` (${long.owner}) vs \`agw ${short.command.join(' ')}\` (${short.owner})`,
        )
      }
    }
  }
}

export function createHost(options: HostOptions): Host {
  assertSecret(options.secret)
  const { runtime, registry, secret } = options
  const store = options.store ?? runtimeRunStore(runtime)
  const logger = options.logger
  const isOpen = options.isOpen ?? (() => true)

  const deps = { runtime, store, logger }
  // Internal workflows are children only: the runtime has them (`boot`), the HTTP surface and the CLI do not.
  const workflows = options.workflows
    .filter((entry) => !entry.internal)
    .map((entry) => ({ entry, op: workflowOperation(entry, deps) }))
  const runs = runOperations(deps)
  const routes = options.serveRoutes ? routesOperation() : undefined
  const reads = options.reads ?? {}
  // A direct capability call over HTTP is a one-step run; `boot` registers the same workflows with the runtime.
  const invoke = capabilityRuns(options.capabilityWorkflows, { ...deps, isOpen })

  // An internal capability has no door (`registry.served` leaves it out): no command, no route and no `cap.<id>` run.
  const { served } = registry
  for (const c of served) assertNoReservedFlags(`capability ${c.id}`, c.input)
  for (const c of served) {
    if (!options.capabilityWorkflows.has(c.id)) throw new Error(`capability ${c.id} has no cap.${c.id} workflow`)
  }

  const operations: { owner: string; op: Pick<HostOperation, 'operationId' | 'method' | 'path' | 'cli'> }[] = [
    ...served.map((c) => ({
      owner: `capability ${c.id}`,
      op: {
        operationId: operationIdOf(c.id),
        method: c.route.method as 'GET' | 'POST',
        path: c.route.path,
        cli: c.cli,
      },
    })),
    ...workflows.map(({ entry, op }) => ({ owner: `workflow ${entry.workflow.id}`, op })),
    ...Object.entries(runs).map(([name, op]) => ({ owner: `run ${name}`, op })),
    ...(routes ? [{ owner: 'routes', op: routes }] : []),
    ...Object.entries(reads).map(([name, op]) => ({ owner: `read ${name}`, op })),
  ]
  assertCommands(operations.map(({ owner, op }) => ({ owner, command: op.cli.command, positional: op.cli.positional })))
  for (const key of ['operationId', 'path'] as const) {
    const seen = new Map<string, string>()
    for (const { owner, op } of operations) {
      const value = key === 'path' ? `${op.method} ${op.path}` : op.operationId
      const other = seen.get(value)
      if (other) throw new Error(`${key} collision: "${value}" is used by ${other} and ${owner}`)
      seen.set(value, owner)
    }
  }

  for (const reserved of ['workflows', 'runs', 'routes', 'reads']) {
    if (reserved in registry.router)
      throw new Error(`capability ids may not start with "${reserved}." (reserved by the host)`)
  }
  const routeOf = routeMatcher([...operations.map(({ op }) => op), { method: 'GET', path: '/openapi.json' }])
  const router = {
    ...registry.router,
    workflows: Object.fromEntries(workflows.map(({ entry, op }) => [entry.workflow.id, op.procedure])),
    runs: Object.fromEntries(Object.entries(runs).map(([name, op]) => [name, op.procedure])),
    ...(routes ? { routes: routes.procedure } : {}),
    reads: Object.fromEntries(Object.entries(reads).map(([name, op]) => [name, op.procedure])),
  }
  const handler = new OpenAPIHandler(router as never, {
    interceptors: [
      onError((error, options) => {
        // `router as never` leaves the options untyped.
        const { request } = options as unknown as { request: { method: string; url: URL } }
        const cause = (error as { cause?: unknown }).cause ?? error
        if ((error as { status?: number }).status === 500 || !(error as { status?: number }).status) {
          logger.error('request failed', {
            method: request.method,
            route: routeOf(request.method, request.url.pathname),
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }),
    ],
  })

  let document: Promise<{ body: Document; sha: string }> | undefined
  const build = () =>
    (document ??= (async () => {
      const generator = new OpenAPIGenerator({ schemaConverters: [new ZodToJsonSchemaConverter()] })
      const body = (await generator.generate(router as never, {
        info: { title: 'agent-workflows host', version: options.version },
        components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
        security: [{ bearer: [] }],
      })) as Document
      const sha = contractSha(body)
      body.info = { ...(body.info as object), [CONTRACT_FIELD]: sha }
      return { body, sha }
    })().catch((error: unknown) => {
      document = undefined // a failed build is retried, never cached
      throw error
    }))

  async function health(): Promise<Response> {
    const degraded = (reason: string) => Response.json({ status: 'degraded', reason }, { status: 503 })
    if (!isOpen()) return degraded('runtime is not open')
    const timeout = options.healthTimeoutMs ?? 2000
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The store ends its own query at the bound; the race covers a store that cannot (and a hung fake).
      await Promise.race([
        store.ping(timeout),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timeout)
        }),
      ])
    } catch {
      return degraded('postgres does not answer')
    } finally {
      clearTimeout(timer)
    }
    const inFlight = options.doorsInFlight?.() ?? 0
    return Response.json({
      status: 'ok',
      version: options.version,
      ...(inFlight > 0 ? { inFlight } : {}),
      ...(options.friction ? { friction: options.friction } : {}),
    })
  }

  /**
   * `{}` is implied for a workflow started with no body (`agw smoke ping`), and a body sent without a content type
   * is read as JSON; a body that is there is never replaced, so validation runs on what the client sent.
   */
  async function withJsonBody(request: Request, pathname: string): Promise<Request> {
    if (request.method !== 'POST' || !pathname.startsWith('/workflows/')) return request
    const text = await request.text()
    const headers = new Headers(request.headers)
    headers.set('content-type', 'application/json')
    return new Request(request.url, {
      method: request.method,
      headers,
      body: text.trim() === '' ? '{}' : text,
      signal: request.signal,
    })
  }

  /** Every request but the `/health` probe the monitors poll leaves one server span, whatever it is answered. */
  async function serve(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/health') return health()
    const span = options.serverSpan?.({
      method: request.method,
      route: routeOf(request.method, pathname),
      traceparent: request.headers.get('traceparent'),
    })
    let status = 500 // what the server answers if `answer` throws
    try {
      const response = await answer(request, pathname, (attributes) => span?.setAttributes(attributes))
      status = response.status
      return response
    } finally {
      span?.end(status)
    }
  }

  async function answer(request: Request, pathname: string, annotate: Annotate): Promise<Response> {
    if (!bearerMatches(request.headers.get('authorization'), secret)) return unauthorized()
    if (!isOpen()) {
      const refused = json(503, 'SERVICE_UNAVAILABLE', 'The runtime is not open')
      refused.headers.set('retry-after', RETRY_AFTER_S)
      refused.headers.set(NOT_RUN_HEADER, '1')
      return refused
    }

    try {
      const { body, sha } = await build()
      if (request.method === 'GET' && pathname === '/openapi.json') return Response.json(body)

      const client = request.headers.get('x-agw-contract')
      if (client !== null && client !== sha) {
        return json(412, 'CONTRACT_MISMATCH', 'The client was generated from a different contract', {
          server: sha,
          client,
        })
      }

      // The caller headers behind this point are the validated ones; the audio door sets its own from its credential.
      const headers = new Headers(request.headers)
      try {
        stampWho(headers, resolveWho(request.headers))
      } catch (error) {
        if (error instanceof WhoHeaderError) return json(400, 'BAD_REQUEST', error.message)
        throw error
      }
      const prepared = await withJsonBody(new Request(request, { headers }), pathname)
      const context: HostContext = {
        ...registry.requestContext,
        headers: prepared.headers,
        annotate,
        response: {},
        invoke: (capability, input, signal) => invoke({ capability, input, signal, context }),
      }
      const { response } = await handler.handle(prepared, { context })
      if (!response) return notFoundResponse()
      return applyResponse(response, context.response)
    } catch (error) {
      logger.error('request failed', {
        method: request.method,
        route: routeOf(request.method, pathname),
        error: error instanceof Error ? error.message : String(error),
      })
      return errorResponse(error)
    }
  }

  return { fetch: serve, openapi: async () => (await build()).body }
}
