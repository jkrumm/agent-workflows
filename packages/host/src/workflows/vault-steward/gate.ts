import { addedContent, lostContent } from '../prose/lint.ts'
import { splitFrontmatter } from '../narrative/sections.ts'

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
  const lost = lostContent(original, candidate)
  if (lost) return `the rewrite lost ${lost}`
  const added = addedContent(original, candidate)
  return added ? `the rewrite added ${added}` : null
}
