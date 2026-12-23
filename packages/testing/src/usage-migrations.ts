import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * usage-tracker owns the `usage` schema. The suites that need it apply a vendored copy of its `migrations/pg`, so they
 * run where the checkout is absent (CI). The copy follows the checkout's `origin/master` (what shipped, never its working
 * tree): `usage-migrations-drift.test.ts` compares the two where the checkout is there, and
 * `bun packages/testing/src/usage-migrations.ts` copies it again.
 */
export const VENDORED_MIGRATIONS = resolve(import.meta.dir, '..', 'fixtures', 'usage-migrations')

/**
 * Where the suites find the migrations, and why they skip if they cannot run. `USAGE_REQUIRED` (set by `make usage`)
 * turns a skip into an error.
 */
export function usageMigrations(env: Record<string, string | undefined> = process.env): {
  dir: string
  skipReason: string | null
} {
  const skipReason = env.USAGE_TEST_PG_URL
    ? null
    : 'USAGE_TEST_PG_URL unset: no admin connection to create a scratch database'
  if (skipReason && env.USAGE_REQUIRED) throw new Error(`usage postgres tests cannot run: ${skipReason}`)
  return { dir: VENDORED_MIGRATIONS, skipReason }
}

/** The usage-tracker checkout beside the **main** checkout (a linked worktree finds it too), or null. */
export function usageTrackerCheckout(from: string = import.meta.dir): string | null {
  const checkout = join(mainCheckout(from), '..', 'usage-tracker')
  return existsSync(checkout) ? checkout : null
}

/** File name to content of every migration on the checkout's `origin/master`. */
export function shippedMigrations(checkout: string): Record<string, string> {
  const git = (...args: string[]) => {
    const proc = spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (proc.status !== 0) throw new Error(`git ${args.join(' ')} in ${checkout} failed: ${proc.stderr}`)
    return proc.stdout
  }
  const names = git('ls-tree', '--name-only', 'origin/master', 'migrations/pg/')
    .split('\n')
    .filter((path) => path.endsWith('.sql'))
  return Object.fromEntries(
    names.map((path) => [path.slice(path.lastIndexOf('/') + 1), git('show', `origin/master:${path}`)]),
  )
}

/** The main checkout's root for a directory inside this repo; without git, the root three levels above this file. */
function mainCheckout(from: string): string {
  const proc = spawnSync('git', ['-C', from, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  })
  return proc.status === 0 ? dirname(proc.stdout.trim()) : resolve(from, '..', '..', '..')
}

if (import.meta.main) {
  const checkout = usageTrackerCheckout()
  if (!checkout) throw new Error('no usage-tracker checkout beside the main checkout')
  const shipped = shippedMigrations(checkout)
  rmSync(VENDORED_MIGRATIONS, { recursive: true, force: true })
  mkdirSync(VENDORED_MIGRATIONS, { recursive: true })
  for (const [name, sql] of Object.entries(shipped)) writeFileSync(join(VENDORED_MIGRATIONS, name), sql)
  console.log(`vendored ${Object.keys(shipped).length} migrations from ${checkout}`)
}
