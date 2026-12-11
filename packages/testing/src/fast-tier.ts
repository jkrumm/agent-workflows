import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'

/**
 * The fast tier of `make check-fast`: which of the repo's tests a lead runs locally for a branch. CI runs the full gate
 * (`make check`) on the pull request head, so the local tier only has to catch what the branch broke early.
 *
 * - `none`: every changed path is test-inert (docs, top-level markdown, a package's README.md outside a fixture directory).
 * - `changed`: every other changed path is TypeScript under a package (a test file under `testing` included, its support
 *   not): `bun test --changed` runs the test files whose import graph reaches one. A change that only a spawned process or a file read reaches is not in that graph, which is why CI stays the gate.
 * - `full`: anything else (a script, a template, JSON or other markdown a package reads, the test support, lockfile, config),
 *   a path git does not track yet, or no base to diff against: the whole suite, as `make check`.
 *
 * The tests that scan the repo's files (Makefile `SCAN_TESTS`) have no import edge to what they read, a README under a
 * package's `src` among them: `make test-fast` runs them in every mode.
 *
 * With them it runs, before anything else, the tests near the change (`nearTests`): a red run is mostly red there, and a
 * whole suite takes minutes to say so. The rest of the selection follows without them.
 */
export type Selection = { mode: 'none' } | { mode: 'changed'; base: string } | { mode: 'full'; reason: string }

const INERT = [/^docs\//, /^[^/]+\.md$/, /^packages\/(?!(?:.*\/)?fixtures?\/)(?:.*\/)?README\.md$/]
const SELECTABLE = [/^packages\/(?!testing\/)[^/]+\/.+\.ts$/, /^packages\/testing\/.+\.test\.ts$/]

/** The selection for the changed paths against `base`; `untracked` is the paths git does not track yet. */
export function select(input: { base: string | null; changed: string[]; untracked: string[] }): Selection {
  if (input.base === null) return { mode: 'full', reason: 'no merge base with origin/master' }
  if (input.untracked.length > 0) return { mode: 'full', reason: `untracked: ${input.untracked[0]}` }
  const live = input.changed.filter((path) => !INERT.some((pattern) => pattern.test(path)))
  if (live.length === 0) return { mode: 'none' }
  const outside = live.find((path) => !SELECTABLE.some((pattern) => pattern.test(path)))
  if (outside !== undefined) return { mode: 'full', reason: `${outside} is outside the import graph` }
  return { mode: 'changed', base: input.base }
}

/** A relative specifier of a static or dynamic import. */
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)['"](\.\.?\/[^'"]+)['"]/gm

/** The tests a failure of the change most likely shows in: changed ones, ones beside a changed file, direct importers. */
export function nearTests(input: { changed: string[]; tests: string[]; read: (path: string) => string }): string[] {
  const changed = new Set(input.changed)
  // A changed test brings itself, not its directory: a package's `test/` holds most of its suite.
  const dirs = new Set(input.changed.filter((path) => !path.endsWith('.test.ts')).map((path) => posix.dirname(path)))
  return input.tests.filter(
    (test) =>
      changed.has(test) ||
      dirs.has(posix.dirname(test)) ||
      [...input.read(test).matchAll(IMPORT)].some((m) => changed.has(posix.join(posix.dirname(test), m[1]!))),
  )
}

function git(args: string[]): string | null {
  const proc = spawnSync('git', args, { encoding: 'utf8' })
  return proc.status === 0 ? proc.stdout.trim() : null
}

/** This checkout against its merge base with origin/master: the selection and the tests to run first. */
export function selectHere(): { selection: Selection; near: string[] } {
  const base = git(['merge-base', 'HEAD', 'origin/master'])
  const diff = base ? git(['diff', '--name-only', base]) : null
  const others = git(['ls-files', '--others', '--exclude-standard'])
  const tracked = git(['ls-files', '--cached', '--others', '--exclude-standard', 'packages/*.test.ts'])
  const changed = (diff ?? '').split('\n').filter(Boolean)
  const untracked = (others ?? '').split('\n').filter(Boolean)
  const known = base !== null && diff !== null && others !== null
  return {
    selection: select({ base: known ? base : null, changed, untracked }),
    near: nearTests({
      changed: [...changed, ...untracked],
      tests: (tracked ?? '').split('\n').filter((path) => path !== '' && existsSync(path)),
      read: (path) => readFileSync(path, 'utf8'),
    }),
  }
}

// `bun packages/testing/src/fast-tier.ts`, run by `make test-fast`: a line `none`, `changed <base sha>` or
// `full <reason>`, then one with the tests near the change.
if (import.meta.main) {
  const { selection, near } = selectHere()
  console.log(
    selection.mode === 'changed'
      ? `changed ${selection.base}`
      : selection.mode === 'full'
        ? `full ${selection.reason}`
        : 'none',
  )
  console.log(near.join(' '))
}
