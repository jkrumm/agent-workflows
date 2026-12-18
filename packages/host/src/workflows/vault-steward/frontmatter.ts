// A block is `---\n`, optional content lines, `---\n`: an empty block is frontmatter, a leading `---` with no closing
// delimiter line is not.
const FRONTMATTER_RE = /^---\n(?:[\s\S]*?\n)?---\n/

/** Splits a page into its YAML frontmatter (delimiters and trailing newline included, "" when there is none) and the body after it. */
export function splitFrontmatter(page: string): { frontmatter: string; body: string } {
  const frontmatter = FRONTMATTER_RE.exec(page)?.[0] ?? ''
  return { frontmatter, body: page.slice(frontmatter.length) }
}
