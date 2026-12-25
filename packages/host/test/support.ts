import { createCapabilities, createRegistry, gatewayTransports, type WebDeps } from '@agent-workflows/capabilities'
import { startFakeGateway, chatStream, messageResponse, type FakeGateway } from '@agent-workflows/testing/gateway'
import { defineWorkflow, type Logger, type Middleware, type Runtime } from '@agent-workflows/runtime'
import { Pool } from 'pg'
import { z } from 'zod'
import { createHost, type Host, type HostOptions } from '../src/app.ts'
import { createCapabilityWorkflows } from '../src/capability-runs.ts'
import type { HostOperation, HostWorkflow } from '../src/operations.ts'
import { type RunStore, runtimeRunStore } from '../src/store.ts'
import { createSmokePing } from '../src/workflows/smoke/index.ts'
import { FakeUsage, testPlatform } from '@agent-workflows/testing/platform'
import { freshSchema, PG_URL, testRuntime, silentLogger } from '@agent-workflows/testing/pg'

export { captureLogger, freshSchema, inspector, PG_URL, until } from '@agent-workflows/testing/pg'

// oxlint-disable-next-line typescript/no-explicit-any -- response bodies are asserted field by field
export type Body = Record<string, any>

export const SECRET = 'test-secret-0123456789abcdef-0123456789'

/** A step the test holds open until `release()`; it honours the step's signal like a real body must. */
/** The message a promise rejects with; fails the test when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  if (!(error instanceof Error)) throw new Error('expected a rejection')
  return error.message
}

export function gate() {
  const g = {
    released: Promise.resolve(),
    release: () => {},
    /** How many `hold` steps have read `released` and so wait on it: a test releases only once its step is among them. */
    entered: 0,
    /** Closes the gate again: the next `hold.open` step waits. */
    reset() {
      g.released = new Promise<void>((resolve) => {
        g.release = resolve
      })
    },
  }
  g.reset()
  return g
}

function testWorkflows(g = gate()) {
  const echo = defineWorkflow({
    id: 'echo.say',
    version: 'v1',
    input: z.object({ text: z.string().default('hello') }),
    output: z.object({ text: z.string() }),
    run: async (ctx, { text }) => ({ text: await ctx.step('say', () => text) }),
  })
  const hold = defineWorkflow({
    id: 'hold.open',
    version: 'v1',
    input: z.object({}),
    output: z.object({ done: z.boolean() }),
    async run(ctx) {
      await ctx.step('hold', ({ signal }) => {
        const waiting = Promise.race([
          g.released,
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          ),
        ]).then(() => true)
        g.entered++
        return waiting
      })
      return { done: true }
    },
  })
  const boom = defineWorkflow({
    id: 'boom.fail',
    version: 'v1',
    input: z.object({}),
    output: z.object({}),
    async run(ctx) {
      await ctx.step('explode', () => {
        throw new Error('boom')
      })
      return {}
    },
  })
  const nothing = defineWorkflow({
    id: 'nothing.null',
    version: 'v1',
    input: z.object({}),
    output: z.null(),
    run: async () => null,
  })
  const entries: HostWorkflow[] = [
    { workflow: nothing },
    { workflow: echo, cli: { positional: ['text'] } },
    { workflow: hold },
    { workflow: boom, cli: { mutating: true } },
  ]
  return { entries, gate: g }
}

export type TestHost = Awaited<ReturnType<typeof startTestHost>>

export async function startTestHost(
  options: {
    prefix?: string
    secret?: string
    isOpen?: () => boolean
    extra?: HostWorkflow[]
    /** Read operations served beside the run operations (`host.reads`). */
    reads?: Record<string, HostOperation>
    iu?: FakeGateway
    /** The web capabilities' ports: a test that reads a page fakes `fetch` and `resolve`. */
    web?: WebDeps
    ping?: () => Promise<void>
    healthTimeoutMs?: number
    serverSpan?: HostOptions['serverSpan']
    wrapStore?: (store: RunStore) => RunStore
    logger?: Logger
    /** Runs behind the platform middleware with an in-memory usage sink, as in production. */
    platform?: boolean
    /** Ahead of the platform middleware, so a `runPost` held here holds the run record behind it. */
    middleware?: Middleware[]
  } = {},
) {
  const fresh = freshSchema(options.prefix ?? 'host')
  const { schema } = fresh
  const iu =
    options.iu ??
    startFakeGateway({
      // `llm.title` is on the Messages wire (the FAST seat); the chat wire is its balance fallback.
      messages: () =>
        messageResponse('A Smoke Title', {
          input_tokens: 40,
          output_tokens: 6,
          cache_read_input_tokens: 10,
          cost: 0.0007,
        }),
      chat: () =>
        chatStream('A Smoke Title', {
          prompt_tokens: 50,
          completion_tokens: 6,
          prompt_tokens_details: { cached_tokens: 10 },
          cost: 0.0007,
        }),
    })
  const registry = createRegistry(
    createCapabilities(
      {
        transports: gatewayTransports({ env: { AGW_API_SECRET: 'test-key', AGW_GATEWAY_URL: iu.url }, backoffMs: 0 }),
        env: {},
      },
      options.web,
    ),
  )
  const held = testWorkflows()
  const workflows = [createSmokePing(registry), ...held.entries, ...(options.extra ?? [])]
  const capabilityWorkflows = createCapabilityWorkflows(registry)
  const usage = new FakeUsage()
  const platform = options.platform
    ? testPlatform(schema, { usage: { transport: usage, machine: 'test-machine' } })
    : null
  const runtime: Runtime = testRuntime({
    schema,
    workflows: [...workflows.map((w) => w.workflow), ...capabilityWorkflows.values()],
    middleware: [...(options.middleware ?? []), ...(platform?.middleware ?? [])],
  })
  await runtime.open()
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  const realStore = runtimeRunStore(runtime)
  const pinged = options.ping ? { ...realStore, ping: options.ping } : realStore
  const store = options.wrapStore ? options.wrapStore(pinged) : pinged
  let open = true
  const close = async () => {
    open = false
    await runtime.close()
    await platform?.close()
    iu.stop()
    await pool.end()
    await fresh.drop()
  }
  let host: Host
  try {
    host = createHost({
      runtime,
      registry,
      workflows,
      reads: options.reads,
      capabilityWorkflows,
      store,
      logger: options.logger ?? silentLogger(),
      secret: options.secret ?? SECRET,
      version: '1.2.3',
      isOpen: options.isOpen ?? (() => open),
      healthTimeoutMs: options.healthTimeoutMs,
      serverSpan: options.serverSpan,
      serveRoutes: true,
    })
  } catch (error) {
    await close()
    throw error
  }

  const call = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown; auth?: string | null } = {},
  ) => {
    const headers: Record<string, string> = { ...init.headers }
    if (init.auth !== null) headers.authorization = `Bearer ${init.auth ?? SECRET}`
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    return host.fetch(
      new Request(`http://127.0.0.1:7791${path}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    )
  }
  const json = async (response: Response) => ({
    status: response.status,
    body: (await response.json()) as Body,
  })

  return {
    host,
    registry,
    runtime,
    iu,
    usage,
    platform,
    gate: held.gate,
    schema,
    pool,
    call,
    json,
    close,
  }
}
