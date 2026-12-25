import { redactSecrets } from '@agent-workflows/capabilities'
import type { Logger, Middleware, RunPostArgs, RunPreArgs, StepPostArgs, StepPreArgs } from '@agent-workflows/runtime'
import {
  type Attributes,
  type Context,
  DiagLogLevel,
  diag,
  type Link,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Tracer,
  trace,
} from '@opentelemetry/api'
import { type ExportResult, ExportResultCode } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  type IdGenerator,
  RandomIdGenerator,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { errorMessage } from './db.ts'
import { admissionSpanId, parseTraceparent, traceIdForRun } from './ids.ts'
import type { RunRecord } from './record.ts'
import { resourceAttributes } from './resource.ts'

export type TelemetryOptions = {
  logger: Logger
  /** `service.name`. Default `agw`. */
  serviceName?: string
  /** `service.version`: the deployed sha, so a failure burst ties to a build. Absent: the attribute is left off. */
  version?: string
  /** `host.name`: the machine (`AGW_MACHINE`). Absent: the attribute is left off. */
  machine?: string
  /**
   * Default: OTLP http/protobuf configured only by the standard env (`OTEL_EXPORTER_OTLP_ENDPOINT`,
   * `OTEL_EXPORTER_OTLP_HEADERS`, `…_TRACES_…`); the receiver is deployment config, never code.
   */
  exporter?: SpanExporter
  /** Batch delay. Default 1000 ms. */
  scheduledDelayMillis?: number
  /** Spans buffered before the batch processor drops. Default 2048. */
  maxQueueSize?: number
  /** Upper bound on every flush (signal, crash, exit). Default 5000 ms. */
  flushTimeoutMs?: number
}

type OpenRun = { span: Span; traceId: string }

/** Hands the next span a chosen id (the admission span, a derived root trace); random otherwise. */
class RunIdGenerator implements IdGenerator {
  private readonly random = new RandomIdGenerator()
  nextTraceId: string | null = null
  nextSpanId: string | null = null

  generateTraceId(): string {
    const id = this.nextTraceId ?? this.random.generateTraceId()
    this.nextTraceId = null
    return id
  }

  generateSpanId(): string {
    const id = this.nextSpanId ?? this.random.generateSpanId()
    this.nextSpanId = null
    return id
  }
}

/** Counts every ended span, so a flush can tell exported, failed and dropped apart. */
class SpanCounter implements SpanProcessor {
  ended = 0
  onStart() {}
  onEnd(_span: ReadableSpan) {
    this.ended++
  }
  forceFlush() {
    return Promise.resolve()
  }
  shutdown() {
    return Promise.resolve()
  }
}

/**
 * Wraps the real exporter: a failed export is logged here with its span count, never silent. The batch processor is told
 * the batch is settled: it would report a failure again through `diag`, and one lost batch is one error line.
 */
class LoggingExporter implements SpanExporter {
  exported = 0
  failed = 0
  private readonly inFlight = new Set<Promise<void>>()

  constructor(
    private readonly inner: SpanExporter,
    private readonly logger: Logger,
  ) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    const settled = Promise.withResolvers<void>()
    this.inFlight.add(settled.promise)
    this.inner.export(spans, (result) => {
      this.inFlight.delete(settled.promise)
      settled.resolve()
      if (result.code === ExportResultCode.SUCCESS) this.exported += spans.length
      else {
        this.failed += spans.length
        this.logger.error('telemetry: span export failed', {
          spans: spans.length,
          error: result.error ? errorMessage(result.error) : 'unknown',
        })
      }
      done({ code: ExportResultCode.SUCCESS })
    })
  }

  /** The exports under way now. `BatchSpanProcessor.forceFlush` does not wait for one its timer started. */
  async drained(): Promise<void> {
    await Promise.all(this.inFlight)
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown()
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve()
  }
}

/**
 * OTel's diagnostics logger is process-global (`diag.setLogger`). It is installed once per process and forwards to
 * this sink; each `Telemetry` points the sink at its own logger when constructed and unhooks it at shutdown, so the
 * live instance (one per process is the intended shape) receives the diagnostics, never a stale first one.
 */
let diagSink: Logger | null = null
let diagInstalled = false

function routeDiag(logger: Logger) {
  diagSink = logger
  if (diagInstalled) return
  diagInstalled = true
  const log = (level: 'warn' | 'error') => (message: string) => diagSink?.[level](`telemetry: ${message}`)
  diag.setLogger(
    { error: log('error'), warn: log('warn'), info: () => {}, debug: () => {}, verbose: () => {} },
    { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
  )
}

const MAX_ERROR_ATTRIBUTE = 500
/** Set by `annotateRun` (`true`): the run's failure is an answer, so no span of it is an error span. */
export const ERROR_ANSWER = 'agw.error.answer'
/** Re-deliveries follow within the recovery backoff, long before this many later runs end. */
const MAX_CLOSED_RUNS = 10_000
/** Span text leaves the host: secrets-shaped substrings redacted, length capped. The journal keeps the original. */
export function redactForSpan(text: string): string {
  const out = redactSecrets(text)
  return out.length > MAX_ERROR_ATTRIBUTE ? `${out.slice(0, MAX_ERROR_ATTRIBUTE)}…` : out
}

function remoteParent(traceId: string, spanId: string): Context {
  return trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true })
}

/** `${parentId}/${stepId}/${i}` (the runtime's child id) → the parent's fan-out step id. */
function fanOutStepOf(childId: string, parentId: string): string | null {
  if (!childId.startsWith(`${parentId}/`)) return null
  const rest = childId.slice(parentId.length + 1)
  const cut = rest.lastIndexOf('/')
  return cut > 0 ? rest.slice(0, cut) : null
}

/**
 * One span per run drive, one child span per step, tool calls as span events (S2 verdicts). The middleware hooks
 * do not wrap the bodies, so parents are explicit, never the active context.
 */
export class Telemetry {
  readonly provider: TracerProvider
  private readonly tracer: Tracer
  private readonly ids = new RunIdGenerator()
  private readonly counter = new SpanCounter()
  private readonly exporter: LoggingExporter
  private readonly logger: Logger
  private readonly flushTimeoutMs: number
  private readonly runs = new Map<string, OpenRun>()
  private readonly steps = new Map<string, Span>()
  private readonly pending = new Map<string, Attributes>()
  /** Runs whose span this process already ended: a re-delivered `runPost` must not open a second one. Bounded. */
  private readonly closedRuns = new Set<string>()
  /** Open runs annotated {@link ERROR_ANSWER}. A new step attempt starts over. */
  private readonly answered = new Set<string>()
  private reportedLoss = 0
  private closed: Promise<void> | null = null

  constructor(options: TelemetryOptions) {
    this.logger = options.logger
    this.flushTimeoutMs = options.flushTimeoutMs ?? 5000
    routeDiag(this.logger)
    this.exporter = new LoggingExporter(options.exporter ?? new OTLPTraceExporter(), this.logger)
    this.provider = new TracerProvider({
      resource: resourceFromAttributes(
        resourceAttributes({
          serviceName: options.serviceName ?? 'agw',
          version: options.version,
          machine: options.machine,
        }),
      ),
      idGenerator: this.ids,
      spanProcessors: [
        this.counter,
        new BatchSpanProcessor({
          exporter: this.exporter,
          scheduledDelayMillis: options.scheduledDelayMillis ?? 1000,
          maxQueueSize: options.maxQueueSize ?? 2048,
        }),
      ],
    })
    this.tracer = this.provider.getTracer('agw.middleware', '0.0.0')
  }

  middleware(): Middleware {
    return {
      name: 'telemetry',
      runPre: (args) => this.openRun(args),
      stepPre: (args) => this.openStep(args),
      toolPre: (event) => this.toolEvent('pre', event),
      toolPost: (event) => this.toolEvent('post', event),
      stepPost: (args) => this.closeStep(args),
      runPost: (args) => this.closeRun(args),
    }
  }

  /** Attributes for a run's span; held until the span opens when it is not open yet. */
  annotateRun(runId: string, attributes: Attributes) {
    if (this.closedRuns.has(runId)) return
    if (attributes[ERROR_ANSWER] === true) this.answered.add(runId)
    const open = this.runs.get(runId)
    if (open) open.span.setAttributes(attributes)
    else this.pending.set(runId, { ...this.pending.get(runId), ...attributes })
  }

  /** The record's run-level facts onto the run span. */
  recordRun(record: RunRecord) {
    this.annotateRun(record.runId, {
      'agw.run.wall_ms': record.wallMs ?? undefined,
      'agw.tokens.input': record.tokens.input,
      'agw.tokens.output': record.tokens.output,
      'agw.tokens.cache_read': record.tokens.cacheRead,
      'agw.tokens.cache_write': record.tokens.cacheWrite,
      'agw.tokens.reasoning': record.tokens.reasoning,
      'agw.cost.usd': record.cost ?? undefined,
      'agw.cost.unpriced_calls': record.unpricedCalls,
      'agw.tool_calls': record.toolCalls,
      'agw.friction.tool_errors': record.friction?.toolErrors,
      'agw.friction.repeat_tool_calls': record.friction?.repeatToolCalls,
      'agw.friction.nudges': record.friction?.nudges,
      'agw.friction.nudges_missed': record.friction?.nudgesMissed,
      // Present (true) only while the counts may be short; the daily job recounts and the record is not reopened.
      'agw.friction.incomplete': record.friction?.incomplete ? true : undefined,
      'agw.friction.schema_reasks': record.friction?.schemaReasks,
      'agw.friction.over_budget': record.friction?.overBudget,
    })
  }

  /**
   * The span of one HTTP request: kind SERVER, named by method and route template, a child of the caller's span when
   * `traceparent` parses, else a root. `route` must be a bounded name, never a path with ids in it. A status of 500 or
   * more makes it an error span, unless {@link ERROR_ANSWER} was set on it; a 4xx is the caller's and leaves the status
   * unset. `setAttributes` is for what the operation measured of itself, before `end`.
   */
  serverSpan(input: { method: string; route: string; traceparent: string | null }): {
    setAttributes: (attributes: Attributes) => void
    end: (status: number) => void
  } {
    const caller = parseTraceparent(input.traceparent)
    const span = this.tracer.startSpan(
      `${input.method} ${input.route}`,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': input.method, 'http.route': input.route } },
      caller ? remoteParent(caller.traceId, caller.spanId) : ROOT_CONTEXT,
    )
    let answered = false
    return {
      setAttributes: (attributes) => {
        if (attributes[ERROR_ANSWER] === true) answered = true
        span.setAttributes(attributes)
      },
      end: (status) => {
        span.setAttribute('http.response.status_code', status)
        if (status >= 500 && !answered) {
          span.setAttribute('error.type', String(status))
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
        span.end()
      },
    }
  }

  /** W3C `traceparent` of a running step's span (or the run's), for an outbound call such as the OpenCode host. */
  traceparent(runId: string, stepId?: string): string | null {
    const span = stepId ? this.steps.get(`${runId}:${stepId}`) : this.runs.get(runId)?.span
    if (!span) return null
    const { traceId, spanId } = span.spanContext()
    return `00-${traceId}-${spanId}-01`
  }

  /** Flushes, bounded; logs a timeout and any span lost since the last report (queue full or failed export). */
  async flush(): Promise<boolean> {
    const ended = this.counter.ended
    let timer: ReturnType<typeof setTimeout> | undefined
    const flushed = this.provider.forceFlush().then(
      () => true,
      (err: unknown) => {
        this.logger.error('telemetry: flush failed', { error: errorMessage(err) })
        return false
      },
    )
    const ok = await Promise.race([
      // forceFlush does not wait for an export the batch timer already started.
      flushed.then((done) => this.exporter.drained().then(() => done)),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.flushTimeoutMs)
        timer.unref()
      }),
    ])
    clearTimeout(timer)
    const lost = ended - this.exporter.exported - this.exporter.failed - this.reportedLoss
    if (!ok) this.logger.error('telemetry: flush did not finish in time', { timeoutMs: this.flushTimeoutMs })
    else if (lost > 0) {
      this.reportedLoss += lost
      this.logger.error('telemetry: spans dropped before export', { dropped: lost })
    }
    return ok
  }

  /**
   * Ends every open span as `agw.suspended` (the run continues in the next process, which opens a linked span),
   * flushes and shuts the provider down, bounded. Idempotent.
   */
  shutdown(): Promise<void> {
    this.closed ??= (async () => {
      const now = new Date()
      for (const span of this.steps.values()) span.setAttribute('agw.suspended', true).end(now)
      for (const { span } of this.runs.values()) span.setAttribute('agw.suspended', true).end(now)
      this.steps.clear()
      this.runs.clear()
      await this.flush()
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.provider.shutdown().catch((err: unknown) => {
          this.logger.error('telemetry: shutdown failed', { error: errorMessage(err) })
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.flushTimeoutMs)
          timer.unref()
        }),
      ])
      clearTimeout(timer)
      if (diagSink === this.logger) diagSink = null
    })()
    return this.closed
  }

  private openRun(args: RunPreArgs) {
    const traceId = traceIdForRun(args)
    let parent = ROOT_CONTEXT
    if (args.parentId) {
      const fanOut = fanOutStepOf(args.runId, args.parentId)
      const step = fanOut ? this.steps.get(`${args.parentId}:${fanOut}`) : undefined
      parent = step ? trace.setSpan(ROOT_CONTEXT, step) : remoteParent(traceId, admissionSpanId(args.parentId))
    } else {
      const caller = parseTraceparent(args.traceparent)
      if (caller) parent = remoteParent(caller.traceId, caller.spanId)
      else this.ids.nextTraceId = traceId
    }
    const links: Link[] = []
    if (args.resume) {
      links.push({
        context: { traceId, spanId: admissionSpanId(args.runId), traceFlags: TraceFlags.SAMPLED },
        attributes: { 'agw.link': 'admission' },
      })
    } else this.ids.nextSpanId = admissionSpanId(args.runId)
    const span = this.tracer.startSpan(
      `agw.run ${args.workflowId}`,
      {
        kind: SpanKind.INTERNAL,
        links,
        attributes: {
          'agw.workflow.id': args.workflowId,
          'agw.workflow.version': args.version,
          'agw.run.id': args.runId,
          'agw.run.root_id': args.rootId,
          'agw.run.parent_id': args.parentId ?? undefined,
          'agw.run.resumed': args.resume,
          'agw.purpose': args.purpose,
          ...this.pending.get(args.runId),
        },
      },
      parent,
    )
    this.ids.nextTraceId = null
    this.ids.nextSpanId = null
    this.pending.delete(args.runId)
    this.runs.get(args.runId)?.span.setAttribute('agw.superseded', true).end()
    this.runs.set(args.runId, { span, traceId })
  }

  private closeRun(args: RunPostArgs) {
    if (this.closedRuns.has(args.runId)) return
    let open = this.runs.get(args.runId)
    if (!open) {
      // No span open here: runPost re-delivered by another process, a run cancelled while pending, or one refused
      // before this hook's runPre. A short span carries the outcome.
      const traceId = traceIdForRun(args)
      const span = this.tracer.startSpan(
        `agw.run ${args.workflowId}`,
        {
          kind: SpanKind.INTERNAL,
          startTime: args.finishedAt,
          links: [{ context: { traceId, spanId: admissionSpanId(args.runId), traceFlags: TraceFlags.SAMPLED } }],
          attributes: {
            'agw.workflow.id': args.workflowId,
            'agw.workflow.version': args.version,
            'agw.run.id': args.runId,
            'agw.run.root_id': args.rootId,
            'agw.run.parent_id': args.parentId ?? undefined,
            'agw.run.outcome_only': true,
            'agw.purpose': args.purpose,
          },
        },
        args.parentId ? remoteParent(traceId, admissionSpanId(args.parentId)) : this.callerOrRoot(args, traceId),
      )
      this.ids.nextTraceId = null
      open = { span, traceId }
    }
    this.endLeftoverSteps(args)
    const { span } = open
    span.setAttributes({ ...this.pending.get(args.runId), 'agw.run.status': args.status })
    this.setError(span, args)
    span.end(args.finishedAt)
    this.answered.delete(args.runId)
    this.pending.delete(args.runId)
    this.runs.delete(args.runId)
    this.closedRuns.add(args.runId)
    if (this.closedRuns.size > MAX_CLOSED_RUNS) {
      const oldest = this.closedRuns.values().next().value
      if (oldest !== undefined) this.closedRuns.delete(oldest)
    }
  }

  /**
   * Steps the runtime ended without `stepPost` (a cancel cleanup ended them first, or an infra error left the run):
   * ended with the run, as `cancelled` or as an error, never as `agw.suspended` (the run did not move on).
   */
  private endLeftoverSteps(args: RunPostArgs) {
    const prefix = `${args.runId}:`
    for (const [key, span] of this.steps) {
      if (!key.startsWith(prefix)) continue
      this.steps.delete(key)
      if (args.status === 'cancelled') span.setAttribute('agw.step.status', 'cancelled')
      else {
        span.setAttribute('agw.step.status', 'error')
        span.setAttribute('error.type', 'step_without_post')
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'step ended without stepPost' })
      }
      span.end(args.finishedAt)
    }
  }

  private callerOrRoot(args: RunPostArgs, traceId: string): Context {
    const caller = parseTraceparent(args.traceparent)
    if (caller) return remoteParent(caller.traceId, caller.spanId)
    this.ids.nextTraceId = traceId
    return ROOT_CONTEXT
  }

  private openStep(args: StepPreArgs) {
    this.answered.delete(args.runId)
    const run = this.runs.get(args.runId)
    if (!run) {
      this.logger.warn('telemetry: step without an open run span', { runId: args.runId, stepId: args.stepId })
      return
    }
    const span = this.tracer.startSpan(
      `agw.step ${args.stepId}`,
      {
        kind: SpanKind.INTERNAL,
        startTime: args.startedAt,
        attributes: {
          'agw.workflow.id': args.workflowId,
          'agw.run.id': args.runId,
          'agw.step.id': args.stepId,
          'agw.step.kind': args.kind,
          'agw.step.attempt': args.attempt,
          'agw.step.replay': args.replay,
        },
      },
      trace.setSpan(ROOT_CONTEXT, run.span),
    )
    this.steps.set(`${args.runId}:${args.stepId}`, span)
  }

  private toolEvent(
    phase: 'pre' | 'post',
    event: { runId: string; stepId: string; callId: string; tool: string; error?: string },
  ) {
    this.steps.get(`${event.runId}:${event.stepId}`)?.addEvent(`tool.${phase}`, {
      'agw.tool.name': event.tool,
      'agw.tool.call_id': event.callId,
      'agw.tool.error': event.error === undefined ? undefined : redactForSpan(event.error),
    })
  }

  private closeStep(args: StepPostArgs) {
    const key = `${args.runId}:${args.stepId}`
    const span = this.steps.get(key)
    if (!span) return
    this.steps.delete(key)
    const { usage } = args
    const models = Object.keys(usage.byModel)
    span.setAttributes({
      'agw.step.attempt': args.attempt,
      'agw.step.status': args.status,
      'agw.tokens.input': usage.tokens.input,
      'agw.tokens.output': usage.tokens.output,
      'agw.tokens.cache_read': usage.tokens.cacheRead,
      'agw.tokens.cache_write': usage.tokens.cacheWrite,
      'agw.tokens.reasoning': usage.tokens.reasoning,
      'agw.cost.usd': usage.cost ?? undefined,
      'agw.cost.unpriced_calls': usage.unpricedCalls,
      'agw.tool_calls': usage.toolCalls,
      'gen_ai.request.model': models.length === 1 ? models[0] : undefined,
    })
    const sessionId = (args.handle as { sessionId?: unknown } | null)?.sessionId
    if (typeof sessionId === 'string') span.setAttribute('opencode.session.id', sessionId)
    if (this.answered.has(args.runId)) span.setAttribute(ERROR_ANSWER, true)
    this.setError(span, args)
    span.end(args.finishedAt)
  }

  /**
   * A run's or step's failure on its span. A failure that is the answer (`agw.error.answer`: the source said no) keeps
   * its kind and message and stays no error span.
   */
  private setError(
    span: Span,
    args: { runId: string; status: string; error?: { kind: string; message: string } | null },
  ) {
    if (!args.error) return
    span.setAttributes({ 'agw.error.kind': args.error.kind, 'agw.error.message': redactForSpan(args.error.message) })
    if (args.status !== 'failed' || this.answered.has(args.runId)) return
    span.setAttribute('error.type', args.error.kind)
    span.setStatus({ code: SpanStatusCode.ERROR, message: args.error.kind })
  }
}
