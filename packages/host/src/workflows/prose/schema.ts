import {
  MAX_PROSE_TEXT_CHARS as MAX_TEXT_CHARS,
  PROSE_FORMATS as FORMATS,
  PROSE_LANGUAGES as LANGUAGES,
} from '@agent-workflows/capabilities'
import { z } from 'zod'

const notBlank = (text: string) => text.trim() !== ''

const language = z.enum(['en', 'de', 'auto']).default('auto')

/** `prose.gate` input: the original (left out for a new text), the calling session's rewrite and how the text is read. */
export const ProseGateInput = z
  .object({
    original: z
      .string()
      .max(MAX_TEXT_CHARS)
      .refine(notBlank, { message: 'original must not be empty or whitespace only' })
      .optional()
      .describe('The draft as it was. Leave it out for a new text: the gate then checks lint only.'),
    rewrite: z
      .string()
      .max(MAX_TEXT_CHARS * 2)
      .describe('The rewrite to judge; with an original an empty one is valid and keeps the original'),
    language: language.describe(
      'Language of the draft. `auto` detects it from the original, or from the rewrite without one.',
    ),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.original === undefined && !notBlank(input.rewrite)) {
      ctx.addIssue({
        code: 'custom',
        path: ['rewrite'],
        message: 'rewrite must not be empty when there is no original',
      })
    }
  })
export type ProseGateInputValue = z.output<typeof ProseGateInput>

const LintTally = z.object({
  count: z.number().int().nonnegative(),
  byRule: z.record(z.string(), z.number().int()),
})

export const ProseGateOutput = z.object({
  kept: z.enum(['rewrite', 'original']),
  text: z
    .string()
    .describe('The text to write: the judged (trimmed) rewrite when it is kept, else the original exactly as given'),
  reason: z.string().optional().describe('Why the original was kept, when it was'),
  language: z.enum(LANGUAGES),
  format: z.enum(FORMATS),
  lint: z.object({ before: LintTally, after: LintTally }),
  dropped: z
    .array(z.string())
    .describe('The facts the writer listed as dropped, when the rewrite is kept; empty otherwise'),
  needs: z
    .array(z.string())
    .describe('Every `[NEED: …]` marker of `text`: a fact the reader needs that the source lacks'),
})
export type ProseGateOutputValue = z.output<typeof ProseGateOutput>
