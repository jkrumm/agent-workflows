import type { WebSocketHandler } from 'bun'
import { createRegistry } from '@agent-workflows/capabilities'
import { DEFAULT_CEILING, type RunawayCapOptions, runawayCap, walletGate } from '@agent-workflows/limits'
import {
  type FingerprintSource,
  type FrictionSource,
  frictionRecounter,
  fsFingerprintSource,
  JournalDb,
  admissionSpanId,
  createLogShipper,
  type Platform,
  platformMiddleware,
  redactForSpan,
  traceIdForRun,
} from '@agent-workflows/middleware'
import { basePolicyDigest, DEFAULT_STATE_DIR, OpenCodeHost, OpenCodeServer } from '@agent-workflows/opencode-host'
import {
  type AgentHost,
  type AnyWorkflow,
  type Attribution,
  type Json,
  type Logger,
  Runtime,
} from '@agent-workflows/runtime'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { loadAgentDefinitions } from './agents.ts'
import { createHost } from './app.ts'
import { hostCapabilities } from './capabilities.ts'
import { createCapabilityWorkflows } from './capability-runs.ts'
import type { HostConfig, ProcessConfig } from './config.ts'
import { createDoorDrain, DOOR_DRAIN_CAP_MS, RUNTIME_CLOSE_BY_MS } from './drain.ts'
import {
  type FrictionSettings,
  type FrictionStatus,
  frictionStatus,
  type GhPort,
  ghCli as frictionGhCli,
  startFrictionJob,
} from './friction/index.ts'
import { type LearningsStore, pgLearningsStore, withLearnedFacts, withLearningsFingerprint } from './learnings/index.ts'
import { hostFleet } from './fleet/index.ts'
import { fleetOperations } from './fleet/operations.ts'
import { createImageDoor, type ImageDoor, type ImageDoorOptions } from './image-door/index.ts'
import { createYoutubeDoor, type VideoSummary, type YoutubeDoor } from './youtube-door.ts'
import { type ProcessServer, UPGRADED, type Upgraded } from './upgrade.ts'
import { createReviewService, reviewOperations } from './review/index.ts'
import { gitRunner } from './review/route.ts'
import { type HostOperation, type HostWorkflow, IDLE_TIMEOUT_S, MAX_REQUEST_BODY_BYTES } from './operations.ts'
import { evalMineAutoPorts, pgLabelStepCosts } from './workflows/eval-mine/history.ts'
import { pgLatestOverview } from './workflows/overview/latest.ts'
import { RETRO_WORKFLOW_ID } from './workflows/retrospective/index.ts'
import { pgJournalReader } from './workflows/retrospective/sample.ts'
import { startRetroSchedule } from './workflows/retrospective/schedule.ts'
import { factorySignals } from './workflows/retrospective/signals.ts'
import { gitTargetHistory } from './workflows/retrospective/freshness.ts'
import { listTrackedFiles, type TrackedPaths } from './workflows/retrospective/tracked.ts'
import { scorerJudge } from './judge.ts'
import { type CapabilityCall, ToolGate } from './tool-gate/index.ts'
import { pgToolLedger } from './workflows/research/ledger.ts'
import { wireEval } from './workflows/eval/index.ts'
import {
  createWorkflows,
  fingerprintWorkflows,
  type HostRegistry,
  hostModules,
  servedWorkflows,
} from './workflows/index.ts'
import { loadForeignTree } from './workflows/registry.ts'

/**
 * The audio process's workflow tree (`AUDIO_MODULES_DIR` of `packages/audio`, which depends on this package, so it is
 * named by path): read for its modules' eval suites and foreign workflows, never built.
 */
const AUDIO_MODULES_DIR = resolve(import.meta.dir, '../../audio/src/workflows')
const FLUSH_INTERVAL_MS = 30_000
/**
 * The `podcast` caps for the largest request its input allows (6 parts of 120 minutes), also under a learned cap, whose
 * history of single short episodes says nothing about a series. No cost limit. Measured 2026-12-10: up to 175,000
 * tokens, and 2.4 minutes of wall time in the slowest run, per minute of audio; each cap is above twice that at 720
 * minutes.
 */
const PODCAST_CAPS = {
  cost: Number.POSITIVE_INFINITY,
  tokens: 500_000_000,
  wallMs: 72 * 60 * 60 * 1000,
  steps: 1000,
}
/**
 * Static runaway ceilings per workflow, over the default (no cost limit, 3 h, 500 steps) until the workflow has 20 done
 * runs of its own.
 */
const STATIC_CEILINGS = {
  'eval.mine': { cost: 30 },
  // A weekly agent over telemetry: about 0.30 to 1.00 a run (estimate).
  'telemetry-review': { cost: 2 },
  podcast: PODCAST_CAPS,
}
/** A little above the longest recording seen, 65 minutes. */
const DOOR_WALL_FLOOR_MS = 70 * 60 * 1000
/**
 * Floors of the learned caps per workflow. `factory-steward` became an agent after single calls of a few seconds (106 s at
 * most on 2026-11-27), and ten times their p95 would stop it for working: it is never judged below the static default,
 * which has no cost limit. Its stop is the idle watchdog. `factory-errand` made the same move.
 */
const RUNAWAY_FLOORS = {
  'factory-steward': DEFAULT_CEILING,
  'factory-errand': DEFAULT_CEILING,
  // Its quiet runs open no model session; their history must never lower the cap below a real run.
  'telemetry-review': { cost: 2 },
  podcast: PODCAST_CAPS,
  // One request each, as long as its audio: short uploads must not teach a cap that cuts a long one.
  'door.transcriptions': { wallMs: DOOR_WALL_FLOOR_MS },
  'door.speech': { wallMs: DOOR_WALL_FLOOR_MS },
  // One run per live session, as long as the call: the door's own 30-minute cap ends it (1.50 USD), and loopback or short
  // sessions must not teach a cap that fails a long one, which would leave its cost unbooked.
  'door.live': { cost: 2, wallMs: 40 * 60 * 1000 },
}
/** The host's runaway rule, with the ceilings and floors above. */
export const hostRunawayCap = (options: Pick<RunawayCapOptions, 'connectionString' | 'schema' | 'logger'>) =>
  runawayCap({ ...options, ceilings: STATIC_CEILINGS, floors: RUNAWAY_FLOORS })
const SHUTDOWN_GRACE_MS = 5000
/** The WebSocket handler of a process whose routes upgrade nothing: a socket that somehow opened is closed. */
const refuseSockets: WebSocketHandler<unknown> = { message() {}, open: (ws) => ws.close(1008, 'no WebSocket here') }

/** Whether `work` ended within `ms`; its rejection is the caller's. */
async function settledWithin(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ms, false)
  })
  try {
    return await Promise.race([work.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/** A process's logger: its console, every line tagged `[agw-<name>]`. */
export function processLogger(name: string): Logger {
  return {
    warn: (message, meta) => console.warn(`[agw-${name}] ${message}`, meta ?? ''),
    error: (message, meta) => console.error(`[agw-${name}] ${message}`, meta ?? ''),
  }
}

export interface RunningHost {
  port: number
  /**
   * The friction job's state. `/health` serves `enabled` and `state` only; the reason (which can name a setting) stays
   * in this process and its log.
   */
  friction: FrictionStatus & { reason?: string }
  /**
   * Refuse new requests, let the door requests in flight finish (capped), stop accepting, close the runtime (runs stay
   * `running`), flush telemetry, release pools. Idempotent.
   */
  shutdown(): Promise<void>
}

export interface BootOptions {
  /** Replaces the OpenCode host (tests). */
  agentHost?: AgentHost
  env?: Record<string, string | undefined>
  /**
   * Where the OpenCode server, the agents' locations and the tool gate's `gate.json` live; they must agree (the plugins
   * find the gate relative to their location). Default: the process definition's, else the OpenCode host's state dir.
   * Two processes never share one: two tool gates would overwrite each other's `gate.json`.
   */
  stateDir?: string
  /** Replaces the `gh` CLI the friction job opens issues through (tests). */
  gh?: GhPort
  /** How long a shutdown waits for door requests in flight. Default: `DOOR_DRAIN_CAP_MS`. */
  drainCapMs?: number
}

/**
 * The fingerprint source of the host: each agent's `AGENTS.md`, `agent.json` and skills, its route, the OpenCode
 * version and the host's session policy (`basePolicyDigest`), so a change to any of them moves the fingerprint.
 */
export function hostFingerprintSource(options: {
  agentsDir: string
  workflows: Parameters<typeof fsFingerprintSource>[0]['workflows']
  opencodeBin?: string | undefined
}): FingerprintSource {
  return fsFingerprintSource({ ...options, hostPolicy: basePolicyDigest() })
}

type Exporter = NonNullable<NonNullable<Parameters<typeof platformMiddleware>[0]['telemetry']>['exporter']>

/** Export off without an endpoint: the default exporter would retry `localhost:4318` forever. */
const silentExporter: Exporter = {
  export: (_spans, done) => done({ code: 0 }),
  shutdown: async () => {},
}

function exporterFor(env: Record<string, string | undefined>): Exporter | undefined {
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  return endpoint ? undefined : silentExporter
}

type AgentDefinitions = ConstructorParameters<typeof OpenCodeHost>[0]['agents']

export type LazyAgentHost = AgentHost & {
  close(): Promise<void>
  /** The counters of every session a step opened. Builds the host if this process has not yet (a run resumed after a restart). */
  stepSessions: FrictionSource['stepSessions']
}

type OpenCodeTraceparent = NonNullable<ConstructorParameters<typeof OpenCodeHost>[0]['traceparent']>

/** What the lazy host needs from a server: `OpenCodeServer`, or a fake in tests. */
export type LazyServer = ConstructorParameters<typeof OpenCodeHost>[0]['server'] & {
  start(): Promise<void>
  close(): Promise<void>
}

export interface LazyOpenCodeOptions {
  /** Where locations and the server's state live. Default: the real state dir. Tests pass a temporary one. */
  stateDir?: string
  /** Builds the server on the first step. Default: a real `OpenCodeServer` on `stateDir`. */
  createServer?: () => LazyServer
  /** `close` waits this long for a start still in flight, then closes what exists. Default 5 s. */
  closeWaitMs?: number
  /** The agents the host serves (`agents/<name>/`). Default: none. */
  agents?: AgentDefinitions
  /** Where the server and the host log their warnings. Default: the console. */
  logger?: Logger
}

/**
 * The OpenCode `AgentHost`, built on the first agent step: the server (and the host's maintenance timer) does not
 * exist at boot, so a host without agent workflows never spawns or probes `opencode`. A failed start is not cached,
 * so the next step retries. `close` stops supervising; the server keeps running for the next process (a deploy).
 */
export function lazyOpenCodeHost(
  env: Record<string, string | undefined>,
  traceparent: OpenCodeTraceparent,
  options: LazyOpenCodeOptions = {},
): LazyAgentHost {
  const { stateDir, closeWaitMs = 5000, agents = [], logger } = options
  const createServer = options.createServer ?? (() => new OpenCodeServer({ env, stateDir, logger }))
  let built: Promise<{ server: LazyServer; host: OpenCodeHost }> | undefined
  let closed = false
  const get = () => {
    if (closed) return Promise.reject(new Error('opencode host is closed'))
    built ??= (async () => {
      const server = createServer()
      await server.start()
      if (closed) {
        // close() gave up waiting for this start; nothing else will ever stop supervising it.
        await server.close()
        throw new Error('opencode host is closed')
      }
      return { server, host: new OpenCodeHost({ server, agents, traceparent, stateDir, logger }) }
    })().catch((error: unknown) => {
      built = undefined
      throw error
    })
    return built
  }
  return {
    open: async (spec) => (await get()).host.open(spec),
    prompt: async (handle: Json, prompt) => (await get()).host.prompt(handle, prompt),
    wait: async (handle: Json, options) => (await get()).host.wait(handle, options),
    abort: async (handle: Json) => (await get()).host.abort(handle),
    followUp: async (handle: Json, spec) => (await get()).host.followUp(handle, spec),
    // Builds on demand: a run resumed after a restart has finished agent steps whose sessions this process never touched.
    // Only asked for runs that have agent steps, so a host without agent workflows still never spawns `opencode`.
    stepSessions: async (step) => (await get()).host.stepFriction(step),
    async close() {
      closed = true
      if (!built) return
      const timeout = Bun.sleep(closeWaitMs).then(() => undefined)
      const ready = await Promise.race([built.catch(() => undefined), timeout])
      ready?.host.close()
      await ready?.server.close()
    },
  }
}

/** What a process definition builds its workflows from: the pieces every platform process shares. */
export interface ProcessBase {
  config: ProcessConfig
  env: Record<string, string | undefined>
  logger: Logger
  /** Every capability, for in-process calls from a workflow's steps (served over HTTP only by `serveCapabilities`). */
  registry: HostRegistry
  /** The process's one tool gate, on its own state dir. */
  toolGate: ToolGate
  /** The process's state dir (`BootOptions.stateDir`): the tool gate, the agent host, review jobs and clones live under it. */
  stateDir: string
  /** A small pool of the process's own for journal reads (the learnings store, the retrospective). */
  readPool: Pool
  learnings: LearningsStore
  /** Registers a closer; every closer runs on shutdown (or a failed start) in reverse order. */
  onClose: (close: () => Promise<void>) => void
}

/** The process's own telemetry, for a span its code makes outside the middleware hooks. */
export interface ProcessTracing {
  /** The tracer provider the process built: such a span leaves through the same exporter. */
  provider: Platform['telemetry']['provider']
  /** The `traceparent` of the step's span, else of its run's (the admission span, derived). */
  parentOf: (step: Pick<Attribution, 'runId' | 'rootId' | 'step' | 'traceparent'>) => string
  /** Text that leaves the host on a span: secrets out, length capped. */
  redact: (text: string) => string
}

export function processTracing(telemetry: Platform['telemetry']): ProcessTracing {
  return {
    provider: telemetry.provider,
    parentOf: (step) =>
      telemetry.traceparent(step.runId, step.step) ??
      `00-${traceIdForRun({ rootId: step.rootId, traceparent: step.traceparent ?? null })}-${admissionSpanId(step.runId)}-01`,
    redact: redactForSpan,
  }
}

/** What a process's jobs and extra routes see once the runtime exists. */
export interface ProcessRuntime extends ProcessBase {
  runtime: Runtime
  workflows: readonly HostWorkflow[]
  tracing: ProcessTracing
  /** True from `runtime.open()` until shutdown begins. */
  isOpen: () => boolean
}

/**
 * A route served beside the API, ahead of its bearer check: it owns its auth. Answers its requests, `undefined` for
 * the rest (they reach the API). `server` lifts the idle timeout of one request (`ServerHandle.timeout`).
 */
export type ProcessRoute = (
  request: Request,
  url: URL,
  server: ProcessServer,
) => Promise<Response | Upgraded> | undefined

/**
 * One platform process (concept §8): its name, its workflows, and what it adds to the shared core. The core is the
 * same for every process: the journal and the platform middleware (run record, fingerprint, telemetry, usage outbox),
 * the runaway cap and the wallet gate, the bearer-authenticated API with its OpenAPI and `x-cli`, `/health` with the
 * version, and the OpenCode agent host built lazily on the first agent step.
 */
export interface ProcessDefinition {
  /** `host`, `audio`: the log tag (`[agw-<name>]`) and the pools' application names. */
  name: string
  /** Telemetry's `service.name`. */
  serviceName: string
  /** The state dir of the tool gate and the agent host (see `BootOptions.stateDir`). */
  stateDir?: string
  /**
   * Serve the capabilities over HTTP (`agw llm title …`) as `cap.<id>` runs. Exactly one process does: the CLI refuses a
   * command two processes declare. The others still call every capability in-process.
   */
  serveCapabilities: boolean
  /**
   * Deliver the closing hooks of ended runs no process serves (`RuntimeOptions.redeliverUnserved`). Only the host does:
   * the friction hook would start a second OpenCode server elsewhere and look for the sessions in the wrong state dir.
   */
  redeliverUnserved?: boolean
  /** The daily friction job: `/health` reports its state, `settings` (absent: off) start it. Only the host runs one. */
  friction?: { settings: FrictionSettings | undefined }
  workflows(base: ProcessBase): Promise<HostWorkflow[]>
  /** Workflows another process serves, which this process starts and scores runs of but never drives (`RuntimeOptions.foreign`); read after `workflows`. */
  foreign?(): readonly AnyWorkflow[]
  /** Read operations that start no run, served beside the run operations; built after `workflows`. */
  reads?(): Record<string, HostOperation>
  /** Wired before the runtime opens (recovery may resume a run that needs them); `start` runs once it is open. */
  jobs?(process: ProcessRuntime): { start(): void } | undefined
  /** Built before the server binds. */
  routes?(process: ProcessRuntime): ProcessRoute[]
  /** The handler of the WebSockets a route upgraded (`ProcessServer.upgrade`); `ws.data` is what the route passed. */
  websocket?: WebSocketHandler<unknown>
}

export async function bootProcess(
  definition: ProcessDefinition,
  config: ProcessConfig,
  options: BootOptions = {},
): Promise<RunningHost> {
  const env = options.env ?? process.env
  const { name } = definition
  // Warn and error lines also ship as OTLP logs; its closer registers first, so it runs last and flushes what the others log.
  const logs = createLogShipper({
    env,
    serviceName: definition.serviceName,
    version: config.version,
    machine: config.machine,
  })
  const logger = logs.wrap(processLogger(name))
  // Every resource registers its closer as it is created; a failure at any point runs the same teardown as a
  // signal does, in reverse order, so a half-started process never keeps pools, timers or leases.
  const closers: (() => Promise<void>)[] = [() => logs.shutdown()]
  let closing: Promise<void> | undefined
  let closingSince = 0
  const shutdown = () =>
    (closing ??= (async () => {
      closingSince = Date.now()
      const failures: unknown[] = []
      for (const close of closers.toReversed()) {
        await close().catch((error: unknown) => {
          failures.push(error)
          logger.error('close failed', { error: error instanceof Error ? error.message : String(error) })
        })
      }
      if (failures.length > 0) throw failures[0]
    })())

  try {
    const registry = createRegistry(hostCapabilities(logger))
    // The learnings store and the retrospective's journal reads share one small pool of the process's own.
    const readPool = new Pool({
      connectionString: config.pgUrl,
      max: 2,
      application_name: `agw-${name}:${config.schema}`,
      query_timeout: 30_000,
      statement_timeout: 30_000,
    })
    readPool.on('error', (err) => logger.warn('read pool: idle connection error', { error: err.message }))
    closers.push(() => readPool.end())
    const learnings = pgLearningsStore(readPool, config.schema)
    // One tool gate per process: every workflow that gives an agent tools opens its grants on it.
    const stateDir = options.stateDir ?? definition.stateDir ?? DEFAULT_STATE_DIR
    const gateCalls = registry as unknown as { call: CapabilityCall }
    const toolGate = new ToolGate({
      stateDir,
      call: (id, input, scope) => gateCalls.call(id, input, scope),
      logger,
    })
    closers.push(() => toolGate.close())
    const base: ProcessBase = {
      config,
      env,
      logger,
      registry,
      toolGate,
      stateDir,
      readPool,
      learnings,
      onClose: (close) => closers.push(close),
    }
    const workflows = await definition.workflows(base)
    // Direct capability calls over HTTP run as `cap.<id>` workflows (concept N6): registered, but not operations.
    const capabilityWorkflows = definition.serveCapabilities
      ? createCapabilityWorkflows(registry, (runId, attributes) => platform.telemetry.annotateRun(runId, attributes))
      : new Map<string, never>()
    const agentsDir = config.agentsDir ?? 'agents'
    const agents = loadAgentDefinitions(agentsDir)

    // The platform is built before the agent host (the host needs its traceparent); the counters source binds late.
    // oxlint-disable-next-line prefer-const -- late binding: the friction source closes over it before the host is built
    let owned: LazyAgentHost | undefined
    const frictionSource: FrictionSource = {
      stepSessions: async (step) => (await owned?.stepSessions(step)) ?? { sessions: [], incomplete: false },
    }
    const frictionSettings = definition.friction?.settings
    const frictionState = frictionStatus(frictionSettings)
    if (frictionSettings && frictionState.state !== 'on') {
      logger.warn(`friction job ${frictionState.state}: ${frictionState.reason ?? 'no reason given'}`)
    }
    const platform = platformMiddleware({
      connectionString: config.pgUrl,
      schema: config.schema,
      // The active learnings of each agent enter the fingerprint beside its AGENTS.md and skills (concept §5).
      fingerprint: withLearningsFingerprint(
        hostFingerprintSource({
          agentsDir,
          workflows: fingerprintWorkflows(workflows),
          opencodeBin: config.opencodeBin,
        }),
        learnings,
      ),
      friction: frictionSource,
      logger,
      telemetry: {
        exporter: exporterFor(env),
        serviceName: definition.serviceName,
        version: config.version,
        machine: config.machine,
      },
      usage: { machine: config.machine },
    })
    closers.push(() => platform.close())
    const stepTraceparent = (runId: string, stepId: string) =>
      platform.telemetry.traceparent(runId, stepId) ?? undefined
    owned = options.agentHost ? undefined : lazyOpenCodeHost(env, stepTraceparent, { agents, stateDir, logger })
    const agentHost = options.agentHost ?? owned
    const lazy = owned
    if (lazy) closers.push(() => lazy.close())
    const cap = hostRunawayCap({ connectionString: config.pgUrl, schema: config.schema, logger })
    closers.push(() => cap.close())
    // Optional expensive work is its own workflow, refused at admission by the wallet gate (concept §4).
    const wallet = walletGate({
      workflows: workflows.filter((entry) => entry.optionalExpensive).map((entry) => entry.workflow.id),
      logger,
    })
    // Recovery, leases, post-hook redelivery and drift sampling only ever touch runs of the workflows given here
    // (`Journal.claimable`, `postHooksPending`, `driftCandidates` filter by them): processes on one journal never take
    // over each other's runs, and a run whose process is down waits for it. The unknown-workflow sweep ends a run only
    // when no process serves its workflow: each named process records what it serves (`processName`), so a down
    // process keeps its runs and a deploy that drops a workflow releases them after the grace period; the host then
    // delivers their hooks (`redeliverUnserved`).
    const runtime = new Runtime({
      connectionString: config.pgUrl,
      schema: config.schema,
      workflows: [...workflows.map((entry) => entry.workflow), ...capabilityWorkflows.values()],
      processName: name,
      foreign: [...(definition.foreign?.() ?? [])],
      redeliverUnserved: definition.redeliverUnserved ?? false,
      host: agentHost,
      stepTraceparent,
      // Active learned facts follow the task message, never AGENTS.md, whose prefix stays cacheable.
      agentPrompt: async ({ agent, prompt }) => withLearnedFacts(prompt, await learnings.activeFor(agent)),
      middleware: [...platform.middleware, wallet, cap],
      logger,
      // A scorer's judged sub-scores (research: `web.fetch` + `decide`, `web.package`): allowlisted capabilities, each
      // call a recorded `cap.*` run with purpose eval or drift (judge.ts). Review and check never judge.
      judge: scorerJudge({ registry, workflows: capabilityWorkflows, runtime: () => runtime }),
    })
    closers.push(async () => {
      const closed = await settledWithin(closingSince + RUNTIME_CLOSE_BY_MS - Date.now(), runtime.close())
      if (!closed) logger.warn('the runtime did not close in time; its runs resume in the next process')
    })

    let open = false
    const processRuntime: ProcessRuntime = {
      ...base,
      runtime,
      workflows,
      tracing: processTracing(platform.telemetry),
      isOpen: () => open,
    }
    const jobs = definition.jobs?.(processRuntime)

    // The journal reads behind the HTTP bodies go through the runtime's own pool (`runtime.getRun`): a poll is one
    // indexed primary-key read, backed off to 250 ms, so held waits cost the journal far less than the run writes.
    const doors = createDoorDrain({ status: async (runId) => (await runtime.getRun(runId))?.status ?? null })
    const host = createHost({
      runtime,
      registry: definition.serveCapabilities
        ? registry
        : { served: [], router: {}, requestContext: registry.requestContext },
      workflows,
      reads: definition.reads?.(),
      capabilityWorkflows,
      secret: config.secret,
      version: config.version,
      isOpen: () => open,
      logger,
      doorsInFlight: () => doors.inFlight(),
      serverSpan: (input) => platform.telemetry.serverSpan(input),
      ...(definition.serveCapabilities ? { serveRoutes: true } : {}),
      ...(definition.friction ? { friction: { enabled: frictionState.enabled, state: frictionState.state } } : {}),
    })
    await host.openapi() // a broken contract fails the start, not the first request
    const routes = definition.routes?.(processRuntime) ?? []
    const serve = async (request: Request, handle: ProcessServer): Promise<Response | undefined> => {
      if (routes.length > 0) {
        const url = new URL(request.url)
        for (const route of routes) {
          const answer = route(request, url, handle)
          // A door refuses once shutdown began: nothing new to wait for.
          if (answer) {
            const settled = await (open ? doors.track(answer) : answer)
            return settled === UPGRADED ? undefined : settled
          }
        }
      }
      return host.fetch(request)
    }

    // Bind before the runtime opens: a taken port (a deploy overlap) must fail before any run is claimed.
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: config.port,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      fetch: serve,
      websocket: definition.websocket ?? refuseSockets,
    })
    closers.push(async () => {
      // The listener stays up while door requests finish, so a new request reads a retryable 503, never a refused or a
      // cut connection (`open` is false by now).
      const { drained, cut } = await doors.drain(options.drainCapMs ?? DOOR_DRAIN_CAP_MS)
      if (drained + cut > 0) logger.warn('door requests drained before the stop', { drained, cut })
      // Stop accepting; give held `Prefer: wait` requests a moment to answer, then cut them (the CLI resumes).
      const draining = server.stop().catch((error: unknown) => {
        logger.error('graceful stop failed', { error: error instanceof Error ? error.message : String(error) })
      })
      await Promise.race([draining, Bun.sleep(SHUTDOWN_GRACE_MS)])
      await server.stop(true)
    })

    await runtime.open()
    open = true
    // Pushed before the jobs start, so their closers (the retrospective schedule) run before `open` turns false.
    closers.push(async () => {
      open = false
    })
    jobs?.start()

    if (frictionSettings?.enabled) {
      const frictionDb = new JournalDb({ connectionString: config.pgUrl, schema: config.schema, poolSize: 1 }, logger)
      const recounter = frictionRecounter({ db: frictionDb, logger, source: frictionSource })
      const job = startFrictionJob({
        db: frictionDb,
        recount: (runId, recountOptions) => recounter.recount(runId, recountOptions),
        settings: frictionSettings,
        gh: options.gh ?? frictionGhCli,
        logger,
      })
      closers.push(async () => {
        await job.close() // aborts the job's calls, waits a bounded time
        // An in-flight query ends at its own timeout; the pool close is capped, and its timer cleared when it is not.
        let cap: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            frictionDb.close(),
            new Promise<void>((resolve) => {
              cap = setTimeout(resolve, 2000)
            }),
          ])
        } finally {
          clearTimeout(cap)
        }
      })
    }

    // The outbox claims its rows (`for update skip locked`, a claim token), so processes flushing one journal post
    // every row once between them (middleware `outbox.test.ts`).
    let flushing = false
    const flushTimer = setInterval(() => {
      if (flushing || !platform.outbox) return
      flushing = true
      platform.outbox
        .flush()
        .catch((err: unknown) =>
          logger.error('outbox flush failed', { error: err instanceof Error ? err.message : String(err) }),
        )
        .finally(() => {
          flushing = false
        })
    }, FLUSH_INTERVAL_MS)
    closers.push(async () => clearInterval(flushTimer))

    return { port: server.port ?? config.port, friction: frictionState, shutdown }
  } catch (error) {
    await shutdown().catch(() => {}) // already logged by the closer
    throw error
  }
}

/** The host's doors: one caller-token file for both, and each one's test seams. */
export interface HostDoorOptions extends ImageDoorOptions {
  youtube?: { videoSummary?: VideoSummary; headersByMs?: number }
}

/** What `boot` takes beyond a process's own options: the doors' tokens and seams. Without `door` the host serves none. */
export interface HostBootOptions extends BootOptions {
  door?: HostDoorOptions
}

/**
 * The host process: every workflow under `src/workflows`, the capabilities over HTTP, the retrospective, eval and
 * friction, and, given `door`, the image door (`src/image-door/`) and the YouTube door (`src/youtube-door.ts`) beside
 * the API.
 */
export function hostProcess(config: HostConfig, door?: HostDoorOptions): ProcessDefinition {
  let journal: ReturnType<typeof pgJournalReader> | undefined
  let fleet: ReturnType<typeof hostFleet> | undefined
  let reviewOps: Record<string, HostOperation> = {}
  let imageDoor: ImageDoor | undefined
  let youtubeDoor: YoutubeDoor | undefined
  let runtime: Runtime | undefined
  let open = () => false
  let foreign: AnyWorkflow[] = []
  return {
    name: 'host',
    serviceName: 'agw',
    serveCapabilities: true,
    redeliverUnserved: true,
    friction: { settings: config.friction },
    async workflows({ config: base, env, registry, toolGate, stateDir, logger, readPool, learnings, onClose }) {
      journal = pgJournalReader(readPool, base.schema)
      // The agents overview: its factory reader and quota are shared by `agw agents`, the `overview` workflow and the push.
      fleet = hostFleet({ env, logger, latestOverview: pgLatestOverview(readPool, base.schema) })
      const signals = config.retroSignals ? factorySignals({ env }) : undefined
      // Signals may name only paths this repo tracks; a release is a `git archive` of the commit (see tracked.ts).
      const repoRoot = resolve(import.meta.dir, '../../..')
      let trackedList: Promise<TrackedPaths> | undefined
      const tracked = () =>
        (trackedList ??= listTrackedFiles(repoRoot).catch((error: unknown) => {
          trackedList = undefined // a failed read is retried, never cached
          throw error
        }))
      // The research tool gate's evidence writes: their own pool, so parallel tool calls never queue behind journal reads.
      const ledgerPool = new Pool({
        connectionString: base.pgUrl,
        max: 4,
        application_name: `agw-host:${base.schema}:research-ledger`,
        query_timeout: 30_000,
        statement_timeout: 30_000,
      })
      ledgerPool.on('error', (err) =>
        logger.warn('research ledger pool: idle connection error', { error: err.message }),
      )
      onClose(() => ledgerPool.end())
      // `--auto` of eval.mine reads usage.records (the IU total, past runs' spend) and the gateway /health (eval credit).
      const usageUrl = env.USAGE_PG_URL?.trim()
      const usagePool = usageUrl
        ? new Pool({
            connectionString: usageUrl,
            max: 2,
            application_name: `agw-host:${base.schema}:eval-mine-usage`,
            query_timeout: 30_000,
            statement_timeout: 30_000,
          })
        : undefined
      usagePool?.on('error', (err) => logger.warn('usage pool: idle connection error', { error: err.message }))
      if (usagePool) onClose(() => usagePool.end())
      // Review v4's ledger (`agw review prepare|submit|…`): its own small pool, jobs beside the review clones in the state dir.
      const reviewPool = new Pool({
        connectionString: base.pgUrl,
        max: 2,
        application_name: `agw-host:${base.schema}:review-ledger`,
        query_timeout: 30_000,
        statement_timeout: 30_000,
      })
      reviewPool.on('error', (err) => logger.warn('review ledger pool: idle connection error', { error: err.message }))
      onClose(() => reviewPool.end())
      const quota = fleet.fleet.quota
      const reviewService = createReviewService({
        pool: reviewPool,
        schema: base.schema,
        stateDir,
        git: gitRunner,
        env,
        quota: async (account) => {
          const reading = (await quota.accounts())[account]
          return reading ? { fiveHour: reading.five_hour_pct, sevenDay: reading.seven_day_pct } : null
        },
      })
      reviewOps = reviewOperations(reviewService, logger)
      // The audio process's suites and scorers: `agw eval run|compare` replay its workflows, which it drives.
      const tree = await loadForeignTree(AUDIO_MODULES_DIR, logger)
      foreign = tree.workflows
      const workflows = await createWorkflows(
        {
          registry,
          toolGate,
          logger,
          retro: { journal, learnings, signals, tracked, history: gitTargetHistory({ root: repoRoot }) },
          fleet: { fleet: fleet.fleet },
          research: { ledger: pgToolLedger(ledgerPool, base.schema) },
          costHistory: {
            labelStepCosts: pgLabelStepCosts(readPool, base.schema),
            auto: evalMineAutoPorts({
              journal: readPool,
              schema: base.schema,
              usage: usagePool,
              gatewayUrl: env.AGW_GATEWAY_URL,
            }),
          },
        },
        [...(await hostModules()), ...tree.modules],
      )
      if (!door) return workflows
      imageDoor = createImageDoor({
        options: door,
        secret: base.secret,
        env,
        enhance: (input, io) => registry.call('image.enhance', input, io),
        runtime: () => {
          if (!runtime) throw new Error('the host runtime is not built yet')
          return runtime
        },
        isOpen: () => open(),
        logger,
      })
      youtubeDoor = createYoutubeDoor({
        tokens: door.tokens,
        secret: base.secret,
        videoSummary:
          door.youtube?.videoSummary ?? ((input, context) => registry.call('video.summary', input, context)),
        options: door.youtube,
        runtime: () => {
          if (!runtime) throw new Error('the host runtime is not built yet')
          return runtime
        },
        isOpen: () => open(),
        logger,
      })
      return [...workflows, ...imageDoor.workflows, ...youtubeDoor.workflows]
    },
    routes(process) {
      runtime = process.runtime
      open = process.isOpen
      // The image door answers every other path under `/door` with its 404, so the YouTube door goes first.
      return [youtubeDoor, imageDoor].flatMap((mounted) =>
        mounted ? [(request: Request, url: URL, server: ProcessServer) => mounted.route(request, url, server)] : [],
      )
    },
    foreign: () => foreign,
    reads: () => ({ ...(fleet ? fleetOperations(fleet.fleet) : {}), ...reviewOps }),
    jobs({ runtime, workflows, env, onClose, logger }) {
      // Eval runs reach the runtime before it opens (recovery may resume one); drift scores sampled production runs.
      const evalJobs = wireEval({ runtime, workflows: [...workflows], foreign, env, logger })
      onClose(() => evalJobs.close())
      return {
        start() {
          evalJobs.start()
          const retrospective = workflows.find((entry) => entry.workflow.id === RETRO_WORKFLOW_ID)
          if (!config.retroWeekly || !retrospective || !journal) return
          const schedule = startRetroSchedule({
            runtime,
            retrospective,
            journal,
            workflows: [...servedWorkflows(workflows)]
              .filter(([id]) => id !== RETRO_WORKFLOW_ID)
              .map(([id, { version }]) => ({ id, version })),
            fileSignals: config.retroSignals,
            logger,
          })
          onClose(() => schedule.stop())
        },
      }
    },
  }
}

export function boot(config: HostConfig, options: HostBootOptions = {}): Promise<RunningHost> {
  return bootProcess(hostProcess(config, options.door), config, options)
}
