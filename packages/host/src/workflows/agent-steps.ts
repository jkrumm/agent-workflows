import { type Ctx, type Json, StepFailed, type StepScope } from '@agent-workflows/runtime'
import type { ToolGate, ToolGrant } from '../tool-gate/index.ts'

/** An agent step whose answer did not match its output schema. */
export const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/**
 * An agent step, tried once more in a new session when its answer was invalid; any other failure, and a second invalid
 * answer, is thrown. The attempts are closures because step ids are literals at the call site
 * (`runtime/test/step-id-literal.test.ts`). The retry sends its directive as the step's `tail`, so it stays behind the
 * learned facts; an attempt that needs tools opens its own grant (`underFreeGrant`).
 */
export async function retryInvalid<T>(first: () => Promise<T>, retry: () => Promise<T>): Promise<T> {
  try {
    return await first()
  } catch (error) {
    if (!isInvalidOutput(error)) throw error
  }
  return retry()
}

/** `done`, or the signal's reason once it aborts; the listener goes with it, and none is added when already aborted. */
async function untilAborted(done: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([done, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** The body `GrantedAgent.tools` runs as its step, with the part of the step's scope it uses. */
export type ToolsBody<E> = (scope: Pick<StepScope, 'addUsage' | 'signal' | 'attribution' | 'arm'>) => Promise<E>

/** An agent step that works under a tool grant. The steps are closures: their ids are literals at the call site. */
export type GrantedAgent<E extends Json, D> = {
  toolGate: Pick<ToolGate, 'open' | 'bindUsage' | 'settle'>
  /** `stepId` is the agent step's id, which the agent's sessions are matched to. */
  grant: Omit<ToolGrant, 'runId'>
  /** Runs the body as the tools step, which books the calls' usage and journals the evidence. */
  tools: (body: ToolsBody<E>) => Promise<E>
  /** What the tools step journals, read once the agent has ended and every call in flight is served. */
  evidence: () => E | Promise<E>
  agent: () => Promise<string>
  /** One re-ask in the same session when `parse` finds no draft (concept §4). */
  reask: () => Promise<string>
  parse: (text: string) => D | null
}

/**
 * Runs an agent step under its tool grant, with the tools step beside it, and closes the grant on every path out. The
 * draft is null when the answer did not parse, even after the re-ask. A failed agent comes back as `failure`, next to
 * the evidence it left, for the caller to throw or to use; a failed tools step is thrown.
 */
export async function runGrantedAgent<E extends Json, D>(
  ctx: Ctx,
  { toolGate, grant, tools: toolsStep, evidence, agent, reask, parse }: GrantedAgent<E, D>,
): Promise<{ draft: D | null; failure: unknown; recorded: E }> {
  const { runId } = ctx
  const { stepId } = grant
  const close = toolGate.open({ runId, ...grant })
  const ended = Promise.withResolvers<void>()
  // The one teardown, from wherever the run leaves first: the agent has ended, so its calls in flight are served
  // (bounded; not on a cancel) and the grant closes, a late call refused. Idempotent: later callers await the same.
  let teardown: Promise<void> | undefined
  const endAgent = (drain = !ctx.signal.aborted) => {
    ended.resolve()
    teardown ??= (drain ? toolGate.settle(runId, stepId) : Promise.resolve()).then(close)
    return teardown
  }
  const bound = Promise.withResolvers<void>()
  // The grant is closed on every path out, the early ones included (the tools step failing before it binds).
  try {
    // The tools step lives as long as the agent's turns: every gate call books its usage here as it is reported, so a
    // cancelled or failed agent keeps its spend (the step records its usage whatever its end).
    const tools = toolsStep(async ({ addUsage, signal, attribution, arm }) => {
      const unbind = toolGate.bindUsage(runId, stepId, addUsage, attribution, arm)
      bound.resolve()
      try {
        await untilAborted(ended.promise, signal)
      } finally {
        // The grant ends before the step does: a late call is refused, and every booked usage is on this step.
        await endAgent(!signal.aborted)
        unbind()
      }
      return evidence()
    })
    tools.catch(() => {}) // awaited below; a rejection before that is not unhandled
    // A replayed tools step never runs its body: the step itself resolves.
    await Promise.race([bound.promise, tools.then(() => {})])

    let draft: D | null = null
    let failure: unknown = null
    try {
      draft = parse(await agent()) ?? parse(await reask())
    } catch (error) {
      failure = error
    } finally {
      await endAgent()
    }
    return { draft, failure, recorded: await tools }
  } finally {
    await endAgent()
  }
}
