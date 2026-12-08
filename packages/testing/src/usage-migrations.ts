import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Where the suites that apply usage-tracker's migrations find them, and why they skip if they cannot run.
 * `USAGE_MIGRATIONS_DIR` overrides; the default is the usage-tracker checkout beside the **main** checkout, so a linked
 * worktree (`<repo>/.claude/worktrees/<name>`) finds it too. `USAGE_REQUIRED` (set by `make usage`) turns a skip into
 * an error where there is something to run against: only a machine without the checkout (CI) may skip there.
 */
export function usageMigrations(
  env: Record<string, string | undefined> = process.env,
  from: string = import.meta.dir,
): { dir: string; skipReason: string | null } {
  const checkout = join(mainCheckout(from), '..', 'usage-tracker')
  const override = env.USAGE_MIGRATIONS_DIR
  const dir = resolve(override ?? join(checkout, 'migrations', 'pg'))
  const skipReason = !env.USAGE_TEST_PG_URL
    ? 'USAGE_TEST_PG_URL unset: no admin connection to create a scratch database'
    : !existsSync(dir)
      ? `usage migrations not found at ${dir} (set USAGE_MIGRATIONS_DIR)`
      : null
  if (skipReason && env.USAGE_REQUIRED && (override !== undefined || existsSync(checkout))) {
    throw new Error(`usage postgres tests cannot run: ${skipReason}`)
  }
  return { dir, skipReason }
}

/** The main checkout's root for a directory inside this repo; without git, the root three levels above this file. */
function mainCheckout(from: string): string {
  const proc = spawnSync('git', ['-C', from, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  })
  return proc.status === 0 ? dirname(proc.stdout.trim()) : resolve(from, '..', '..', '..')
}
