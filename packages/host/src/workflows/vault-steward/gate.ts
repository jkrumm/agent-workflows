import { splitFrontmatter } from './frontmatter.ts'
import { keepGate } from '../prose/gate.ts'

/** A rewrite keeps the page's size inside this band: below it information went, above it something was appended. */
export const MIN_KEPT = 0.75
export const MAX_GROWN = 1.1

const size = (text: string) => text.replace(/\s+/g, '').length
const driftOk = (text: string) => splitFrontmatter(text).frontmatter.match(/^drift-ok:.*(?:\n[ \t-].*)*/m)?.[0] ?? ''

/** Markdown link and image targets, inline and reference-style: the keep gate's URL check sees no relative one. */
const TARGETS = [
  // `<…>` up to its `>`, else up to a space or the closing parenthesis, one level of parentheses allowed.
  /\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+)/g,
  /^[ \t]*\[[^\]^]+\]:[ \t]*(<[^>\n]*>|\S+)/gm,
]
const targets = (text: string) =>
  TARGETS.flatMap((re) => [...text.matchAll(re)].map((m) => m[1] as string))
    .sort()
    .join('\n')
const MONTH =
  '(?:January|February|March|April|May|June|July|August|September|October|November|December|Januar|Februar|März|Mai|Juni|Juli|Oktober|Dezember)'
/** Real dates only: `2026-08-01`, `2026-08`, `01.08.2026`, `8. August 2026`, `August 8, 2026`. A port or a range is none. */
const DATE = new RegExp(
  [
    '(?<![\\d-])(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\\d|3[01]))?(?![\\d-])',
    '(?<![\\d.])(?:0?[1-9]|[12]\\d|3[01])\\.(?:0?[1-9]|1[0-2])\\.(?:19|20)\\d{2}(?!\\d)',
    `(?:(?<![\\d.,])\\d{1,2}\\.? )?\\b${MONTH}(?: \\d{1,2},)? (?:19|20)\\d{2}(?!\\d)`,
  ].join('|'),
  'g',
)
/** Dates are what a history or status fix removes; every other number is a fact the page keeps. */
const numbers = (text: string): string[] => text.replace(DATE, '').match(/\d+(?:[.,]\d+)*/g) ?? []
/** A number the candidate has fewer of. A `repeat` fix may drop a second copy, never the last one. */
const lostNumber = (original: string, candidate: string, repeat: boolean): string | undefined => {
  const left = numbers(candidate)
  return numbers(original).find((n) => {
    const at = left.indexOf(n)
    if (at < 0) return true
    if (!repeat) left.splice(at, 1)
    return false
  })
}
/** The one check about the frontmatter itself; for every other the frontmatter stays byte for byte. */
const FRONTMATTER_CHECK = 'tree'

/** Why a rewritten page may not replace the original, or null. Deterministic: nobody reviews the patch after it. */
export function refusePatch(original: string, candidate: string, checks: readonly string[]): string | null {
  if (candidate.trim() === original.trim()) return 'the rewrite changes nothing'
  const ratio = size(candidate) / Math.max(1, size(original))
  if (ratio < MIN_KEPT) return `the rewrite drops too much of the page (${Math.round(ratio * 100)} % left)`
  if (ratio > MAX_GROWN) return `the rewrite appends instead of rewriting (${Math.round(ratio * 100)} % of the page)`
  const [was, is] = [original, candidate].map((page) => splitFrontmatter(page).frontmatter.trimEnd())
  if (was && !is) return 'the rewrite lost the frontmatter'
  if (was !== is && !checks.includes(FRONTMATTER_CHECK)) return 'the rewrite changes the frontmatter'
  if (driftOk(original) !== driftOk(candidate)) return 'the rewrite changes drift-ok'
  if (targets(original) !== targets(candidate)) return 'the rewrite lost or added a link target'
  const gone = lostNumber(original, candidate, checks.includes('repeat'))
  if (gone) return `the rewrite lost the number ${gone}`
  // The prose keep gate: format, fences, URLs and wikilinks kept and none added, no lint rule worse. Its word-count rule
  // is off: the steward's own band (MIN_KEPT, MAX_GROWN) above is its length rule.
  const verdict = keepGate({ original, rewrite: candidate, language: 'auto', lengthRule: false })
  return verdict.reason ? `prose gate: ${verdict.reason}` : null
}
