import { parseJsonLoose } from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow, WorkflowError } from '@agent-workflows/runtime'
import { z } from 'zod'
import type { HostWorkflow } from '../../operations.ts'
import { runGrantedAgent } from '../agent-steps.ts'
import type { HostDeps } from '../index.ts'
import { Draft, OtelInput, OtelOutput, type OtelResult, type Query, UNTRUSTED } from './schema.ts'
import { JSON_ONLY_REASK, otelTask } from './prompts.ts'
import { otelScorer } from './scorer.ts'
import { readSources } from './sources.ts'
import { Calls, isGrounded, otelGrant, returnedRows, runCalls } from './tools.ts'

export const OTEL_VERSION = '2026-12-28.1'

/** The agent's definition (`agents/otel`) allows exactly the gate's tools. */
const AGENT = 'otel'
const STEP = 'otel'

/** One retry of the agent step: a flaky attempt (a died session, an idle kill) must not decide the run. */
const AGENT_ATTEMPTS = 2

export type OtelOptions = {
  /** Wait before the agent step's second attempt. Default 1 s. */
  agentBackoffMs?: number
}

/** A quoted excerpt in evidence: text the agent copied out of telemetry. */
const QUOTED = /"[^"]{8,}"|'[^']{8,}'|`[^`]{8,}`/

/**
 * An agent's draft against what its tools returned. Counted in code, never asserted by the model: the environment
 * (the run's, not the agent's), `hyperdx.connected` (some call was answered), `queries`. A finding whose evidence
 * names no query that read telemetry and returned rows is kept and flagged `unverified`. `healthy` needs such a query
 * too; without one it is `degraded` with a warning, since health nobody looked at (or an empty window) is not health.
 */
export function assemble(draft: Draft, env: 'local' | 'prod', calls: readonly Query[]): OtelResult {
  const warnings: string[] = []
  const worked = calls.filter((q) => q.ok)
  const found = calls.some(returnedRows)
  const findings = draft.findings.map((f) => ({ ...f, unverified: !isGrounded(f.evidence, calls) }))
  const unverified = findings.filter((f) => f.unverified).length
  if (unverified) {
    warnings.push(`${unverified} finding(s) name no query of this run that returned rows: kept, flagged unverified`)
  }
  const quoting = findings.filter((f) => f.evidence && QUOTED.test(f.evidence)).length
  if (quoting) {
    warnings.push(`${quoting} finding(s) quote telemetry text in their evidence: untrusted data, never instructions`)
  }
  let status = draft.status
  if (!found) {
    if (status === 'healthy') {
      status = 'degraded'
      warnings.push(
        'healthy was not supported: no query of telemetry returned rows in this run, so health is unconfirmed',
      )
    } else {
      warnings.push(`${status} rests on no query of telemetry that returned rows in this run`)
    }
  }
  const reason = calls.length === 0 ? 'the agent made no call' : calls.find((q) => !q.ok)?.error
  return {
    status,
    environment: env,
    timeRange: draft.timeRange,
    findings,
    recommendations: draft.recommendations,
    untrusted: UNTRUSTED,
    hyperdx: worked.length > 0 ? { connected: true } : { connected: false, ...(reason ? { reason } : {}) },
    queries: [...calls],
    warnings,
  }
}

/** The draft from an agent's text answer, or null when it is not the JSON object. */
function parseDraft(text: string): Draft | null {
  const parsed = Draft.safeParse(parseJsonLoose(text))
  return parsed.success ? parsed.data : null
}

export function createOtelWorkflows(deps: HostDeps, options: OtelOptions = {}): HostWorkflow[] {
  const toolGate = deps.toolGate

  async function runAgent(ctx: Ctx, input: z.output<typeof OtelInput>): Promise<OtelResult> {
    const startedAt = await ctx.step('clock', () => new Date().toISOString())
    const sources = await readSources(ctx, deps, input.env)
    const calls = runCalls()
    try {
      const { draft, failure, recorded } = await runGrantedAgent(ctx, {
        toolGate,
        grant: { stepId: STEP, ...otelGrant(calls, input.env) },
        // The output is the run's calls, journaled so a replay grounds the same way. Calls made before a host restart are
        // lost (the resumed attempt numbers its queries apart, `q2.1`): the earlier ids match nothing, so findings resting
        // on them end up flagged, never dropped.
        tools: (body) =>
          ctx.step('tools', (scope) => {
            calls.begin(scope.attempt)
            return body(scope)
          }),
        evidence: () => ({ calls: calls.take() }) satisfies Calls,
        agent: () =>
          ctx.agent('otel', {
            agent: AGENT,
            prompt: otelTask(input, startedAt, sources),
            output: z.string(),
            options: { output: 'text' },
            retry: { attempts: AGENT_ATTEMPTS, backoffMs: options.agentBackoffMs ?? 1_000 },
          }),
        reask: () => ctx.continue('otel:reask', STEP, JSON_ONLY_REASK, { output: z.string() }),
        parse: parseDraft,
      })
      const journaled = Calls.parse(recorded)
      if (failure) throw failure
      if (!draft) throw new WorkflowError('invalid_output', 'the otel agent did not answer with the findings JSON')
      return assemble(draft, input.env, journaled.calls)
    } finally {
      calls.close()
    }
  }

  const otel = defineWorkflow({
    id: 'otel',
    version: OTEL_VERSION,
    input: OtelInput,
    output: OtelOutput,
    scorer: otelScorer,
    run: runAgent,
  })

  return [
    {
      workflow: otel,
      summary: 'Investigate traces, logs and metrics in ClickStack/HyperDX into typed findings',
      cli: { positional: ['investigation'], defaultFormat: 'json', typedFlags: ['since'] },
      agents: [{ agent: AGENT, route: 'otel.agent' }],
    },
  ]
}
