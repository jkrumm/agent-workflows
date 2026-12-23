import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  shippedMigrations,
  usageMigrations,
  usageTrackerCheckout,
  VENDORED_MIGRATIONS,
} from '../src/usage-migrations.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'agw-usage-mig-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]) {
  const config = ['user.name=t', 'user.email=t@example.com', 'commit.gpgsign=false'].flatMap((c) => ['-c', c])
  const proc = spawnSync('git', [...config, ...args], { cwd })
  expect(proc.status).toBe(0)
}

const repo = join(root, 'repo')
const worktree = join(repo, '.claude', 'worktrees', 'w1')
mkdirSync(repo)
git(repo, 'init', '-q')
git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
git(repo, 'worktree', 'add', '-q', worktree)

const tracker = join(root, 'usage-tracker')
const url = 'postgres://example.com/postgres'

describe('usage migrations', () => {
  test('the suites apply the vendored copy, and skip without an admin connection', () => {
    expect(usageMigrations({ USAGE_TEST_PG_URL: url })).toEqual({ dir: VENDORED_MIGRATIONS, skipReason: null })
    expect(usageMigrations({}).skipReason).toContain('USAGE_TEST_PG_URL unset')
  })

  test('a required run fails instead of skipping', () => {
    expect(() => usageMigrations({ USAGE_REQUIRED: '1' })).toThrow('USAGE_TEST_PG_URL unset')
  })

  test('a linked worktree resolves the checkout beside the main one', () => {
    expect(usageTrackerCheckout(worktree)).toBeNull()
    mkdirSync(tracker)
    for (const from of [repo, worktree]) expect(usageTrackerCheckout(from)).toBe(tracker)
  })

  test('only what is on origin/master counts, not the working tree', () => {
    const dir = join(tracker, 'migrations', 'pg')
    mkdirSync(dir, { recursive: true })
    git(tracker, 'init', '-q')
    writeFileSync(join(dir, '0001_a.sql'), 'select 1;\n')
    git(tracker, 'add', '.')
    git(tracker, 'commit', '-q', '-m', 'a')
    git(tracker, 'update-ref', 'refs/remotes/origin/master', 'HEAD')
    writeFileSync(join(dir, '0001_a.sql'), 'select 2;\n')
    writeFileSync(join(dir, '0002_b.sql'), 'select 3;\n')
    expect(shippedMigrations(tracker)).toEqual({ '0001_a.sql': 'select 1;\n' })
  })
})
