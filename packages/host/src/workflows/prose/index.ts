import { defineWorkflow } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { keepGate } from './gate.ts'
import { ProseGateInput, ProseGateOutput } from './schema.ts'

const PROSE_GATE_VERSION = '2026-12-20.1'

const byRule = (findings: { rule: string }[]): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const f of findings) counts[f.rule] = (counts[f.rule] ?? 0) + 1
  return counts
}

/**
 * `prose-gate` (concept §10): the keep decision on a text the caller's own writer produced, with or without the draft it
 * replaces. Code only, no model.
 */
export function createProseWorkflows(): HostWorkflow[] {
  const gate = defineWorkflow({
    id: 'prose-gate',
    version: PROSE_GATE_VERSION,
    input: ProseGateInput,
    output: ProseGateOutput,
    run(ctx, input) {
      // A new step id: the answer gained `dropped` and `needs`, so a run resumed on this release never reads the old shape.
      return ctx.step('judge', () => {
        const verdict = keepGate({ original: input.original, rewrite: input.rewrite, language: input.language })
        const tally = (findings: { rule: string }[]) => ({ count: findings.length, byRule: byRule(findings) })
        return {
          kept: verdict.kept,
          text: verdict.text,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          language: verdict.language,
          format: verdict.format,
          lint: { before: tally(verdict.before), after: tally(verdict.after) },
          dropped: verdict.dropped,
          needs: verdict.needs,
        }
      })
    },
  })

  return [
    {
      workflow: gate,
      summary:
        'Decide whether a rewrite may replace the draft: format, fences, URLs, wikilinks, lint (no model, cost 0); with no original it checks lint only',
      cli: { stdin: 'rewrite', defaultFormat: 'json' },
    },
  ]
}
