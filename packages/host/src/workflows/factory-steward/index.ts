import {
  buildFactoryStewardPrompt,
  factoryStewardAnswer,
  type FactoryStewardInput as Stall,
  guardSteward,
  STEWARD_SUBMIT_RETRY,
  stewardNonce,
} from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow, StepFailed } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import type { ToolGate } from '../../tool-gate/index.ts'
import { factoryStewardScorer } from './scorer.ts'
import { FactoryStewardInput, FactoryStewardOutput, type FactoryStewardOutputValue } from './schema.ts'

const FACTORY_STEWARD_WORKFLOW_ID = 'factory-steward'
const FACTORY_STEWARD_VERSION = '2026-12-01.4'
const STEWARD_AGENT = 'factory-steward'

/**
 * The agent's telemetry tools, by the names `agents/factory-steward` allows and offers. They go through the host's tool
 * gate because `agw hdx` does not work in the agent's shell: the OpenCode server holds no API secret.
 */
const STEWARD_TOOLS = { hdx_tools: 'hdx.tools', hdx_query: 'hdx.query' } as const

export type StewardDeps = { toolGate: Pick<ToolGate, 'open' | 'bindUsage'> }

const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/** Runs one agent step under a grant of its telemetry tools; `stepId` is the id `agent` runs it under. */
async function granted<T>(
  ctx: Ctx,
  { toolGate }: StewardDeps,
  stepId: 'look' | 'look-retry',
  agent: () => Promise<T>,
): Promise<T> {
  const close = toolGate.open({ runId: ctx.runId, stepId, tools: STEWARD_TOOLS })
  // An hdx call costs nothing and books no tokens, so no step of its own holds the grant's usage.
  const unbind = toolGate.bindUsage(ctx.runId, stepId, () => {})
  try {
    return await agent()
  } finally {
    unbind()
    await close()
  }
}

/** The agent's answer, with one retry in a new session on an answer of the wrong shape; two invalid ones fail the run. */
async function steward(ctx: Ctx, deps: StewardDeps, stall: Stall): Promise<FactoryStewardOutputValue> {
  const prompt = buildFactoryStewardPrompt(stall, stewardNonce(stall), ctx.param('stewardWording', ''))
  // A shell and the read tools (agents/factory-steward/agent.json), the stall's directories granted as external ones. No
  // turn limit and no wall-clock ceiling: the idle watchdog is the one stop.
  const spec = {
    agent: STEWARD_AGENT,
    output: factoryStewardAnswer,
    options: { output: 'json', allowDirectories: [stall.checkout, stall.worktree].filter((dir) => dir !== undefined) },
  }
  try {
    return await granted(ctx, deps, 'look', () => ctx.agent('look', { ...spec, prompt }))
  } catch (error) {
    if (!isInvalidOutput(error)) throw error
  }
  return granted(ctx, deps, 'look-retry', () =>
    ctx.agent('look-retry', { ...spec, prompt: prompt + STEWARD_SUBMIT_RETRY }),
  )
}

/**
 * `factory-steward`: software-factory's supervisor asks what a stalled Issue needs when its own rules do not say. One
 * agent with a shell over the repo's checkout and the lead's worktree, the factory's read verbs and the telemetry reads
 * looks before it answers; it reads only, and software-factory applies the answer. The answer is schema-checked and then
 * held to `guardSteward`. A failed agent fails the run; the guard turns an answer it refuses into `none`.
 */
export function createFactorySteward(deps: StewardDeps): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_STEWARD_WORKFLOW_ID,
    version: FACTORY_STEWARD_VERSION,
    input: FactoryStewardInput,
    output: FactoryStewardOutput,
    scorer: factoryStewardScorer,
    async run(ctx, { stall }) {
      const answer = await steward(ctx, deps, stall)
      // Outside the step: an answer journaled before a guard existed is held to it on replay too.
      return guardSteward(answer, stall)
    },
  })
  return {
    workflow,
    summary:
      'Decide the one action that ends a stalled Issue’s stall, from an agent with a shell over its checkout; the stall JSON comes on stdin',
    cli: { stdin: 'stall', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: STEWARD_AGENT, route: 'factory.steward' }],
  }
}
