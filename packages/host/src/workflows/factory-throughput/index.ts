import { type Ctx, defineWorkflow, StepFailed } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { type ToolGate, underFreeGrant } from '../../tool-gate/index.ts'
import { lookPaths } from '../factory-plan/paths.ts'
import { citedPaths, guardThroughput, type RepoLooks } from './guard.ts'
import { buildThroughputPrompt, SUBMIT_RESULT_RETRY, throughputNonce } from './prompt.ts'
import { FactoryThroughputInput, FactoryThroughputOutput, type Packet, ThroughputDraft } from './schema.ts'

const FACTORY_THROUGHPUT_WORKFLOW_ID = 'factory-throughput'
const FACTORY_THROUGHPUT_VERSION = '2026-12-08.1'
const THROUGHPUT_AGENT = 'factory-throughput'

/** The telemetry reads, as in `factory-steward`: `agw hdx` does not work in the agent's shell. */
const THROUGHPUT_TOOLS = { hdx_tools: 'hdx.tools', hdx_query: 'hdx.query' } as const

export type ThroughputDeps = { toolGate: Pick<ToolGate, 'open' | 'bindUsage'> }

const isInvalidOutput = (error: unknown) => error instanceof StepFailed && error.stepKind === 'invalid_output'

/** One agent step and one retry in a new session on an answer of the wrong shape; two invalid ones fail the run. */
async function judge(ctx: Ctx, deps: ThroughputDeps, packet: Packet): Promise<ThroughputDraft> {
  const prompt = buildThroughputPrompt(packet, throughputNonce(packet))
  // A shell and the read tools (agents/factory-throughput/agent.json), the packet's checkouts granted as external
  // directories. No turn limit and no wall-clock ceiling: the idle watchdog and the caller's cost cap are the stops.
  const spec = {
    agent: THROUGHPUT_AGENT,
    output: ThroughputDraft,
    options: { output: 'json', allowDirectories: packet.repos.map((r) => r.checkout) },
  }
  const granted = <T>(stepId: 'judge' | 'judge-retry', agent: () => Promise<T>) =>
    underFreeGrant(deps.toolGate, { runId: ctx.runId, stepId, tools: THROUGHPUT_TOOLS }, agent)
  try {
    return await granted('judge', () => ctx.agent('judge', { ...spec, prompt }))
  } catch (error) {
    if (!isInvalidOutput(error)) throw error
  }
  return granted('judge-retry', () => ctx.agent('judge-retry', { ...spec, prompt: prompt + SUBMIT_RESULT_RETRY }))
}

/** What each repo's checkout holds for the paths the draft cites; a checkout that is not there holds nothing. */
async function lookRepos(draft: ThroughputDraft, packet: Packet): Promise<RepoLooks> {
  const looks: RepoLooks = {}
  for (const { repo, checkout, paths } of citedPaths(draft, packet))
    looks[repo] = await lookPaths(
      checkout,
      paths.map((path) => ({ path, quotes: [] })),
    ).catch(() => ({}))
  return looks
}

/**
 * `factory-throughput`: the Throughput Engineer's judgment. software-factory builds a packet in code (ranked costs,
 * failing tests, the slowest steps, improvements at their read-after day, its own deploys) and one read-only agent
 * answers at most five typed items. A `paths` step looks up every cited file; `guardThroughput` drops each item it
 * cannot hold to the packet and the checkouts. The agent reads only: software-factory files. A failed agent fails the run.
 */
export function createFactoryThroughput(deps: ThroughputDeps): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_THROUGHPUT_WORKFLOW_ID,
    version: FACTORY_THROUGHPUT_VERSION,
    input: FactoryThroughputInput,
    output: FactoryThroughputOutput,
    async run(ctx, { packet }) {
      const draft = await judge(ctx, deps, packet)
      // Journaled: a replay holds the answer to what the checkouts held when the agent answered.
      const looks = await ctx.step('paths', () => lookRepos(draft, packet))
      // Outside the step: an answer journaled before a guard existed is held to it on replay too.
      return guardThroughput(draft, packet, looks)
    },
  })
  return {
    workflow,
    summary:
      "The Throughput Engineer's judgment: at most five typed items (file, next-lever, revert-ask, mute-finder, owner-report) over the packet software-factory built, from a read-only agent over the repos' checkouts; the packet JSON comes on stdin",
    cli: { stdin: 'packet', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: THROUGHPUT_AGENT, route: 'factory.throughput' }],
  }
}
