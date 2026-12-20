import type { Scorer, Verdict } from '@agent-workflows/runtime'
import { z } from 'zod'
import { FactoryTriageOutput } from './schema.ts'

/** Bump on any change to what a score means: compare refuses to mix scorer versions silently. */
const FACTORY_TRIAGE_SCORER_VERSION = '2026-12-20.1'

/** A case's expected size of the work: small (an hour), medium (a session) or large (several sessions). */
export const FactoryTriageReference = z.object({
  size: z.enum(['small', 'medium', 'large']),
})
export type FactoryTriageReference = z.output<typeof FactoryTriageReference>

const ZERO = { valid: 0, size: 0 }

/**
 * The `factory-triage` scorer, for the `size` answer of settle cases. Deterministic, no model. Every score is 0 or 1:
 * - `valid`: the output parses as the answer; when it is 0 (or the run failed) so is every other score;
 * - `size`: exact agreement with the reference.
 * `pass`: size.
 */
export const factoryTriageScorer: Scorer<unknown, FactoryTriageReference> = {
  version: FACTORY_TRIAGE_SCORER_VERSION,
  reference: FactoryTriageReference,
  score(_input, output, ctx): Verdict {
    const failed = (feedback: string): Verdict => ({ scores: { ...ZERO }, pass: false, feedback })
    const parsed = FactoryTriageOutput.safeParse(output)
    if (!parsed.success) return failed(output === null ? 'the run failed' : 'the output is not a triage answer')
    const want = ctx.reference
    if (!want) return { scores: { valid: 1 }, pass: true }
    const got = parsed.data
    const scores = { valid: 1, size: got.size === want.size ? 1 : 0 }
    return {
      scores,
      pass: scores.size === 1,
      ...(scores.size === 1 ? {} : { feedback: `size: ${got.size ?? 'null'} (want ${want.size}): ${got.reason}` }),
    }
  },
}
