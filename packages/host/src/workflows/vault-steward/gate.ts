import { addedContent, lostContent } from '../prose/lint.ts'
import { splitFrontmatter } from '../narrative/sections.ts'

/** A rewrite keeps the page's size inside this band: below it information went, above it something was appended. */
export const MIN_KEPT = 0.75
export const MAX_GROWN = 1.1

const size = (text: string) => text.replace(/\s+/g, '').length
const driftOk = (text: string) => splitFrontmatter(text).frontmatter.match(/^drift-ok:.*(?:\n[ \t-].*)*/m)?.[0] ?? ''

/** Why a rewritten page may not replace the original, or null. Deterministic: nobody reviews the patch after it. */
export function refusePatch(original: string, candidate: string): string | null {
  if (candidate.trim() === original.trim()) return 'the rewrite changes nothing'
  const ratio = size(candidate) / Math.max(1, size(original))
  if (ratio < MIN_KEPT) return `the rewrite drops too much of the page (${Math.round(ratio * 100)} % left)`
  if (ratio > MAX_GROWN) return `the rewrite appends instead of rewriting (${Math.round(ratio * 100)} % of the page)`
  if (splitFrontmatter(original).frontmatter && !splitFrontmatter(candidate).frontmatter)
    return 'the rewrite lost the frontmatter'
  if (driftOk(original) !== driftOk(candidate)) return 'the rewrite changes drift-ok'
  const lost = lostContent(original, candidate)
  if (lost) return `the rewrite lost ${lost}`
  const added = addedContent(original, candidate)
  return added ? `the rewrite added ${added}` : null
}
