// The spans of the audio step runner: Effect's `withSpan` through basalt-server's bridge, on the tracer provider the
// process already built (agw owns its SDK, so there is no second exporter). The bridge is tagged unstable: this is the
// one file that imports it (.claude/rules/effect.md). agw's step spans are explicit, never the ambient context, so a
// program's parent is the step the caller named with `inStep`; with nothing installed a program runs with no span.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Attribution, Ctx } from '@agent-workflows/runtime'
import type { TracerProvider } from '@opentelemetry/api'
import { providerTracingLayer } from 'basalt-server/effect/tracing'
import * as Cause from 'effect/Cause'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Tracer from 'effect/Tracer'
import { ClientGone } from './errors.ts'

/** The run step a program works for. */
export type StepRef = Pick<Attribution, 'runId' | 'rootId' | 'step' | 'traceparent'>

/** What the process's own telemetry gives the runner. */
export interface TracingSource {
  provider: TracerProvider
  /** The W3C `traceparent` of the step's span, else of its run's. */
  parentOf: (step: StepRef) => string
  /** Text that leaves the host on a span: secrets out, length capped. */
  redact: (text: string) => string
}

const steps = new AsyncLocalStorage<StepRef>()
let installed: (TracingSource & { layer: ReturnType<typeof providerTracingLayer> }) | null = null

/** Once per process, before it takes work. Returns the undo. */
export function installTracing(source: TracingSource): () => void {
  const tracing = { ...source, layer: providerTracingLayer(source.provider) }
  installed = tracing
  return () => {
    if (installed === tracing) installed = null
  }
}

/** Everything `body` starts, awaited or not, belongs to `step`. */
export const inStep = <T>(step: StepRef, body: () => T): T => steps.run(step, body)

/** The context, its step and effect bodies run in their step. */
const tracedSteps = (inner: Ctx): Ctx => ({
  ...inner,
  step: (id, fn, options) => inner.step(id, (scope) => inStep(scope.attribution, () => fn(scope)), options),
  effect: (id, fn, options) =>
    inner.effect(id, (key, scope) => inStep(scope.attribution, () => fn(key, scope)), options),
})

/** A workflow's `run` whose step bodies run in their step: for one that runs ffmpeg or the poll. */
export const stepsTraced =
  <I, O>(run: (ctx: Ctx, input: I) => O) =>
  (ctx: Ctx, input: I): O =>
    run(tracedSteps(ctx), input)

const externalSpan = (traceparent: string) => {
  const [, traceId = '', spanId = ''] = traceparent.split('-')
  return Tracer.externalSpan({ traceId, spanId, sampled: true })
}

const errorType = (failure: unknown): string => {
  if (typeof failure === 'object' && failure !== null && '_tag' in failure) return String(failure._tag)
  return failure instanceof Error ? failure.name : typeof failure
}

/**
 * What a failed program's span fails with, the program's own outcome beside it. The bridge exports the whole error it
 * ends a span with, causes included: this one carries only the redacted message, so a vendor's body stays on the host.
 */
class SpanFailure<A, E> extends Data.TaggedError('SpanFailure')<{
  readonly message: string
  readonly exit: Exit.Exit<A, E>
}> {}

/** How the program's end shows on its span. A cut is no error, as on agw's own step spans. */
const showOutcome = <A, E>(exit: Exit.Exit<A, E>, redact: TracingSource['redact']) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return Effect.void
  const failure = Cause.squash(exit.cause)
  if (failure instanceof ClientGone) return Effect.annotateCurrentSpan('audio.cancelled', true)
  const message = redact(failure instanceof Error ? failure.message : String(failure))
  return Effect.annotateCurrentSpan('error.type', errorType(failure)).pipe(
    Effect.andThen(Effect.fail(new SpanFailure({ message, exit }))),
  )
}

/**
 * `program` inside a span `name`, a child of the current step's span. Call it where the port starts the program: the
 * step is read at the call.
 */
export function traced<A, E, R>(
  name: string,
  attributes: Record<string, string>,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const tracing = installed
  if (!tracing) return program
  const step = steps.getStore()
  return Effect.exit(program).pipe(
    Effect.tap((exit) => showOutcome(exit, tracing.redact)),
    Effect.withSpan(name, {
      attributes: { ...attributes, ...(step && { 'agw.run.id': step.runId, 'agw.step.id': step.step }) },
      ...(step && { parent: externalSpan(tracing.parentOf(step)) }),
    }),
    Effect.catchTag('SpanFailure', (shown) => Effect.succeed(shown.exit)),
    Effect.flatten,
    Effect.provide(tracing.layer),
  )
}
