import { expect, test } from 'bun:test'
import { nearTests, select } from '../src/fast-tier.ts'

const base = 'a'.repeat(40)
const pick = (changed: string[], untracked: string[] = []) => select({ base, changed, untracked })

test('TypeScript under a package runs the tests its import graph reaches', () => {
  expect(pick(['packages/limits/src/spend.ts'])).toEqual({ mode: 'changed', base })
  expect(pick(['packages/host/test/friction.test.ts', 'docs/concept.md'])).toEqual({ mode: 'changed', base })
})

test("docs, top-level markdown and a package's README alone select no test", () => {
  expect(pick(['docs/waves/PLAN.md', 'README.md', 'AGENTS.md'])).toEqual({ mode: 'none' })
  expect(pick(['packages/gateway/README.md', 'packages/host/src/review/README.md'])).toEqual({ mode: 'none' })
  expect(pick(['packages/limits/README.md', 'packages/limits/src/spend.ts'])).toEqual({ mode: 'changed', base })
  expect(pick([])).toEqual({ mode: 'none' })
})

test('a test file of the testing package selects itself; its support stays outside', () => {
  expect(pick(['packages/testing/test/loopback-bind.test.ts'])).toEqual({ mode: 'changed', base })
})

test('what the import graph cannot see runs the whole suite', () => {
  for (const path of [
    'scripts/deploy.sh',
    'deploy/com.jkrumm.agent-workflows-host.plist.template',
    'agents/check/AGENTS.md',
    'packages/capabilities/playbook/core.md',
    'packages/audio/src/workflows/podcast/show-bible.md',
    'packages/host/src/workflows/factory-hygiene/eval/fixture/README.md',
    'packages/host/package.json',
    'packages/testing/src/pg.ts',
    'bun.lock',
    'Makefile',
    'bunfig.toml',
    '.heavy-tests',
    'project.yaml',
  ]) {
    expect(pick(['packages/limits/src/spend.ts', path])).toMatchObject({ mode: 'full' })
  }
})

test('a path git does not track yet, or no merge base, runs the whole suite', () => {
  expect(pick(['packages/limits/src/spend.ts'], ['packages/limits/test/new.test.ts'])).toMatchObject({ mode: 'full' })
  expect(select({ base: null, changed: [], untracked: [] })).toMatchObject({ mode: 'full' })
})

test('the tests near a change: changed ones, ones beside a changed file, direct importers', () => {
  const sources: Record<string, string> = {
    'packages/a/test/importer.test.ts': "import { x } from '../src/x.ts'",
    'packages/a/test/lazy.test.ts': "const x = await import('../src/x.ts')",
    'packages/a/src/deep/beside.test.ts': '',
    'packages/b/test/changed.test.ts': '',
    'packages/b/test/other.test.ts': "import { y } from '../src/y.ts'\nimport { x } from '@scope/a'",
  }
  const near = nearTests({
    changed: ['packages/a/src/x.ts', 'packages/a/src/deep/cases.jsonl', 'packages/b/test/changed.test.ts'],
    tests: Object.keys(sources),
    read: (path) => sources[path] ?? '',
  })
  expect(near).toEqual(Object.keys(sources).slice(0, 4))
})
