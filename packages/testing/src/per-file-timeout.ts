import { readFileSync } from 'node:fs'
import { plugin } from 'bun'

/**
 * The default test timeout: a hang guard, not a budget. A loaded mini and a step host that emulates amd64 run tests
 * several times slower. A test with its own timeout keeps it.
 */
export const TEST_TIMEOUT_MS = 30_000

/**
 * Gives every test file the default timeout, also in a bare `bun test a b`: without `--isolate` the preload runs once,
 * bun resets `setDefaultTimeout` at each file, and every file after the first fell back to 5 s, which a busy host fails
 * on tests that pass alone. Each test file is loaded with the call ahead of its first line, so line numbers stay and a
 * file's own `setDefaultTimeout` still wins.
 */
export function timeEveryTestFile(): void {
  const call = `import { setDefaultTimeout as agwTimeout } from 'bun:test';agwTimeout(${TEST_TIMEOUT_MS});`
  plugin({
    name: 'agw-test-timeout',
    setup(build) {
      build.onLoad({ filter: /\.test\.ts$/ }, ({ path }) => ({
        contents: call + readFileSync(path, 'utf8'),
        loader: 'ts',
      }))
    },
  })
}
