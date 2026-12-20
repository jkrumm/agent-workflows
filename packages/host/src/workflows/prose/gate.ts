import { splitDropped } from '@agent-workflows/capabilities'
import {
  addedContent,
  detectFormat,
  detectLanguage,
  formatViolation,
  type LintFinding,
  leftFenceOpen,
  lintProse,
  lostContent,
  type ProseFormat,
  type ProseLanguage,
  wordsOutsideExamples,
} from './lint.ts'

/** Findings per rule. */
function countByRule(findings: LintFinding[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const f of findings) counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1)
  return counts
}

/**
 * The first rule the rewrite has more findings of than the original, as "rule: after > before", or null when no rule
 * got worse. A swap (one finding fixed, a different rule introduced) keeps the total level and is still a regression.
 */
function worsenedRule(before: LintFinding[], after: LintFinding[]): string | null {
  const baseline = countByRule(before)
  for (const [rule, count] of countByRule(after)) {
    const was = baseline.get(rule) ?? 0
    if (count > was) return `${rule}: ${count} > ${was}`
  }
  return null
}

/**
 * Whether a rewrite may replace the draft: it stays in the draft's format, keeps every fenced block, URL and wikilink
 * target, adds none, is no longer than the draft (words outside fenced code and `>` lines), and no lint rule got worse. `reason` is why it may not (agent-gateway's `judgeRewrite`, verbatim
 * in its decisions and its reason strings).
 */
function judgeRewrite(
  original: string,
  candidate: string,
  before: LintFinding[],
  language: ProseLanguage,
  format: ProseFormat,
  lengthRule: boolean,
): { reason: string | null; relint: LintFinding[] } {
  const relint = lintProse(candidate, language)
  const wrongFormat = formatViolation(format, candidate)
  if (wrongFormat) return { reason: wrongFormat, relint }
  if (leftFenceOpen(original, candidate)) return { reason: 'rewrite left a code fence open', relint }
  const lost = lostContent(original, candidate)
  if (lost) return { reason: `rewrite lost ${lost}`, relint }
  const added = addedContent(original, candidate)
  if (added) return { reason: `rewrite added ${added}`, relint }
  const [was, is] = lengthRule ? [wordsOutsideExamples(original), wordsOutsideExamples(candidate)] : [0, 0]
  if (is > was) return { reason: `rewrite is longer than the draft (${is} words against ${was})`, relint }
  const worsened = worsenedRule(before, relint)
  if (worsened) return { reason: `rewrite has more lint findings (${worsened})`, relint }
  return { reason: null, relint }
}

export interface GateVerdict {
  kept: 'rewrite' | 'original'
  /** What the caller writes: the judged (trimmed) rewrite when kept, else the original exactly as given. */
  text: string
  reason?: string
  language: ProseLanguage
  format: ProseFormat
  before: LintFinding[]
  after: LintFinding[]
  /** The facts the writer says it dropped; empty when it listed none or the original was kept. */
  dropped: string[]
  /** Every `[NEED: …]` marker of `text`: a fact the reader needs and the source lacks. Reported, never refused. */
  needs: string[]
}

const NEED_MARKER = /\[NEED:[^\]]*\]/g

const needsOf = (text: string) => text.match(NEED_MARKER) ?? []

/**
 * The keep gate over a new text, with no draft to compare it with: only lint applies, so the rewrite is kept and its
 * findings are reported for the session to fix. An empty text, or one that leaves a fence open (lint would skip the rest
 * as code), has no original to fall back to, so it throws.
 */
function keepNewText(input: { rewrite: string; language: ProseLanguage | 'auto' }): GateVerdict {
  const { text, dropped } = splitDropped(input.rewrite)
  if (!text) throw new Error('rewrite is empty')
  if (leftFenceOpen('', text)) throw new Error('rewrite left a code fence open')
  const language = input.language === 'auto' ? detectLanguage(text) : input.language
  const findings = lintProse(text, language)
  return {
    kept: 'rewrite',
    text,
    language,
    format: detectFormat(text),
    before: findings,
    after: findings,
    dropped,
    needs: needsOf(text),
  }
}

/**
 * The keep gate over a finished rewrite, as the pipeline ran it: the language and format come from the original, the
 * rewrite is trimmed, and an empty one keeps the original. `after` is the rewrite's own lint, kept or not (an empty rewrite has none: the
 * original's).
 */
export function keepGate(input: {
  /** Left out for a new text: the rewrite is then judged by lint alone. */
  original?: string
  rewrite: string
  language: ProseLanguage | 'auto'
  /** False for a caller with a length band of its own (the vault steward); a prose rewrite keeps the default. */
  lengthRule?: boolean
}): GateVerdict {
  if (input.original === undefined) return keepNewText({ rewrite: input.rewrite, language: input.language })
  const language = input.language === 'auto' ? detectLanguage(input.original) : input.language
  const format = detectFormat(input.original)
  const before = lintProse(input.original, language)
  // The writer may end its answer with a `---` rule and a `Dropped:` list: judge the text above it.
  const { text: rewrite, dropped } = splitDropped(input.rewrite)
  if (!rewrite) {
    return {
      kept: 'original',
      text: input.original,
      reason: 'rewrite is empty',
      language,
      format,
      before,
      after: before,
      dropped: [],
      needs: needsOf(input.original),
    }
  }
  const verdict = judgeRewrite(input.original, rewrite, before, language, format, input.lengthRule ?? true)
  const text = verdict.reason ? input.original : rewrite
  return {
    kept: verdict.reason ? 'original' : 'rewrite',
    text,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    language,
    format,
    before,
    after: verdict.relint,
    dropped: verdict.reason ? [] : dropped,
    needs: needsOf(text),
  }
}
