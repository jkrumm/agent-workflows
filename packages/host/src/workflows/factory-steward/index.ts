import { guardSteward } from '@agent-workflows/capabilities'
import { defineWorkflow } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import type { HostRegistry } from '../index.ts'
import { factoryStewardScorer } from './scorer.ts'
import { FactoryStewardInput, FactoryStewardOutput } from './schema.ts'

const FACTORY_STEWARD_WORKFLOW_ID = 'factory-steward'
const FACTORY_STEWARD_VERSION = '2026-11-30.1'

/** The one capability the workflow calls; any registry that has `factory.steward` fits. */
export type StewardCaller = Pick<HostRegistry, 'call'>

/**
 * `factory-steward`: software-factory's supervisor asks what a stalled Issue needs when its own rules do not say. One
 * journaled step, one tool-free `factory.steward` call on its route; the answer is schema-checked and then held to
 * `guardSteward`. A step that fails fails the run; the guard turns an answer it refuses into `none`.
 */
export function createFactorySteward(deps: { registry: StewardCaller }): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_STEWARD_WORKFLOW_ID,
    version: FACTORY_STEWARD_VERSION,
    input: FactoryStewardInput,
    output: FactoryStewardOutput,
    scorer: factoryStewardScorer,
    async run(ctx, { stall }) {
      // `steward-2`: the answer's shape changed, so an answer journaled in the old shape is never replayed into this one.
      const answer = await ctx.step('steward-2', ({ callContext }) =>
        deps.registry.call('factory.steward', stall, callContext),
      )
      // Outside the step: an answer journaled before the guard existed is held to it on replay too.
      return guardSteward(answer, stall)
    },
  })
  return {
    workflow,
    summary: 'Decide the one action that ends a stalled Issue’s stall; the stall JSON comes on stdin',
    cli: { stdin: 'stall', defaultFormat: 'json', serverOnly: true },
  }
}
