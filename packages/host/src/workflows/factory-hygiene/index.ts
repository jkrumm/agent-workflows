import { defineWorkflow, type Ctx } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { retryInvalid } from '../agent-steps.ts'
import { guardHygiene } from './guard.ts'
import { isRecord } from './living.ts'
import { buildHygienePrompt, hygieneNonce, SUBMIT_RESULT_RETRY } from './prompt.ts'
import { findEscapingLink, presentCandidates } from './scan.ts'
import { factoryHygieneScorer } from './scorer.ts'
import {
  FactoryHygieneInput,
  FactoryHygieneOutput,
  type FactoryHygieneOutputValue,
  type HygieneInput,
  hygieneNone,
} from './schema.ts'

const FACTORY_HYGIENE_WORKFLOW_ID = 'factory-hygiene'
const FACTORY_HYGIENE_VERSION = '2026-12-28.2'
const HYGIENE_AGENT = 'factory-hygiene'

/** One agent step and one retry with a `submit_result` directive; two invalid answers fail the call (and so close). */
async function review(ctx: Ctx, input: HygieneInput): Promise<FactoryHygieneOutputValue> {
  const prompt = buildHygienePrompt(input, hygieneNonce(input))
  // `allowDirectories`: the agent works in its compiled location, so the checkout is an external directory. Read-only is the
  // agent's own permissions (read, glob, grep: no shell, no edit, no network); no wall-clock ceiling, the idle watchdog only.
  const spec = {
    agent: HYGIENE_AGENT,
    output: FactoryHygieneOutput,
    options: { output: 'json', allowDirectories: [input.cwd] },
  }
  return retryInvalid(
    () => ctx.agent('review', { ...spec, prompt }),
    () => ctx.agent('review-retry', { ...spec, prompt, tail: SUBMIT_RESULT_RETRY }),
  )
}

/**
 * `factory-hygiene`: software-factory's hygiene loop sweeps each project weekly. The deterministic part stays in the factory;
 * this is the judgment that needs a model reading files: which living documents went stale against the code, and which
 * recently edited ones carry filler. One scan step (no link may leave the checkout), one step that drops records from the stale list, one agent step with read-only tools
 * over the request's `cwd`; the answer is schema-checked and held to `guardHygiene`. A failing step fails the run; a link that leaves the checkout is
 * refused with no findings before any session opens. A checkout that lost a candidate during the review also fails the run:
 * its owner removed it under the agent, so the answer covers only what was read before that.
 */
export function createFactoryHygiene(): HostWorkflow {
  const workflow = defineWorkflow({
    id: FACTORY_HYGIENE_WORKFLOW_ID,
    version: FACTORY_HYGIENE_VERSION,
    input: FactoryHygieneInput,
    output: FactoryHygieneOutput,
    scorer: factoryHygieneScorer,
    async run(ctx, { hygiene }) {
      const escape = await ctx.step('scan', async () => ({ link: await findEscapingLink(hygiene.cwd) }))
      if (escape.link !== null) return hygieneNone('hygiene unavailable: a link leaves the checkout')
      // A record cannot be stale, so the agent is not sent to read one; the slop list is read as it came.
      const { records } = await ctx.step('living', async () => ({
        records: await Promise.all(
          hygiene.stale.map(async (c) => ((await isRecord(hygiene.cwd, c.path)) ? c.path : null)),
        ),
      }))
      const living = { ...hygiene, stale: hygiene.stale.filter((c) => !records.includes(c.path)) }
      if (living.stale.length === 0 && living.slop.length === 0)
        return hygieneNone('no living document among the candidates')
      const listed = [...living.stale, ...living.slop].map((c) => c.path)
      const { present } = await ctx.step('candidates', async () => ({
        present: await presentCandidates(hygiene.cwd, listed),
      }))
      const answer = await review(ctx, living)
      // A step of its own: a replay gets the verdict of the time of the review, not of a checkout long since removed.
      const { gone } = await ctx.step('intact', async () => {
        const still = new Set(await presentCandidates(hygiene.cwd, present))
        return { gone: present.filter((path) => !still.has(path)).length }
      })
      if (gone > 0) throw new Error(`incomplete review: ${gone} candidate(s) left the checkout while it was being read`)
      // Outside the step: an answer journaled before the guard existed is held to it on replay too.
      return guardHygiene(answer, living)
    },
  })
  return {
    workflow,
    summary:
      'Find stale and filler documents in a read-only checkout, with read-only tools; the hygiene candidates JSON comes on stdin',
    cli: { stdin: 'hygiene', defaultFormat: 'json', serverOnly: true },
    agents: [{ agent: HYGIENE_AGENT, route: 'factory.hygiene' }],
  }
}
