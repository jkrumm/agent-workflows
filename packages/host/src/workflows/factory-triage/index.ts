import { guardTriage } from '@agent-workflows/capabilities'
import { defineWorkflow } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import type { HostRegistry } from '../index.ts'
import { FactoryTriageInput, FactoryTriageOutput } from './schema.ts'
import { factoryTriageScorer } from './scorer.ts'

const FACTORY_TRIAGE_WORKFLOW_ID = 'factory-triage'
const FACTORY_TRIAGE_VERSION = '2026-12-20.1'

/** The one capability the workflow calls; any registry that has `factory.triage` fits. */
export type TriageCaller = Pick<HostRegistry, 'call'>

/**
 * `factory-triage`: software-factory's triage asks, when deterministic matching is unsure, whether a signal amends an open
 * Issue (mode `amend`), and what kind and size a new Issue is (mode `settle`). One journaled step, one tool-free
 * `factory.triage` call on its route; the answer is schema-checked and then held to `guardTriage`: only Issues the request
 * showed. A failing step fails the run.
 */
export function createFactoryTriage(deps: { registry: TriageCaller }): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_TRIAGE_WORKFLOW_ID,
    version: FACTORY_TRIAGE_VERSION,
    input: FactoryTriageInput,
    output: FactoryTriageOutput,
    scorer: factoryTriageScorer,
    async run(ctx, { request }) {
      // A new step id: the answer's shape changed on 2026-12-20, so a run journaled under `triage` keeps its old answer.
      const answer = await ctx.step('triage-2', ({ callContext }) =>
        deps.registry.call('factory.triage', { request }, callContext),
      )
      // Outside the step: an answer journaled before the guard existed is held to it on replay too.
      return guardTriage(answer, request)
    },
  })
  return {
    workflow,
    summary:
      'Match a signal to an open Issue or a recently closed one, or give a new Issue its kind and size; the request JSON comes on stdin',
    cli: { stdin: 'request', defaultFormat: 'json', serverOnly: true },
  }
}
