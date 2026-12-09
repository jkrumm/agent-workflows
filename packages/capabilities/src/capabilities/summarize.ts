import { z } from 'zod'
import { complete, type LlmDeps } from '../llm/model-call.ts'
import { defineCapability } from '../procedure.ts'

const summarizeInput = z.object({
  text: z.string().min(1).describe('The text to summarize'),
  maxWords: z.int().min(10).max(1000).default(100).describe('Upper bound for the summary length'),
  style: z.enum(['paragraph', 'bullets']).default('paragraph').describe('Prose paragraph or a bullet list'),
})

const summarizeOutput = z.object({ summary: z.string() })

const SYSTEM =
  'You summarize text faithfully. Keep what matters, drop what does not, add nothing the text does not say. ' +
  'Write the summary in the language of the text: a German text gets a German summary, an English text an English one. ' +
  'Reply with the summary only: no preamble, no title, no commentary about the task.'

export const createSummarize = (deps: LlmDeps) =>
  defineCapability({
    id: 'llm.summarize',
    summary: 'Summarize a text with the cheap summarize route',
    input: summarizeInput,
    output: summarizeOutput,
    cli: { positional: ['text'], stdin: 'text', plainField: 'summary' },
    async handler({ text, maxWords, style }, ctx) {
      const shape = style === 'bullets' ? 'a short bullet list' : 'one paragraph'
      // The text leads and ends the cached prefix; the per-call shape and length follow it, so a second summary of the same
      // text reads the first one's cache.
      const document = `<text>\n${text}\n</text>`
      const { text: summary } = await complete(deps, {
        routeId: 'cheap.summarize',
        system: SYSTEM,
        prompt: `${document}\n\nSummarize the text above as ${shape} of at most ${maxWords} words, in the language of the text.`,
        cacheBreaks: [document.length],
        ctx,
      })
      return { summary }
    },
  })
