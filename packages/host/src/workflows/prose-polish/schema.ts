import {
  MAX_PROSE_BRIEF_CHARS,
  MAX_PROSE_CONTEXT_CHARS,
  MAX_PROSE_TEXT_CHARS,
  PROSE_FORMATS,
  PROSE_LANGUAGES,
  PROSE_MEDIUMS,
  PROSE_REGISTERS,
} from '@agent-workflows/capabilities'
import { z } from 'zod'

/** A draft, where it is read, and the optional audience, register and context: the fields of `prose`. */
export const ProsePolishInput = z
  .object({
    text: z
      .string()
      .max(MAX_PROSE_TEXT_CHARS)
      .refine((text) => text.trim() !== '', { message: 'text must not be empty or whitespace only' })
      .describe('The draft to improve. Fenced code is kept as written; the words around it are rewritten.'),
    medium: z
      .enum(PROSE_MEDIUMS)
      .describe('Where the text will be read: article, vault, landing, ui, chat, docs or briefing.'),
    language: z
      .enum(['en', 'de', 'auto'])
      .default('auto')
      .describe('Language of the draft. `auto` detects it by stopword count.'),
    register: z
      .enum(PROSE_REGISTERS)
      .optional()
      .describe(
        'Reader register: peer-technical (a fellow engineer), broad (any reader) or personal. ' +
          'Defaults from `medium` (article/vault/docs → peer-technical, briefing/landing/ui → broad, chat → personal).',
      ),
    brief: z
      .string()
      .max(MAX_PROSE_BRIEF_CHARS)
      .optional()
      .describe("Optional audience or goal, e.g. 'the on-call engineer deciding whether to roll back'."),
    verdictFirst: z
      .boolean()
      .default(true)
      .describe(
        'Lead with the conclusion (default). false: the author deliberately builds criteria → candidates → verdict; ' +
          'the writer keeps the order and hoists no recommendation.',
      ),
    context: z
      .string()
      .max(MAX_PROSE_CONTEXT_CHARS)
      .optional()
      .describe(
        'Optional outline or TLDR of the surrounding document, for consistency only: shown to the writer as read-only ' +
          'data, never rewritten or quoted into the output.',
      ),
  })
  .strict()
export type ProsePolishInputValue = z.output<typeof ProsePolishInput>

const Finding = z.object({ rule: z.string(), line: z.number().int(), excerpt: z.string() })

export const ProsePolishOutput = z.object({
  kept: z.enum(['rewrite', 'original']),
  text: z
    .string()
    .describe('The text to write: the judged (trimmed) rewrite when it is kept, else the original exactly as given'),
  reason: z
    .string()
    .optional()
    .describe('Why the original was kept, when it was: the keep gate, the writer, or a fact the draft lacks'),
  language: z.enum(PROSE_LANGUAGES),
  format: z.enum(PROSE_FORMATS),
  mediumNote: z.string().describe('One line on what the chosen `medium` changes'),
  lint: z.object({
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative().describe('The rewrite’s findings when it was kept, else the original’s'),
    findings: z.array(Finding).describe('The findings that remain in `text`'),
  }),
  needs: z
    .array(z.string())
    .describe('The `[NEED: …]` markers of a rewrite the keep gate passed: the original is kept when there is one'),
  sheet: z.string().describe('The sheet the writer wrote from; empty when none could be made'),
  models: z.object({ writer: z.string().describe('Empty when no call answered') }),
  cost: z.number().nullable().describe('USD for the sheet and the writer call; null when neither was priced'),
})
export type ProsePolishOutputValue = z.output<typeof ProsePolishOutput>
