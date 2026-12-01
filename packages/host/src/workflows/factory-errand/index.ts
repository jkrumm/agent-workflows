import { homedir } from 'node:os'
import {
  buildFactoryErrandPrompt,
  ERRAND_SUBMIT_RETRY,
  errandNonce,
  factoryErrandAnswer,
  type FactoryErrandInput as Request,
  guardErrand,
} from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow, StepFailed } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import type { ToolGate } from '../../tool-gate/index.ts'
import { factoryErrandScorer } from './scorer.ts'
import { FactoryErrandInput, FactoryErrandOutput, type FactoryErrandOutputValue } from './schema.ts'
import { type ErrandReadPorts, errandReads } from './tools.ts'

const FACTORY_ERRAND_WORKFLOW_ID = 'factory-errand'
const FACTORY_ERRAND_VERSION = '2026-12-01.2'
const ERRAND_AGENT = 'factory-errand'

export type ErrandDeps = {
  toolGate: Pick<ToolGate, 'open' | 'bindUsage'>
  /** What the three host-run reads (`tools.ts`) reach through; default: production. */
  reads?: ErrandReadPorts
  /** The `HOME` that `secrets-run` and `gh` need: the agent's shell has the OpenCode server's own. */
  ownerHome?: string
}

const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/** Runs one agent step under a grant of the three reads its sandbox refuses; `stepId` is the id `agent` runs it under. */
async function granted<T>(
  ctx: Ctx,
  request: Request,
  { toolGate, reads, ownerHome }: Required<Pick<ErrandDeps, 'toolGate' | 'ownerHome'>> & ErrandDeps,
  stepId: 'look' | 'look-retry',
  agent: () => Promise<T>,
): Promise<T> {
  const close = toolGate.open({
    runId: ctx.runId,
    stepId,
    tools: {},
    local: errandReads(request.errand, ownerHome, reads),
  })
  // The reads cost nothing and book no usage, so no step of its own holds the grant's.
  const unbind = toolGate.bindUsage(ctx.runId, stepId, () => {})
  try {
    return await agent()
  } finally {
    unbind()
    await close()
  }
}

/** The agent's answer, with one retry in a new session on an answer of the wrong shape; two invalid ones fail the run. */
async function screen(
  ctx: Ctx,
  request: Request,
  deps: Required<Pick<ErrandDeps, 'toolGate' | 'ownerHome'>> & ErrandDeps,
): Promise<FactoryErrandOutputValue> {
  const { ownerHome } = deps
  const prompt = buildFactoryErrandPrompt(request, errandNonce(request), ownerHome)
  // A shell and the read tools (agents/factory-errand/agent.json), the checkout granted as an external directory. No turn
  // limit and no wall-clock ceiling: the idle watchdog is the one stop.
  const spec = {
    agent: ERRAND_AGENT,
    output: factoryErrandAnswer,
    options: { output: 'json', allowDirectories: request.checkout === undefined ? [] : [request.checkout] },
  }
  try {
    return await granted(ctx, request, deps, 'look', () => ctx.agent('look', { ...spec, prompt }))
  } catch (error) {
    if (!isInvalidOutput(error)) throw error
  }
  return granted(ctx, request, deps, 'look-retry', () =>
    ctx.agent('look-retry', { ...spec, prompt: prompt + ERRAND_SUBMIT_RETRY }),
  )
}

/**
 * `factory-errand`: software-factory screens an Errand (a lead's "I need the owner's hands") before the owner is paged:
 * pass or turn_away. One agent with a shell tries the other way, as far as a read goes, before it names it, and asks the
 * mini's sudo list about a root step; it reads only, and never runs the Errand's command. The reads its shell sandbox
 * refuses (a named URL, the GitHub API, sudo's list) are the host's, granted for its steps (`tools.ts`). The answer is schema-checked and
 * then held to `guardErrand`. It does not fail closed: a failed agent fails the run, because the factory records a failed
 * call with a backoff and retries.
 */
export function createFactoryErrand({ ownerHome = homedir(), ...rest }: ErrandDeps): HostWorkflow {
  const deps = { ...rest, ownerHome }
  const workflow = defineWorkflow({
    id: FACTORY_ERRAND_WORKFLOW_ID,
    version: FACTORY_ERRAND_VERSION,
    input: FactoryErrandInput,
    output: FactoryErrandOutput,
    scorer: factoryErrandScorer,
    async run(ctx, { request }) {
      const answer = await screen(ctx, request, deps)
      // Outside the step: an answer journaled before a guard existed is held to it on replay too.
      return guardErrand(answer)
    },
  })
  return {
    workflow,
    summary:
      'Screen an Errand before the owner sees it: pass or turn_away, from an agent that tries the other way first; the request JSON comes on stdin',
    cli: { stdin: 'request', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: ERRAND_AGENT, route: 'factory.errand' }],
  }
}
