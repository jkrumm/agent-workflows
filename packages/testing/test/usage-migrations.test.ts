import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { usageMigrations } from '../src/usage-migrations.ts'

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

const migrations = join(root, 'usage-tracker', 'migrations', 'pg')
const url = 'postgres://example.com/postgres'

describe('usage migrations', () => {
  test('without the checkout the suites skip, also where they are required', () => {
    const found = usageMigrations({ USAGE_TEST_PG_URL: url, USAGE_REQUIRED: '1' }, worktree)
    expect(found.skipReason).toContain('usage migrations not found')
  })

  test('a linked worktree resolves the checkout beside the main one', () => {
    mkdirSync(migrations, { recursive: true })
    for (const from of [repo, worktree]) {
      expect(usageMigrations({ USAGE_TEST_PG_URL: url }, from)).toEqual({ dir: migrations, skipReason: null })
    }
  })

  test('with the checkout there, a required run fails instead of skipping', () => {
    expect(() => usageMigrations({ USAGE_REQUIRED: '1' }, worktree)).toThrow('USAGE_TEST_PG_URL unset')
    expect(usageMigrations({}, worktree).skipReason).toContain('USAGE_TEST_PG_URL unset')
  })

  test('the override wins, and a required run fails when it points nowhere', () => {
    const env = { USAGE_TEST_PG_URL: url, USAGE_MIGRATIONS_DIR: join(root, 'nowhere') }
    expect(usageMigrations(env, worktree).dir).toBe(env.USAGE_MIGRATIONS_DIR)
    expect(() => usageMigrations({ ...env, USAGE_REQUIRED: '1' }, worktree)).toThrow('nowhere')
  })
})
