import { afterAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createRegistry } from '@agent-workflows/capabilities'
import { createBrainCapabilities } from '../../capabilities/src/brain/index.ts'
import { run } from '../src/run.ts'

// `agw vault write` end to end over two temp vaults: the one the host is configured for and the one the caller names.
const base = mkdtempSync(join(tmpdir(), 'agw-cli-vault-'))
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function vault(name: string): string {
  const root = join(base, name)
  mkdirSync(join(root, '.scripts'), { recursive: true })
  git(root, 'init', '-q', '-b', 'master')
  git(root, 'config', 'user.name', 'Test')
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'commit.gpgsign', 'false')
  const classes = { version: 1, classes: { knowledge: { agentRead: true, committed: true, paths: ['wiki/**'] } } }
  writeFileSync(join(root, '.scripts', 'vault-classes.json'), JSON.stringify({ ...classes, ignore: [] }))
  writeFileSync(join(root, '.scripts', 'vault-lint.mjs'), 'console.log(JSON.stringify({ ok: true }))\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

const hosted = vault('host')
const named = vault('named')
const registry = createRegistry(
  createBrainCapabilities({ env: { AGW_BRAIN_DIR: hosted }, write: { lockDir: join(base, 'lock') } }),
)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname === '/openapi.json') return Response.json(await registry.openapi())
    return registry.fetch(request)
  },
})
afterAll(() => {
  void server.stop(true)
  rmSync(base, { recursive: true, force: true })
})

test('AGW_BRAIN_DIR names the checkout the write lands in, relative paths resolved by the caller', async () => {
  const head = git(hosted, 'rev-parse', 'HEAD')
  const out: string[] = []
  const err: string[] = []
  const code = await run(['vault', 'write', 'wiki/new.md', '--stdin', '--message', 'm', '--commit'], {
    env: {
      HOME: base,
      XDG_CACHE_HOME: join(base, 'cache'),
      XDG_CONFIG_HOME: join(base, 'config'),
      AGW_URL: `http://127.0.0.1:${server.port}`,
      AGW_API_SECRET: 'test-secret',
      AGW_BRAIN_DIR: relative(process.cwd(), named),
    },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    readStdin: async () => 'there\n',
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  })
  expect({ code, err }).toEqual({ code: 0, err: [] })
  expect(JSON.parse(out.join(''))).toMatchObject({ committed: true, pushed: false })
  expect(git(named, 'show', '--name-only', '--format=', 'HEAD')).toBe('wiki/new.md')
  expect(git(hosted, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(hosted, 'status', '--porcelain')).toBe('')
}, 60_000)
