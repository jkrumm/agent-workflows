import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Glob } from 'bun'

// Byte budgets of the files an agent loads (dotfiles rules/writing-for-agents.md, section Budgets). Over a budget, a new
// line costs an old one: move a rule to the branch that needs it (a doc, a tool description, the per-run prompt).
const ROOT_BUDGET_BYTES = 12_000
const NESTED_BUDGET_BYTES = 8_000

const REPO = join(import.meta.dir, '../../..')
const PATTERNS = ['AGENTS.md', 'agents/**/AGENTS.md', 'packages/*/AGENTS.md', 'packages/*/src/**/AGENTS.md']

const files = PATTERNS.flatMap((pattern) => [...new Glob(pattern).scanSync({ cwd: REPO })])

describe('AGENTS.md byte budgets', () => {
  test('the scan finds the root file and the agents', () => {
    expect(files).toContain('AGENTS.md')
    expect(files).toContain('agents/research/AGENTS.md')
  })

  test.each(files)('%s is within its budget', (path) => {
    const budget = path === 'AGENTS.md' ? ROOT_BUDGET_BYTES : NESTED_BUDGET_BYTES
    expect(Bun.file(join(REPO, path)).size).toBeLessThanOrEqual(budget)
  })
})
