import { readFileSync } from 'node:fs'
import { plugin } from 'bun'

/**
 * Gives every test file the load-scaled default timeout, also in a bare `bun test a b`: without `--isolate` the preload
 * runs once, bun resets `setDefaultTimeout` at each file, and every file after the first fell back to 5 s, which a busy
 * host fails on tests that pass alone. Each test file is loaded with the call ahead of its first line, so line numbers
 * stay and a file's own `setDefaultTimeout` still wins.
 */
export function timeEveryTestFile(): void {
  const helper = JSON.stringify(new URL('./load-timeout.ts', import.meta.url).pathname)
  const call = `import { applyLoadScaledTimeout as agwTimeout } from ${helper};agwTimeout();`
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
