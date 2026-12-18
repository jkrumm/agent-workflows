import { describe, expect, test } from 'bun:test'
import { splitFrontmatter } from '../src/workflows/vault-steward/frontmatter.ts'

describe('splitFrontmatter', () => {
  const PAGE = '---\ntitle: "weatherorb"\ntype: project\n---\n\n# Weatherorb\n\nA weather service for surf spots.\n'

  test('separates the YAML block; a page without one has an empty frontmatter', () => {
    const { frontmatter, body } = splitFrontmatter(PAGE)
    expect(frontmatter.startsWith('---\ntitle:')).toBe(true)
    expect(frontmatter.endsWith('---\n')).toBe(true)
    expect(frontmatter + body).toBe(PAGE)
    expect(splitFrontmatter('# plain\n')).toEqual({ frontmatter: '', body: '# plain\n' })
  })

  test('accepts an empty block', () => {
    expect(splitFrontmatter('---\n---\n# body\n')).toEqual({
      frontmatter: '---\n---\n',
      body: '# body\n',
    })
  })

  test('does not treat a leading --- with no closing delimiter as frontmatter', () => {
    for (const page of ['---\n# body\n', '---\ntitle: x\n---bar\n\ntext\n', '---\n']) {
      expect(splitFrontmatter(page)).toEqual({ frontmatter: '', body: page })
    }
  })
})
