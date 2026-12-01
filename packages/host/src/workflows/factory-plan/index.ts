import {
  buildFactoryPlanPrompt,
  type FactoryPlanAnswer,
  factoryPlanAnswer,
  guardPlan,
  PLAN_SUBMIT_RETRY,
  planLookups,
  planNonce,
} from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow, StepFailed } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { lookPaths } from './paths.ts'
import { FactoryPlanInput, FactoryPlanOutput } from './schema.ts'

const FACTORY_PLAN_WORKFLOW_ID = 'factory-plan'
const FACTORY_PLAN_VERSION = '2026-12-01.1'
const PLAN_AGENT = 'factory-plan'

const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/** One agent step and one retry with the `submit_result` directive; two invalid answers fail the run. */
async function steward(ctx: Ctx, prompt: string, checkout: string): Promise<FactoryPlanAnswer> {
  // A shell and the read tools (agents/factory-plan/agent.json), the checkout granted as an external directory. No turn
  // limit and no wall-clock ceiling: the idle watchdog is the one stop.
  const spec = {
    agent: PLAN_AGENT,
    output: factoryPlanAnswer,
    options: { output: 'json', allowDirectories: [checkout] },
  }
  try {
    return await ctx.agent('plan', { ...spec, prompt })
  } catch (error) {
    if (!isInvalidOutput(error)) throw error
  }
  return ctx.agent('plan-retry', { ...spec, prompt: prompt + PLAN_SUBMIT_RETRY })
}

/**
 * `factory-plan`: software-factory's plan steward. When work in one project stops moving (an Issue blocked, stalled or
 * waiting, a head with work behind it, a held row, a closed Issue others wait for), one agent with a shell in the project's
 * checkout and the factory's read verbs reads the chain, the plan and the history itself and answers typed plan changes
 * (edge_remove, edge_add, amend, split, join, prio, seat), each with its proof, or nothing. It never asks the owner. A `paths` step
 * looks up every path the answer rests on; `guardPlan` then removes each op it cannot hold to its proof and gives each
 * kept op an id computed from its content. A failed agent fails the run.
 */
export function createFactoryPlan(): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_PLAN_WORKFLOW_ID,
    version: FACTORY_PLAN_VERSION,
    input: FactoryPlanInput,
    output: FactoryPlanOutput,
    async run(ctx, { plan }) {
      const prompt = buildFactoryPlanPrompt(plan, planNonce(plan))
      const answer = await steward(ctx, prompt, plan.checkout)
      // Journaled: a replay holds the answer to what the checkout held when the agent answered.
      const looks = await ctx.step('paths', () => lookPaths(plan.checkout, planLookups(answer)))
      // Outside the step: an answer journaled before a guard existed is held to it on replay too.
      return guardPlan(answer, plan, looks)
    },
  })
  return {
    workflow,
    summary:
      "The plan steward: typed plan changes (edge_remove, edge_add, amend, split, join, prio, seat) with proofs, or nothing, for one project's stopped work, from an agent with a shell in its checkout; the request JSON comes on stdin",
    cli: { stdin: 'plan', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: PLAN_AGENT, route: 'factory.plan' }],
  }
}
