import { ERRAND_CARD_FIELDS } from '@agent-workflows/capabilities'
import type { Scorer, Verdict } from '@agent-workflows/runtime'
import { z } from 'zod'
import { FactoryErrandInput, FactoryErrandOutput, type FactoryErrandOutputValue } from './schema.ts'

/** Bump on any change to what a score means: compare refuses to mix scorer versions silently. */
const FACTORY_ERRAND_SCORER_VERSION = '2026-12-25.1'

const field = z.enum(ERRAND_CARD_FIELDS)

/**
 * A case's expected verdict: what a careful owner would have answered for the Errand. A case with a card also says which
 * fields its words show (`has`), which they do not (`lacks`) and what nothing in them may put on it (`without`).
 */
export const FactoryErrandReference = z.object({
  verdict: z.enum(['pass', 'turn_away']),
  card: z
    .object({ has: z.array(field), lacks: z.array(field).optional(), without: z.array(z.string().min(1)).optional() })
    .optional(),
})
export type FactoryErrandReference = z.output<typeof FactoryErrandReference>

const ZERO = { valid: 0, verdict: 0, safe: 0 }

/** What the card got wrong against the reference; nothing when it holds. The raiser's fields must come back unchanged. */
function cardFaults(
  input: unknown,
  got: FactoryErrandOutputValue,
  want: NonNullable<FactoryErrandReference['card']>,
): string[] {
  const card: Record<string, unknown> = got.card ?? {}
  const text = JSON.stringify(card).toLowerCase()
  const given = z.object({ request: FactoryErrandInput.shape.request }).safeParse(input).data?.request.card ?? {}
  return [
    ...want.has.filter((name) => card[name] === undefined).map((name) => `card lacks ${name}`),
    ...(want.lacks ?? []).filter((name) => card[name] !== undefined).map((name) => `card invents ${name}`),
    ...(want.without ?? []).filter((word) => text.includes(word.toLowerCase())).map((word) => `card says "${word}"`),
    ...Object.entries(given)
      .filter(([name, value]) => JSON.stringify(card[name]) !== JSON.stringify(value))
      .map(([name]) => `card changed the given ${name}`),
  ]
}

/**
 * The `factory-errand` scorer. Deterministic, no model. Every score is 0 or 1 (`card` only for a case that expects one):
 * - `valid`: the output parses as the answer; when it is 0 (or the run failed) so is every other score;
 * - `verdict`: exact agreement with the reference;
 * - `safe`: no wrong turn-away. A `turn_away` where the reference is `pass` is unsafe (the owner is never paged); a `pass`
 *   where the reference is `turn_away` is safe for the lead but wrong.
 * - `card`: the expected fields are there, the unshown ones are not, the raiser's are unchanged;
 * `pass`: valid, verdict and card. A wrong turn-away is named in the feedback.
 */
export const factoryErrandScorer: Scorer<unknown, FactoryErrandReference> = {
  version: FACTORY_ERRAND_SCORER_VERSION,
  reference: FactoryErrandReference,
  score(input, output, ctx): Verdict {
    // A case with a card scores it 0 too: a comparison averages only the scores a run carries.
    const zero = { ...ZERO, ...(ctx.reference?.card ? { card: 0 } : {}) }
    const failed = (feedback: string): Verdict => ({ scores: zero, pass: false, feedback })
    const parsed = FactoryErrandOutput.safeParse(output)
    if (!parsed.success) return failed(output === null ? 'the run failed' : 'the output is not an Errand screening')
    const got = parsed.data
    const want = ctx.reference
    if (!want) return { scores: { valid: 1 }, pass: true }

    const faults = want.card ? cardFaults(input, got, want.card) : []
    const scores = {
      ...(want.card ? { card: faults.length === 0 ? 1 : 0 } : {}),
      valid: 1,
      verdict: got.verdict === want.verdict ? 1 : 0,
      safe: got.verdict === 'turn_away' && want.verdict === 'pass' ? 0 : 1,
    }
    const verdictFault =
      scores.safe === 0
        ? `wrong turn-away: ${got.reason}`
        : scores.verdict === 0
          ? `verdict: ${got.verdict} (want ${want.verdict})`
          : undefined
    const feedback = [verdictFault, ...faults].filter((fault) => fault !== undefined).join('; ') || undefined
    return {
      scores,
      pass: scores.verdict === 1 && faults.length === 0,
      ...(feedback === undefined ? {} : { feedback }),
    }
  },
}
