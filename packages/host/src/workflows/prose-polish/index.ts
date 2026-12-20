import {
  type CallOptions,
  DEFAULT_REGISTER,
  MEDIUM_NOTE,
  type ProseWriteInput,
  type ProseWriteOutput,
  type Usage,
} from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { keepGate } from '../prose/gate.ts'
import { detectFormat, detectLanguage, lintProse, wordsOutsideExamples } from '../prose/lint.ts'
import { checkVoiceGuide } from '../prose/voice.ts'
import { prosePolishScorer } from './scorer.ts'
import {
  ProsePolishInput,
  type ProsePolishInputValue,
  ProsePolishOutput,
  type ProsePolishOutputValue,
} from './schema.ts'

const PROSE_POLISH_WORKFLOW_ID = 'prose-polish'
export const PROSE_POLISH_VERSION = '2026-12-20.1'

/** The capability the polish calls; any registry that has `prose.write` fits. */
export type PolishCaller = {
  call(id: 'prose.write', input: ProseWriteInput, options?: CallOptions): Promise<ProseWriteOutput>
}

export interface PolishDeps {
  registry: PolishCaller
  /** Where `AGW_VOICE_PATH` is read from. Default `process.env`. */
  env?: Record<string, string | undefined>
}

/** USD summed over the calls of one step as agent-gateway summed its two calls: unpriced calls count 0 unless none was priced. */
function costTally() {
  let total: number | null = null
  return {
    add(usage: Usage) {
      if (usage.cost !== null) total = (total ?? 0) + usage.cost
    },
    get total() {
      return total
    },
  }
}

/**
 * The polish itself, as steps of the calling run: `prose`'s lint, one call of the `prose.write` capability (a sheet made
 * from the draft, a writer that sees only the sheet) and the keep gate. A missing voice guide or a failed call fails the
 * run before a bad page is kept; unusable writer content, a drained credit or a fact the writer says it lacks keeps the
 * original with the reason.
 */
export async function polishDraft(
  ctx: Ctx,
  input: ProsePolishInputValue,
  deps: PolishDeps,
): Promise<ProsePolishOutputValue> {
  const { registry } = deps
  const env = deps.env ?? process.env
  const plan = await ctx.step('lint', () => {
    const language = input.language === 'auto' ? detectLanguage(input.text) : input.language
    return { language, format: detectFormat(input.text), findings: lintProse(input.text, language) }
  })
  // A missing voice guide fails before any spend: the writer would have nothing to write in.
  await ctx.step('voice', () => checkVoiceGuide(env))

  const written = await ctx.step('compose', async ({ callContext }) => {
    const tally = costTally()
    const out = await registry.call(
      'prose.write',
      {
        text: input.text,
        medium: input.medium,
        register: input.register ?? DEFAULT_REGISTER[input.medium],
        language: plan.language,
        draftFormat: plan.format,
        verdictFirst: input.verdictFirst,
        words: Math.max(1, wordsOutsideExamples(input.text)),
        ...(input.brief ? { brief: input.brief } : {}),
        ...(input.context ? { context: input.context } : {}),
      },
      {
        ...callContext,
        addUsage: (usage) => {
          tally.add(usage)
          callContext.addUsage(usage)
        },
      },
    )
    return { ...out, cost: tally.total }
  })

  const verdict = await ctx.step('judge', () => {
    const original = (reason: string, needs: string[] = []) => ({
      kept: 'original' as const,
      text: input.text,
      reason,
      after: plan.findings,
      needs,
    })
    if (written.failure) return original(written.failure)
    const gated = keepGate({ original: input.text, rewrite: written.text, language: plan.language })
    if (gated.kept === 'original') return original(gated.reason ?? 'the keep gate refused the rewrite')
    // No session is there to fill a marker, and the caller writes `text` straight into a file.
    if (gated.needs.length > 0)
      return original(`the rewrite needs a fact the draft lacks: ${gated.needs.join(', ')}`, gated.needs)
    return { kept: gated.kept, text: gated.text, after: gated.after, needs: [] }
  })

  return {
    kept: verdict.kept,
    text: verdict.text,
    ...('reason' in verdict ? { reason: verdict.reason } : {}),
    language: plan.language,
    format: plan.format,
    mediumNote: MEDIUM_NOTE[input.medium],
    lint: { before: plan.findings.length, after: verdict.after.length, findings: verdict.after },
    needs: verdict.needs,
    sheet: written.sheet,
    models: { writer: written.model },
    cost: written.cost,
  }
}

/**
 * `prose-polish`: the full prose pass for callers with no Claude Code session (Hermes). Inside Claude Code
 * the prose skill writes with a subagent on Max and this workflow is not used.
 */
export function createProsePolish(deps: PolishDeps): HostWorkflow {
  const polish = defineWorkflow({
    id: PROSE_POLISH_WORKFLOW_ID,
    version: PROSE_POLISH_VERSION,
    input: ProsePolishInput,
    output: ProsePolishOutput,
    scorer: prosePolishScorer,
    run: (ctx, input) => polishDraft(ctx, input, deps),
  })

  return {
    workflow: polish,
    summary:
      'Make a sheet from the draft, write from the sheet alone on the prose.write seat and run the keep gate, for callers with no Claude Code session',
    cli: { positional: ['text'], stdin: 'text', defaultFormat: 'json' },
  }
}
