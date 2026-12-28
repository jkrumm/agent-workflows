import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isRecord } from '../src/workflows/factory-hygiene/living.ts'
import { CASES_PATH, hygieneSuite } from '../src/workflows/factory-hygiene/module.ts'

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'agw-living-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

describe('isRecord', () => {
  test.each([
    '.changes/1.2.0.md',
    'CHANGELOG.md',
    'packages/a/HISTORY.md',
    'docs/archive/brief.md',
    'apps/a/docs/research/2026-03-01-etf.md',
    'docs/audits/round-one.md',
    'docs/evals/2026-03-01-baseline.md',
    'docs/experiments/decision-2026-03-01/2026-03-02/report.md',
    'core/vendor/om/README.md',
  ])('%s is a record by its path', async (path) => {
    expect(await isRecord('/nonexistent', path)).toBe(true)
  })

  test.each([
    'README.md',
    'agents/research/AGENTS.md',
    'packages/host/src/workflows/research/README.md',
    '.claude/skills/audit/SKILL.md',
    'docs/history-of-changes.md',
  ])('%s is living', async (path) => {
    expect(await isRecord(tree({ [path]: '# Title' }), path)).toBe(false)
  })

  test.each([
    '# Scroll narrative — HISTORICAL',
    '> **Status: HISTORICAL, superseded twice.**',
    '# Plan\n\n> **Historical from 2026-09-23.** Done.',
    'Status: superseded by ADR 4',
    'Snapshot for the decisions of late 2026.',
    '---\ntype: Snapshot\n---',
    '---\nsource: example-org/agent-skills@1a2c79d (2026-10-27)\n---',
  ])('a document that says it is a record: %s', async (text) => {
    expect(await isRecord(tree({ 'docs/a.md': text }), 'docs/a.md')).toBe(true)
  })

  test.each([
    'Historical record of one internet connection: whether it is up.',
    'The status is historical data only.',
    `${'\n'.repeat(20)}> **Status: historical**`,
  ])('a mention is no marker: %s', async (text) => {
    expect(await isRecord(tree({ 'docs/a.md': text }), 'docs/a.md')).toBe(false)
  })

  test('a licensed directory below VENDORED.md is a copy; its sibling is not', async () => {
    const root = tree({
      'skills/VENDORED.md': '# Vendored skills',
      'skills/theirs/LICENSE': 'MIT',
      'skills/theirs/references/actors.md': '# Actors',
      'skills/ours/SKILL.md': '# Ours',
    })
    expect(await isRecord(root, 'skills/theirs/references/actors.md')).toBe(true)
    expect(await isRecord(root, 'skills/ours/SKILL.md')).toBe(false)
  })

  test('a candidate that cannot be opened is left to the agent, not failing the run', async () => {
    const root = tree({ 'docs/a.md': '# A' })
    chmodSync(join(root, 'docs/a.md'), 0o000)
    expect(await isRecord(root, 'docs/a.md')).toBe(false)
  })

  test('every stale candidate of the eval set is living, so no case loses a plant', async () => {
    for (const c of hygieneSuite.read(CASES_PATH)) {
      const { hygiene } = c.input('', {}) as { hygiene: { cwd: string; stale: { path: string }[] } }
      for (const { path } of hygiene.stale) expect(await isRecord(hygiene.cwd, path)).toBe(false)
    }
  })
})
