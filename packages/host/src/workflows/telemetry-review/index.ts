import { defaultExec } from '../../process.ts'
import { defineWorkflow, type Json } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import type { HostRegistry } from '../index.ts'
import { type Bundle, decide, type GatherDeps, gather, GIT_LOG_FORMAT, type GitPort, type HdxPort } from './gather.ts'
import { TelemetryReviewAnswer, TelemetryReviewInput } from './schema.ts'

const TELEMETRY_REVIEW_WORKFLOW_ID = 'telemetry-review'
const TELEMETRY_REVIEW_VERSION = '2026-12-06.1'
const GIT_TIMEOUT_MS = 60_000
/** The most characters one ClickStack answer may carry: a longer one is cut, and a cut answer is not read. */
const MAX_QUERY_CHARS = 200_000
/** What a run that is not quiet says until the agent step (row ag-tr-agw-agent) replaces it. */
const NOT_BUILT = 'telemetry unavailable: review step not built'

/** The one capability the gather calls; any registry that has `hdx.query` fits. */
export type TelemetryCaller = Pick<HostRegistry, 'call'>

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
 * `telemetry-review`: software-factory reads one product's telemetry against its code, weekly and after a ship. This is its
 * code half: one journaled `gather` step reads ClickStack (read-only, through `hdx.query`) and the checkout's `git log` into
 * a bundle, and `decide` says from the bundle alone, with no model, whether anything is worth a session. A quiet product, and
 * a probe whose last two days stand above nothing, end `quiet` and open no agent. A run that is not quiet ends `unavailable`
 * until the agent step is built (row ag-tr-agw-agent), and so does one whose telemetry could not be read.
 */
export function createTelemetryReview(deps: { registry: TelemetryCaller; git?: GitPort }): HostWorkflow {
  const git = deps.git ?? gitLog
  const workflow = defineWorkflow({
    id: TELEMETRY_REVIEW_WORKFLOW_ID,
    version: TELEMETRY_REVIEW_VERSION,
    input: TelemetryReviewInput,
    output: TelemetryReviewAnswer,
    async run(ctx, { request }) {
      const journaled = await ctx.step('gather', async ({ callContext, attempt, progress }) => {
        const hdx: HdxPort = async (tool, args) => {
          const out = await deps.registry.call(
            'hdx.query',
            { env: 'prod', tool, args, maxChars: MAX_QUERY_CHARS },
            callContext,
          )
          return { isError: out.isError, text: out.text, truncated: out.truncated }
        }
        const port: GatherDeps = { hdx, git, attempt, onCall: progress }
        // The journal holds JSON: the round trip drops what is undefined, the way a replay would read it.
        return JSON.parse(JSON.stringify(await gather(request, port))) as Json
      })
      const bundle = journaled as unknown as Bundle
      // Outside the step: a bundle journaled before a rule changed is decided by the rule of today on replay too.
      const decision = decide(bundle)
      const read = { services: bundle.services.map((s) => s.name).slice(0, 20), queries: bundle.queries.length }
      if (decision.quiet) return { status: 'quiet' as const, findings: [], read, reason: oneLine(decision.reason) }
      const reason = bundle.unavailable ? `telemetry unavailable: ${bundle.unavailable}` : NOT_BUILT
      return { status: 'unavailable' as const, findings: [], read, reason: oneLine(reason) }
    },
  })
  return {
    workflow,
    summary:
      "Read one product's telemetry against its code and say, with no model, whether anything is worth a session; the request JSON comes on stdin",
    cli: { stdin: 'request', defaultFormat: 'json', serverOnly: true },
  }
}
