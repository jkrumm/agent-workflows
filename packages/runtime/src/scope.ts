import { z } from 'zod'
import {
  Cancelled,
  type ErrorKind,
  errorKind,
  errorMessage,
  InfraError,
  Shutdown,
  StepFailed,
  StepTimeout,
  ToolRefused,
  WorkflowError,
} from './errors.ts'
import type { AgentHandleState, Fence, Journal, RunRow, StepRow } from './journal.ts'
import { type Json, jsonViolation } from './json.ts'
import { checkVerdict } from './score.ts'
import { hasReports, UsageTotals } from './usage.ts'
import type {
  AgentHost,
  AgentSpec,
  AnyWorkflow,
  Attribution,
  ContinueOptions,
  Ctx,
  JudgeCaller,
  RetryPolicy,
  StepInfo,
  StepKind,
  StepLiveArgs,
  StepOptions,
  StepPostArgs,
  StepPreArgs,
  StepScope,
  ToolEvent,
  Usage,
  Verdict,
  Widen,
  Workflow,
} from './types.ts'

/** The token figure a spend cap counts (`runawayCap` does the same at `stepPost`). */
const tokenSum = (t: { input: number; output: number; cacheRead: number; reasoning: number }) =>
  t.input + t.output + t.cacheRead + t.reasoning

export const DEFAULT_AGENT_IDLE_MS = 5 * 60_000

/** How long a shutdown waits for an aborted step body to finish booking before it writes the step's usage. */
const SHUTDOWN_BOOK_MS = 10_000

/** A hook refused: wrapped, so a hook that throws `undefined` still refuses. */
export type Refusal = { refused: unknown }

/** What a run scope needs from the runtime; keeps the step machinery free of lifecycle state. */
export type ScopeHost = {
  journal: Journal
  host: AgentHost | null
  /** `RuntimeOptions.stepTraceparent`, or null. */
  stepTraceparent: ((runId: string, stepId: string) => string | undefined) | null
  /** The task message an agent step sends: `RuntimeOptions.agentPrompt`, never throwing. */
  agentPrompt(args: { agent: string; prompt: string }): Promise<string>
  /** `{ refused }` with whatever a hook threw (the step then fails as `middleware`), or null. */
  stepPre(args: StepPreArgs): Promise<Refusal | null>
  /** How long a resumed effect waits, measured from its last start, before running its body again. */
  bodyGraceMs: number
  stepPost(args: StepPostArgs): Promise<void>
  /** `{ refused }` when a `toolPre` hook threw (the step then fails), else null. */
  tool(phase: 'pre' | 'post', event: ToolEvent): Promise<Refusal | null>
  /** Period of the `stepLive` timer; null: no timer. */
  liveCheckMs: number | null
  /** `{ refused }` when a `stepLive` hook threw (the step then fails), else null. */
  stepLive(args: StepLiveArgs): Promise<Refusal | null>
  runChild(parent: RunScope, childId: string, workflow: AnyWorkflow, input: unknown): Promise<Json | null>
  logError(message: string, meta: Record<string, unknown>): void
  /** The capability caller a scorer gets as `judge` (only with `judgeInline` on the inline gate); null: none. */
  judge: JudgeCaller | null
}

/** How an agent step gets its session: a new one (`ctx.agent`) or a follow-up turn of an earlier one (`ctx.continue`). */
type Opener = {
  open(scope: StepScope, prompt: string): Promise<Json>
  /** A follow-up turn's text goes as is: the session already holds the first prompt and what the hook added to it. */
  hook: boolean
}

/**
 * Who asked agw for the run tree, for the gateway's `lane_detail.origin`. Every child run (a fan-out child, a parented
 * start) copies `runs.caller` from its parent, so a run's own caller is the root's. A run no door admitted was started in the host
 * itself: the eval harness (`eval`, `drift`) or the host's own jobs. The rule of `callerOf` in
 * `packages/middleware/src/usage.ts`, copied because the runtime may not import middleware.
 */
const originOf = (run: Pick<RunRow, 'caller' | 'purpose'>): string =>
  run.caller ?? (run.purpose === 'eval' || run.purpose === 'drift' ? 'eval' : 'host')

/** One drive of one run in this process: its abort controller, the infra latch and the step-id set. */
export class RunScope {
  readonly controller = new AbortController()
  readonly signal: AbortSignal
  /** Set by the first journal failure; from then on every ctx call rethrows it and nothing is marked failed. */
  infra: InfraError | null = null
  /**
   * Step bodies still running in this run tree, including ones the race abandoned after an abort. The lease is
   * held until they settle (bounded by the body grace), so no other process re-runs them concurrently.
   */
  readonly inflight: Set<Promise<unknown>>
  private readonly seen = new Set<string>()
  /** Fails the running attempt of a step from outside its body (a refusing `toolPre`). */
  private readonly refusers = new Map<string, (reason: WorkflowError) => void>()
  /** Where an agent host's in-step usage snapshot goes, by running step: it feeds the `stepLive` hooks. */
  private readonly liveSinks = new Map<string, (usage: Usage) => void>()
  /** The latest body of each running step, for `handOff`. */
  private readonly bodies = new Map<string, Promise<unknown>>()
  /** The agent handle each running step last used, for `stepPost`. */
  private readonly handles = new Map<string, Json>()
  /** Agent steps called in this drive, for `ctx.continue`: the spec by step id, and the step of each object output. */
  private readonly agentSpecs = new Map<string, AgentSpec<z.ZodType>>()
  private readonly agentOutputs = new WeakMap<object, string>()

  constructor(
    readonly rt: ScopeHost,
    /** Refreshed when the run starts (`started_at`), so post hooks see the real start. */
    public run: RunRow,
    readonly workflow: AnyWorkflow,
    readonly fence: Fence,
    parent: RunScope | null,
    inflight: Set<Promise<unknown>> = new Set(),
  ) {
    this.signal = parent ? AbortSignal.any([parent.signal, this.controller.signal]) : this.controller.signal
    this.inflight = parent ? parent.inflight : inflight
  }

  ctx(): Ctx {
    return {
      runId: this.run.id,
      workflowId: this.workflow.id,
      ...(this.run.arm ? { arm: this.run.arm } : {}),
      signal: this.signal,
      step: (id, fn, options) => this.journaled(id, 'code', options ?? {}, (scope) => fn(scope)),
      effect: (id, fn, options) =>
        this.journaled(id, 'effect', options ?? {}, async (scope) => {
          // An outside effect only starts while this process still holds the run.
          await this.j(() => this.rt.journal.assertLease(this.fence))
          scope.signal.throwIfAborted()
          return fn(scope.key, scope)
        }),
      agent: (id, spec) => this.agent(id, spec),
      score: (id, value) => this.score(id, value),
      continue: (id, from, prompt, options) => this.continueAgent(id, from, prompt, options),
      param: (name, fallback) => this.param(name, fallback),
      workflow: (id, workflow, inputs, options) => this.fanOut(id, workflow, inputs, options?.concurrency),
    }
  }

  /** `ctx.param`: the arm's value when it has the fallback's JSON type, the fallback when the arm has none. */
  private param<T extends Json>(name: string, fallback: T): Widen<T> {
    const params = this.run.arm?.params
    if (!params || !Object.hasOwn(params, name)) return fallback as Widen<T>
    const value = params[name] as Json
    if (jsonType(value) !== jsonType(fallback)) {
      throw new WorkflowError(
        'invalid_input',
        `arm param "${name}" must be ${jsonType(fallback)} (the default's type), got ${jsonType(value)}`,
      )
    }
    return value as Widen<T>
  }

  /** Journal calls go through here so a failure latches `infra`. */
  async j<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (err) {
      if (err instanceof InfraError) this.infra ??= err
      throw err
    }
  }

  private guard() {
    if (this.infra) throw this.infra
    if (this.signal.aborted) throw this.signal.reason
  }

  private async journaled<T extends Json>(
    stepId: string,
    kind: StepKind,
    options: StepOptions,
    body: (scope: StepScope, row: StepRow | null) => T | Promise<T>,
  ): Promise<T> {
    this.guard()
    if (this.seen.has(stepId)) {
      throw new WorkflowError('duplicate_step', `step id "${stepId}" is used twice in run ${this.run.id}`)
    }
    this.seen.add(stepId)
    const { journal } = this.rt
    const runId = this.run.id
    const row = await this.j(() => journal.getStep(runId, stepId))
    if (row?.status === 'done') return row.output as T
    if (row?.status === 'failed') throw new StepFailed(stepId, row.error_kind ?? 'error', row.error ?? '')
    if (row?.status === 'cancelled') throw new Cancelled(runId)
    if (kind === 'effect' && row?.status === 'running' && row.attempt_age_ms < this.rt.bodyGraceMs) {
      // Another process may still be inside this effect (its lease was lost mid-body): wait out the grace.
      await this.sleep(this.rt.bodyGraceMs - row.attempt_age_ms)
    }
    this.guard()

    let attempt = (row?.attempts ?? 0) + 1
    const info = {
      runId,
      workflowId: this.workflow.id,
      version: this.workflow.version,
      stepId,
      kind,
      attempt,
      startedAt: new Date(),
    }
    const refusal = await this.rt.stepPre({ ...info, status: 'running', replay: row !== null })
    await this.j(() => journal.stepRunning(runId, stepId, kind, this.fence))

    const usage = new UsageTotals(row?.booked)
    const policy = retryPolicy(options.retry)
    let outcome: { ok: true; value: T } | { ok: false; error: unknown }
    if (refusal) {
      const message = refusal.refused === undefined ? 'stepPre refused' : errorMessage(refusal.refused)
      outcome = { ok: false, error: new WorkflowError('middleware', message, { cause: refusal.refused }) }
      // Refused on resume: the booked part is not the whole spend of a session that is never re-attached.
      if (row?.booked && kind === 'agent' && row.handle?.prompted) usage.add(UNKNOWN_SPEND)
    } else {
      for (let tries = 1; ; tries++) {
        outcome = await this.attempt(
          { ...info, attempt },
          options.idleTimeoutMs ?? null,
          usage,
          (scope) => body(scope, row),
          Boolean(row?.booked),
        )
        if (outcome.ok) break
        if (outcome.error instanceof Shutdown) await this.handOff(stepId, usage)
        if (this.infra) throw this.infra
        if (outcome.error instanceof InfraError) throw outcome.error
        if (outcome.error instanceof Cancelled || outcome.error instanceof ToolRefused || tries >= policy.attempts) {
          break
        }
        try {
          await this.sleep(backoffMs(policy, tries))
        } catch (err) {
          if (err instanceof Shutdown) await this.handOff(stepId, usage)
          if (err instanceof InfraError) throw err
          outcome = { ok: false, error: err }
          break
        }
        attempt++
        await this.j(() => journal.stepRunning(runId, stepId, kind, this.fence))
      }
    }

    const cancelled = !outcome.ok && outcome.error instanceof Cancelled
    const error = outcome.ok ? null : { kind: errorKind(outcome.error), message: errorMessage(outcome.error) }
    const status = outcome.ok ? 'done' : cancelled ? 'cancelled' : 'failed'
    const output = outcome.ok ? outcome.value : null
    const recorded = await this.j(() =>
      journal.finishStep(runId, stepId, this.fence, {
        status,
        output,
        error,
        usage: usage.snapshot(),
        model: usage.model(),
      }),
    )
    // Not recorded: a cancel cleanup ended the step first; its outcome stands.
    if (!recorded) throw new Cancelled(runId)
    const handle = this.handles.get(stepId) ?? null
    this.handles.delete(stepId)
    await this.rt.stepPost({
      ...info,
      attempt,
      status,
      finishedAt: new Date(),
      usage: usage.snapshot(),
      handle,
      output,
      error,
    })
    if (outcome.ok) return outcome.value
    if (cancelled) throw outcome.error
    throw new StepFailed(stepId, error?.kind ?? 'error', error?.message ?? '')
  }

  /**
   * A shutdown leaves the step running: what it booked is written for the resumed step to start from. The aborted
   * body is waited for first (bounded), since a tool call it cuts off may still report its spend. An open agent
   * session's spend is not in it: the re-attach reports the whole session.
   */
  private async handOff(stepId: string, usage: UsageTotals) {
    const body = this.bodies.get(stepId)
    if (body) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const bound = new Promise((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_BOOK_MS)
      })
      await Promise.race([Promise.allSettled([body]), bound])
      clearTimeout(timer)
    }
    const booked = usage.snapshot()
    if (!hasReports(booked)) return
    await this.j(() => this.rt.journal.bookStep(this.run.id, stepId, this.fence, booked, usage.model()))
  }

  /**
   * One execution of the body, raced against cancel, lease loss, shutdown and the idle timer. While it runs the
   * `stepLive` hooks see it on a timer and on every usage snapshot of the host, so a cap reaches a step that never
   * calls a tool.
   */
  private async attempt<T extends Json>(
    info: StepInfo,
    idleMs: number | null,
    usage: UsageTotals,
    body: (scope: StepScope) => T | Promise<T>,
    booked = false,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    const { stepId, attempt } = info
    const idle = new AbortController()
    const refuse = new AbortController()
    const signal = AbortSignal.any([this.signal, idle.signal, refuse.signal])
    this.refusers.set(stepId, (reason) => refuse.abort(reason))
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    const progress = () => {
      if (idleMs === null || signal.aborted || finished) return
      clearTimeout(timer)
      timer = setTimeout(() => idle.abort(new StepTimeout(stepId, idleMs)), idleMs)
    }
    progress()
    const addUsage = (u: Usage) => usage.add(u)
    // The live session's latest cumulative snapshot; the reports of earlier attempts are already in `usage`.
    let live: Usage | null = null
    let checking = false
    const checkLive = async () => {
      if (checking || signal.aborted || finished) return
      checking = true
      try {
        const spent = usage.snapshot()
        const refusal = await this.rt.stepLive({
          ...info,
          status: 'running',
          spent: {
            cost: (spent.cost ?? 0) + (live?.cost ?? 0),
            tokens: tokenSum(spent.tokens) + (live ? tokenSum(live.tokens) : 0),
          },
        })
        if (refusal && !signal.aborted && !finished) refuse.abort(new ToolRefused(refusal.refused, 'stepLive'))
      } finally {
        checking = false
      }
    }
    const liveMs = this.rt.liveCheckMs
    const liveTimer = liveMs === null ? undefined : setInterval(() => void checkLive(), liveMs)
    this.liveSinks.set(stepId, (snapshot) => {
      live = snapshot
      void checkLive()
    })
    const attribution = this.attribution(stepId)
    const arm = this.run.arm ? { arm: this.run.arm } : {}
    const scope: StepScope = {
      key: `${this.run.id}:${stepId}`,
      attempt,
      signal,
      addUsage,
      attribution,
      ...arm,
      ...(booked ? { booked } : {}),
      callContext: { signal, addUsage, attribution, ...arm },
      progress,
    }
    try {
      // The awaits before this point (stepPre, the journal) may have outlived a cancel: never start a body then.
      signal.throwIfAborted()
      const running = Promise.resolve().then(() => body(scope))
      this.inflight.add(running)
      this.bodies.set(stepId, running)
      const settle = () => this.inflight.delete(running)
      running.then(settle, settle)
      const value = await raceAbort(running, signal)
      const violation = jsonViolation(value)
      if (violation) return { ok: false, error: new WorkflowError('non_json_output', `step "${stepId}": ${violation}`) }
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error }
    } finally {
      finished = true
      clearTimeout(timer)
      clearInterval(liveTimer)
      this.refusers.delete(stepId)
      this.liveSinks.delete(stepId)
    }
  }

  /**
   * The step's attribution, from the run row: absent project, workspace and trace stay absent. The step span's
   * traceparent wins over the run's stored one (the caller's), because that span already descends from it.
   */
  private attribution(stepId: string): Attribution {
    const run = this.run
    const traceparent = this.rt.stepTraceparent?.(run.id, stepId) ?? run.traceparent
    return {
      runId: run.id,
      rootId: run.root_id,
      workflow: this.workflow.id,
      step: stepId,
      purpose: run.purpose,
      origin: originOf(run),
      ...(run.project ? { project: run.project } : {}),
      ...(run.workspace ? { workspace: run.workspace } : {}),
      ...(traceparent ? { traceparent } : {}),
    }
  }

  private agent<S extends z.ZodType>(stepId: string, spec: AgentSpec<S>): Promise<z.output<S>> {
    return this.agentStep(stepId, spec, {
      hook: true,
      open: (scope, prompt) => {
        const host = this.rt.host
        if (!host) throw new WorkflowError('error', 'no AgentHost configured for agent steps')
        return host.open({
          runId: this.run.id,
          stepId,
          key: scope.key,
          agent: spec.agent,
          prompt,
          options: spec.options,
          ...(spec.output ? outputSchema(spec.output) : {}),
          attribution: scope.attribution,
          ...(scope.arm ? { arm: scope.arm } : {}),
          signal: scope.signal,
        })
      },
    })
  }

  /**
   * The inline gate: the workflow's scorer on `value`, journaled as a code step (a resume returns the recorded
   * verdict). The verdict also lands on the run (`scores.gates`), written inside the step so a crash re-writes it.
   */
  private score(stepId: string, value: Json): Promise<Verdict> {
    const runId = this.run.id
    return this.journaled(stepId, 'code', {}, async (scope) => {
      const scorer = this.workflow.scorer
      if (!scorer) throw new WorkflowError('error', `ctx.score: workflow ${this.workflow.id} has no scorer`)
      const judge = this.rt.judge
      const raw = await scorer.score(this.run.input, value, {
        source: 'inline',
        signal: scope.signal,
        ...(scorer.judgeInline && judge
          ? {
              judge: (capability: string, input: Json) =>
                judge(capability, input, {
                  signal: scope.signal,
                  addUsage: scope.addUsage,
                  attribution: scope.attribution,
                  source: 'inline',
                  runId: this.run.id,
                  scorer: scorer.version,
                }),
            }
          : {}),
      })
      const verdict = checkVerdict(raw, `inline score "${stepId}"`)
      await this.j(() => this.rt.journal.recordGate(runId, stepId, verdict, this.fence))
      return verdict
    })
  }

  /** A follow-up turn in the session of an earlier agent step (concept §3: score → nudge). */
  private continueAgent<S extends z.ZodType>(
    stepId: string,
    from: Json,
    prompt: string,
    options: ContinueOptions<S> = {},
  ): Promise<z.output<S>> {
    let parentId: string
    try {
      parentId = this.agentStepOf(from)
    } catch (error) {
      return Promise.reject(error)
    }
    const parent = this.agentSpecs.get(parentId)
    const fail = (message: string) =>
      Promise.reject(new WorkflowError('error', `continue step "${stepId}": ${message}`))
    if (!parent) return fail(`"${parentId}" is not an agent step called earlier in this run`)
    if (!prompt.trim()) return fail('the prompt is empty')
    const spec = {
      agent: parent.agent,
      prompt,
      output: (options.output ?? parent.output) as S | undefined,
      retry: options.retry,
      idleTimeoutMs: options.idleTimeoutMs,
    }
    return this.agentStep(stepId, spec, {
      hook: false,
      open: async (scope) => {
        const host = this.rt.host
        if (!host) throw new WorkflowError('error', 'no AgentHost configured for agent steps')
        if (!host.followUp)
          throw new WorkflowError('error', 'the AgentHost has no followUp: ctx.continue is unsupported')
        const row = await this.j(() => this.rt.journal.getStep(this.run.id, parentId))
        if (row?.status !== 'done' || !row.handle) {
          throw new WorkflowError('error', `continue step "${stepId}": step "${parentId}" holds no finished session`)
        }
        return host.followUp(row.handle.handle, {
          runId: this.run.id,
          stepId,
          key: scope.key,
          attempt: scope.attempt,
          attribution: scope.attribution,
          ...(spec.output ? outputSchema(spec.output) : {}),
        })
      },
    })
  }

  /** `from` of `ctx.continue`: a step id, or an output an agent step of this drive returned. */
  private agentStepOf(from: Json): string {
    if (typeof from === 'string') return from
    const stepId = from !== null && typeof from === 'object' ? this.agentOutputs.get(from) : undefined
    if (stepId === undefined) {
      throw new WorkflowError('error', 'ctx.continue: `from` is neither a step id nor an agent step output')
    }
    return stepId
  }

  private agentStep<S extends z.ZodType>(stepId: string, spec: AgentSpec<S>, opener: Opener): Promise<z.output<S>> {
    // A duplicate id is refused by `journaled`; its spec must not replace the accepted step's.
    if (!this.seen.has(stepId)) this.agentSpecs.set(stepId, spec)
    return this.agentJournaled(stepId, spec, opener).then((value) => {
      if (value !== null && typeof value === 'object') this.agentOutputs.set(value, stepId)
      return value
    })
  }

  private agentJournaled<S extends z.ZodType>(
    stepId: string,
    spec: AgentSpec<S>,
    opener: Opener,
  ): Promise<z.output<S>> {
    const host = this.rt.host
    const { journal } = this.rt
    const runId = this.run.id
    let state: AgentHandleState | null = null
    /** The journal still holds a handle this step no longer uses (a failed attempt's session). */
    let staleHandle = false
    /** The journal write that clears a forgotten handle; the next attempt waits for it. */
    let clearing: Promise<void> = Promise.resolve()
    let loaded = false
    const idleMs = spec.idleTimeoutMs === undefined ? DEFAULT_AGENT_IDLE_MS : spec.idleTimeoutMs
    return this.journaled(stepId, 'agent', { retry: spec.retry, idleTimeoutMs: idleMs }, async (scope, row) => {
      if (!host) throw new WorkflowError('error', 'no AgentHost configured for agent steps')
      if (!loaded) {
        state = row?.handle ?? null
        loaded = true
      }
      await clearing
      if (!state && staleHandle) {
        // A crash before the new handle is journaled must not re-attach to the failed session.
        await this.j(() => journal.stepHandle(runId, stepId, this.fence, null))
        staleHandle = false
      }
      // Re-attach order (concept §3): open, journal the handle, then prompt; a journaled prompt only waits.
      // Every await is followed by a checkpoint: a superseded attempt (timeout, cancel) must not write state.
      let handle: Json | null = state?.handle ?? null
      let sessionAborted = false
      /** Drops this attempt's session from the shared state, unless a newer attempt already replaced it. */
      const forget = () => {
        if (handle === null || state?.handle !== handle) return
        state = null
        staleHandle = true
        // Cleared now, not at the next attempt: a crash during the retry backoff must not re-attach to it.
        clearing = journal.stepHandle(runId, stepId, this.fence, null).then(
          () => {
            if (state === null) staleHandle = false
          },
          (err: unknown) =>
            this.rt.logError('clearing a failed agent handle', { runId, stepId, error: errorMessage(err) }),
        )
      }
      const abortSession = () => {
        const reason: unknown = scope.signal.reason
        if (handle === null || sessionAborted || reason instanceof InfraError) return // shutdown or lease loss: keep the session for re-attach
        sessionAborted = true
        if (reason instanceof StepTimeout) forget() // a retry opens a fresh session
        host.abort(handle).catch((err: unknown) => {
          this.rt.logError('agent host abort failed', { runId, stepId, error: errorMessage(err) })
        })
      }
      /** A cancel or timeout can land while open/prompt is in flight: abort the session and stop before spending. */
      const checkpoint = () => {
        if (!scope.signal.aborted) return
        abortSession()
        throw scope.signal.reason
      }
      scope.signal.addEventListener('abort', abortSession, { once: true })
      try {
        // Read once per attempt, and only when a prompt is still to be sent (a re-attach to a prompted session waits).
        // The step's `tail` stays last, after whatever the hook adds.
        const prompt = !state?.prompted
          ? opener.hook
            ? (await this.rt.agentPrompt({ agent: spec.agent, prompt: spec.prompt })) + (spec.tail ?? '')
            : spec.prompt
          : spec.prompt
        checkpoint()
        if (!state) {
          handle = await opener.open(scope, prompt)
          checkpoint()
          const opened: AgentHandleState = { handle, prompted: false }
          state = opened
          await this.j(() => journal.stepHandle(runId, stepId, this.fence, opened))
        }
        const current: AgentHandleState = state
        this.handles.set(stepId, current.handle)
        if (!current.prompted) {
          await this.j(() => journal.assertLease(this.fence)) // never spend a prompt for a run another process took
          checkpoint()
          await host.prompt(current.handle, prompt)
          checkpoint()
          const prompted = { ...current, prompted: true }
          state = prompted
          await this.j(() => journal.stepHandle(runId, stepId, this.fence, prompted))
        }
        checkpoint()
        scope.progress()
        const result = await host
          .wait(current.handle, {
            signal: scope.signal,
            onProgress: scope.progress,
            onUsage: (snapshot) => this.liveSinks.get(stepId)?.(snapshot),
            onTool: async ({ phase, ...event }) => {
              const refusal = await this.rt.tool(phase, { ...event, runId, stepId })
              if (!refusal) return
              const reason = new ToolRefused(refusal.refused)
              this.refusers.get(stepId)?.(reason)
              throw reason
            },
          })
          .catch((err: unknown) => {
            // An infra error is not this attempt's end: the session lives on and is re-attached, and its success
            // reports the whole session. Anything else ends the session (a retry opens a fresh one, so none is
            // counted twice): the prompt is out, so whatever the host read before it failed is the step's, and with
            // nothing to report the spend is unknown, never free.
            if (!(err instanceof InfraError)) {
              const carried = reports(err instanceof WorkflowError ? err.usage : undefined)
              for (const usage of carried.length > 0 ? carried : [UNKNOWN_SPEND]) scope.addUsage(usage)
            }
            throw err
          })
        // Shut down while the answer came in: the session is re-attached and reports all of it again. After any other
        // abort it is not, so its spend is booked first.
        if (!(scope.signal.reason instanceof InfraError)) {
          for (const usage of reports(result.usage)) scope.addUsage(usage)
        }
        checkpoint()
        if (!spec.output) return result.output
        const parsed = spec.output.safeParse(result.output)
        if (!parsed.success) {
          throw new WorkflowError('invalid_output', `agent step "${stepId}": ${parsed.error.message}`)
        }
        return parsed.data as Json
      } catch (err) {
        // Any workflow-level failure: a retry must not wait on the same finished or wedged session again.
        if (!(err instanceof InfraError) && !(err instanceof Cancelled)) forget()
        throw err
      } finally {
        scope.signal.removeEventListener('abort', abortSession)
      }
    }) as Promise<z.output<S>>
  }

  private fanOut<I extends z.ZodType, O extends z.ZodType>(
    stepId: string,
    workflow: Workflow<I, O>,
    inputs: z.input<I>[],
    concurrency?: number,
  ): Promise<(z.output<O> | null)[]> {
    if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
      return Promise.reject(
        new WorkflowError('error', `ctx.workflow ${stepId}: concurrency must be a positive integer`),
      )
    }
    return this.journaled(stepId, 'workflow', {}, async () => {
      const limit = Math.min(concurrency ?? inputs.length, inputs.length)
      const settled: PromiseSettledResult<Json | null>[] = new Array(inputs.length)
      let next = 0
      let failed = false
      // Workers settle every child they start (an infra failure in one must not leave its siblings running
      // unobserved); once one failed, no further child starts: the step throws and the tree is driven again.
      const worker = async () => {
        while (!failed && next < inputs.length) {
          const i = next++
          try {
            settled[i] = {
              status: 'fulfilled',
              value: await this.rt.runChild(this, `${this.run.id}/${stepId}/${i}`, workflow, inputs[i]),
            }
          } catch (reason) {
            failed = true
            settled[i] = { status: 'rejected', reason }
          }
        }
      }
      await Promise.all(Array.from({ length: limit }, worker))
      const rejected = settled.find((s) => s?.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
      return settled.map((s) => (s?.status === 'fulfilled' ? s.value : null))
    }) as Promise<(z.output<O> | null)[]>
  }

  private async sleep(ms: number) {
    await raceAbort(Bun.sleep(ms), this.signal)
  }
}

const reports = (usage: Usage | Usage[] | undefined): Usage[] =>
  usage === undefined ? [] : Array.isArray(usage) ? usage : [usage]

/** A prompted session whose spend could not be read: one call, no tokens, no cost (counted in `unpricedCalls`). */
const UNKNOWN_SPEND: Usage = {
  tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
  cost: null,
  costSource: 'unknown',
}

function retryPolicy(policy: RetryPolicy | undefined): Required<RetryPolicy> {
  return {
    attempts: Math.max(1, Math.floor(policy?.attempts ?? 1)),
    backoffMs: policy?.backoffMs ?? 1000,
    factor: policy?.factor ?? 2,
    maxBackoffMs: policy?.maxBackoffMs ?? 60_000,
  }
}

function backoffMs(policy: Required<RetryPolicy>, tries: number): number {
  return Math.min(policy.maxBackoffMs, policy.backoffMs * policy.factor ** (tries - 1))
}

/** Settles with `promise`, or rejects with the signal's reason as soon as it aborts (the body runs on detached). */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function toRunError(err: unknown): { kind: ErrorKind; message: string } {
  return { kind: errorKind(err), message: errorMessage(err) }
}

/**
 * `AgentOpenSpec.schema` of an agent step's `output`: the input side (what the agent produces before transforms and
 * defaults), a part JSON Schema cannot express left open (`{}`). A conversion that still throws gives its reason as
 * `schemaError` instead; a host that needs the schema refuses the step with it, and the zod parse checks the result
 * either way.
 */
function outputSchema(output: z.ZodType): { schema: Json } | { schemaError: string } {
  try {
    return { schema: z.toJSONSchema(output, { io: 'input', unrepresentable: 'any' }) as Json }
  } catch (error) {
    return { schemaError: errorMessage(error) }
  }
}

/** A JSON value's type for `ctx.param`'s check: `array` and `null` apart from `object`. */
function jsonType(value: Json): string {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}
