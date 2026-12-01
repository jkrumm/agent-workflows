import type { ResolvedRoute } from '@agent-workflows/routes'
import { fallbackRoute } from '@agent-workflows/routes'
import { z } from 'zod'
import { CapabilityError } from '../errors.ts'
import { completeJson, type LlmDeps, resolve } from '../llm/model-call.ts'
import { defineCapability } from '../procedure.ts'
import {
  buildReviewPrompt,
  fenceNonce,
  PROSE_FORMATS,
  PROSE_LANGUAGES,
  PROSE_MEDIUMS,
  PROSE_REGISTERS,
} from './prose-prompts.ts'

export const MAX_PROSE_TEXT_CHARS = 60_000
export const MAX_PROSE_BRIEF_CHARS = 2_000
export const MAX_PROSE_CONTEXT_CHARS = 8_000

const PROSE_CRITERIA = [
  'verdict_first',
  'structure',
  'no_repetition',
  'concision',
  'precision',
  'clarity',
  'visual_fit',
  'naturalness',
  'engagement',
] as const
/** Notes may also carry `invented_content`, a finding with no score of its own. */
const NOTE_CRITERIA = [...PROSE_CRITERIA, 'invented_content'] as const

const SCORE = z.number().int().min(1).max(5)

const REVIEW = z.object({
  scores: z.object({
    verdict_first: SCORE.optional(),
    structure: SCORE,
    no_repetition: SCORE,
    concision: SCORE,
    precision: SCORE,
    clarity: SCORE,
    visual_fit: SCORE,
    naturalness: SCORE,
    engagement: SCORE,
  }),
  notes: z.array(z.object({ criterion: z.enum(NOTE_CRITERIA), note: z.string().min(1).max(400) })).max(30),
  visualSuggestions: z
    .array(
      z.object({
        kind: z.enum(['table', 'diagram', 'chart', 'code', 'image']),
        shows: z.string().min(1).max(300),
        where: z.string().min(1).max(200),
      }),
    )
    .max(8),
})

/**
 * What this call asks for, with no optional field (an optional one on the structured-output wire can end up inside the
 * string written before it): `verdict_first` is required when the draft leads with its verdict, and absent otherwise.
 */
const reviewSchema = (verdictFirst: boolean) =>
  REVIEW.extend({
    scores: verdictFirst
      ? REVIEW.shape.scores.required({ verdict_first: true })
      : REVIEW.shape.scores.omit({ verdict_first: true }),
  })

/**
 * The review fields, not a prompt: the capability builds the fenced reviewer prompt itself (a fresh random fence per
 * call), so nothing reachable over HTTP or the CLI is a free prompt on the paid reviewer seat.
 */
const proseReviewInput = z.object({
  text: z
    .string()
    .max(MAX_PROSE_TEXT_CHARS)
    .refine((text) => text.trim() !== '', { message: 'text must not be empty or whitespace only' })
    .describe('The draft under review'),
  medium: z.enum(PROSE_MEDIUMS).describe('Where the text will be read'),
  register: z.enum(PROSE_REGISTERS).describe('Reader register'),
  language: z.enum(PROSE_LANGUAGES).describe('The draft’s language, already resolved (no `auto`)'),
  // Not `format`: that is the CLI's own output flag (RESERVED_FLAGS).
  draftFormat: z.enum(PROSE_FORMATS).describe('The draft’s format'),
  verdictFirst: z
    .boolean()
    .default(true)
    .describe('false: the author builds criteria → candidates → verdict; the answer carries no verdict_first score'),
  brief: z.string().max(MAX_PROSE_BRIEF_CHARS).optional().describe('The audience or goal; fenced as data'),
  context: z.string().max(MAX_PROSE_CONTEXT_CHARS).optional().describe('The surrounding outline; fenced as data'),
})

const proseReviewOutput = REVIEW.extend({ model: z.string() })
export type ProseReviewInput = z.input<typeof proseReviewInput>
export type ProseReviewOutput = z.output<typeof proseReviewOutput>

/** Any model of the writer's lab: the calling Claude Code session is always Anthropic, by family name or vendor prefix. */
const WRITER_LAB = /claude|anthropic|opus|sonnet|haiku|fable/i

/** The review call speaks the OpenAI chat wire; any other wire (an agent harness, an Anthropic wire) is not this seat. */
const REVIEW_WIRE = 'iu-openai'

/**
 * Why a review route (primary and fallback) may not carry the review, or null: a model of the writer's lab, or a wire
 * other than the OpenAI chat wire (so never an Anthropic wire, never an agent harness).
 */
export function reviewRouteRefusal(route: ResolvedRoute): string | null {
  const fallback = fallbackRoute(route)
  for (const [which, r] of [
    ['route', route],
    ['fallback', fallback],
  ] as const) {
    if (!r) continue
    if (WRITER_LAB.test(r.model))
      return `prose.review: ${which} model ${r.model} is from the writer's lab (the calling session is Anthropic); the reviewer must be a different lab`
    if (r.wire !== REVIEW_WIRE)
      return `prose.review: ${which} wire "${r.wire}" is not the OpenAI chat wire (the review is a single cross-lab call)`
  }
  return null
}

function refuseUnfitRoute(route: ResolvedRoute) {
  const refusal = reviewRouteRefusal(route)
  if (refusal) throw new CapabilityError('NOT_CONFIGURED', refusal)
}

/**
 * Refuses an unfit review route (the writer's lab, another wire) of the table, at definition time: a reviewer from the
 * writer's own lab is the same-lab review the cross-lab rule exists to prevent. An arm's patch is checked on each call.
 */
function assertCrossLab() {
  let route: ResolvedRoute
  try {
    route = resolve('prose.review')
  } catch (error) {
    if (error instanceof CapabilityError) return
    throw error
  }
  refuseUnfitRoute(route)
}

export const createProseReview = (deps: LlmDeps) => {
  assertCrossLab()
  return defineCapability({
    id: 'prose.critique',
    summary:
      'The cross-lab prose reviewer: one non-agentic call that scores a draft and returns notes (route prose.review)',
    input: proseReviewInput,
    output: proseReviewOutput,
    // Not `agw prose critique`: `agw prose` is the review workflow.
    cli: { command: ['prose-critique'], stdin: 'text', defaultFormat: 'json' },
    async handler({ text, medium, register, language, draftFormat, verdictFirst, brief, context }, ctx) {
      // On the resolved route, the run's arm applied, primary and fallback: an arm moving the seat is refused too.
      refuseUnfitRoute(resolve('prose.review', ctx))
      const prompt = buildReviewPrompt({
        text,
        medium,
        register,
        language,
        format: draftFormat,
        verdictFirst,
        brief,
        context,
        nonce: fenceNonce([text, brief, context]),
      })
      const { data, route } = await completeJson(deps, {
        routeId: 'prose.review',
        prompt,
        schema: reviewSchema(verdictFirst),
        effort: 'medium',
        ctx,
      })
      // Code, not the reviewer's compliance, decides that a deliberate build-up gets no verdict score or note (the
      // schema of such a call has no `verdict_first`, so the parse already strips a score).
      const notes = verdictFirst ? data.notes : data.notes.filter((n) => n.criterion !== 'verdict_first')
      return { scores: data.scores, notes, visualSuggestions: data.visualSuggestions, model: route.model }
    },
  })
}
