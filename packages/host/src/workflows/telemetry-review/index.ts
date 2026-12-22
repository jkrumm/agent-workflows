import { defaultExec } from '../../process.ts'
import { type Ctx, defineWorkflow, type Json, StepFailed } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { requireEvalPurpose } from '../eval-fixture.ts'
import { type ToolGate, underFreeGrant } from '../../tool-gate/index.ts'
import type { HostRegistry } from '../index.ts'
import { Calls, otelGrant, runCalls } from '../otel/tools.ts'
import { type Bundle, decide, type GatherDeps, gather, GIT_LOG_FORMAT, type GitPort, type HdxPort } from './gather.ts'
import { join } from 'node:path'
import { fixturePorts } from './fixture.ts'
import { guardReview } from './guard.ts'
import { buildReviewPrompt, reviewNonce, SUBMIT_RESULT_RETRY } from './prompt.ts'
import { telemetryReviewScorer } from './scorer.ts'
import { ReviewDraft, TelemetryReviewAnswer, TelemetryReviewInput, type TelemetryReviewRequest } from './schema.ts'

const TELEMETRY_REVIEW_WORKFLOW_ID = 'telemetry-review'
const TELEMETRY_REVIEW_VERSION = '2026-12-22.1'
const REVIEW_AGENT = 'telemetry-review'
const GIT_TIMEOUT_MS = 60_000
/** The most characters one ClickStack answer may carry: a longer one is cut, and a cut answer is not read. */
const MAX_QUERY_CHARS = 200_000

/** The one capability the gather calls; any registry that has `hdx.query` fits. */
export type TelemetryCaller = Pick<HostRegistry, 'call'>

export type TelemetryReviewDeps = {
  registry: TelemetryCaller
  /** The grant of the review agent's three telemetry tools (open and bind: the reads book no usage). */
  toolGate: Pick<ToolGate, 'open' | 'bindUsage'>
  git?: GitPort
}

const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/** Where a product keeps its upkeep plan, the one software-factory reviews it under. */
const UPKEEP_PLAN_PATH = 'docs/plan/upkeep/plan.md'
export const hasUpkeepPlan = (cwd: string) => Bun.file(join(cwd, UPKEEP_PLAN_PATH)).exists()

/** `git log` over the request's checkout through the host's helper exec: argv, no shell, never throws. */
export const gitLog: GitPort = async ({ cwd, ref, since, until }) => {
  if (!cwd.startsWith('/')) return { ok: false, error: 'the checkout path is not absolute' }
  if (ref.startsWith('-')) return { ok: false, error: 'the ref is not a commit' }
  const out = await defaultExec(
    [
      'git',
      '-c',
      'core.quotepath=off',
      'log',
      '--no-merges',
      '--no-renames',
      '--name-only',
      `--since=${since}`,
      `--until=${until}`,
      `--format=${GIT_LOG_FORMAT}`,
      ref,
      '--',
    ],
    { cwd, timeoutMs: GIT_TIMEOUT_MS },
  )
  if (out.code !== 0) return { ok: false, error: out.stderr.trim().split('\n')[0] || 'git log failed' }
  return { ok: true, output: out.stdout }
}

const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 240)

/**
 * The review: one agent step with ClickStack reads through the host's tool gate and read-only file tools over the request's
 * `cwd`, and one retry in a new session on an answer of the wrong shape (two invalid ones fail the run, never a quiet one).
 * The agent's own queries are recorded as `a<n>` and journaled by the `queries` step, so a replay grounds the same way.
 */
async function review(
  ctx: Ctx,
  deps: Pick<TelemetryReviewDeps, 'toolGate'>,
  request: TelemetryReviewRequest,
  bundle: Bundle,
) {
  const calls = runCalls('a')
  const prompt = buildReviewPrompt(request, bundle, reviewNonce(request, bundle))
  // `allowDirectories`: the agent works in its compiled location, so the checkout is an external directory. Read-only is the
  // agent's own permissions (read, glob, grep and three telemetry tools: no shell, no edit, no network); no wall-clock ceiling.
  const spec = {
    agent: REVIEW_AGENT,
    output: ReviewDraft,
    options: { output: 'json', allowDirectories: [request.cwd] },
  }
  const granted = <T>(stepId: 'review' | 'review-retry', agent: () => Promise<T>) =>
    underFreeGrant(deps.toolGate, { runId: ctx.runId, stepId, ...otelGrant(calls, 'prod') }, agent)
  try {
    let draft: ReviewDraft
    try {
      draft = await granted('review', () => ctx.agent('review', { ...spec, prompt }))
    } catch (error) {
      if (!isInvalidOutput(error)) throw error
      draft = await granted('review-retry', () =>
        ctx.agent('review-retry', { ...spec, prompt: prompt + SUBMIT_RESULT_RETRY }),
      )
    }
    // A step, so the calls outlive the process: a replayed agent step never runs its tools again.
    const recorded = await ctx.step('queries', async () => JSON.parse(JSON.stringify({ calls: calls.take() })) as Json)
    return { draft, calls: Calls.parse(recorded).calls }
  } finally {
    calls.close()
  }
}

/**
 * `telemetry-review`: software-factory reads one product's telemetry against its code, weekly and after a ship. This is its
 * code half: one journaled `gather` step reads ClickStack (read-only, through `hdx.query`) and the checkout's `git log` into
 * a bundle, and `decide` says from the bundle alone, with no model, whether anything is worth a session. A quiet product, and
 * a probe whose last two days stand above nothing, end `quiet` and open no agent. One whose telemetry could not be read ends
 * `unavailable`. Any other run opens the review agent, whose answer the code guards (`guardReview`, applied after the step so
 * a replay gets it too): the model answers, the factory files.
 */
export function createTelemetryReview(deps: TelemetryReviewDeps): HostWorkflow {
  const git = deps.git ?? gitLog
  const workflow = defineWorkflow({
    id: TELEMETRY_REVIEW_WORKFLOW_ID,
    version: TELEMETRY_REVIEW_VERSION,
    input: TelemetryReviewInput,
    output: TelemetryReviewAnswer,
    scorer: telemetryReviewScorer,
    async run(ctx, { request, fixture }) {
      const journaled = await ctx.step('gather', async ({ callContext, attempt, progress }) => {
        if (fixture) {
          requireEvalPurpose(callContext, TELEMETRY_REVIEW_WORKFLOW_ID)
          const recorded = fixturePorts(fixture)
          return JSON.parse(JSON.stringify(await gather(request, { ...recorded, attempt, onCall: progress }))) as Json
        }
        const hdx: HdxPort = async (tool, args) => {
          const out = await deps.registry.call(
            'hdx.query',
            { env: 'prod', tool, args, maxChars: MAX_QUERY_CHARS },
            callContext,
          )
          return { isError: out.isError, text: out.text, truncated: out.truncated }
        }
        const upkeep = await hasUpkeepPlan(request.cwd)
        const port: GatherDeps = { hdx, git, upkeep, attempt, onCall: progress }
        // The journal holds JSON: the round trip drops what is undefined, the way a replay would read it.
        return JSON.parse(JSON.stringify(await gather(request, port))) as Json
      })
      const bundle = journaled as unknown as Bundle
      // Outside the step: a bundle journaled before a rule changed is decided by the rule of today on replay too.
      const decision = decide(bundle)
      const read = { services: bundle.services.map((s) => s.name).slice(0, 20), queries: bundle.queries.length }
      if (decision.quiet) return { status: 'quiet' as const, findings: [], read, reason: oneLine(decision.reason) }
      if (bundle.unavailable) {
        return {
          status: 'unavailable' as const,
          findings: [],
          read,
          reason: oneLine(`telemetry unavailable: ${bundle.unavailable}`),
        }
      }
      const { draft, calls } = await review(ctx, deps, request, bundle)
      return guardReview({ draft, request, bundle, calls })
    },
  })
  return {
    workflow,
    summary:
      "Read one product's telemetry against its code: typed findings from an agent with read-only tools, or quiet; the request JSON comes on stdin",
    cli: { stdin: 'request', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: REVIEW_AGENT, route: 'factory.telemetry' }],
  }
}
