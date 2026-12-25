import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createBrainCapabilities } from './index.ts'
import type { VaultWriteDeps } from './write.ts'

// Each case gets its own temp vault: a git repo with the real class map's shape, a fake lint that fails on any file
// holding LINT-ERROR, and a bare remote to push to.
const base = tempDir('agw-vault-write-')
afterAll(() => rmSync(base, { recursive: true, force: true }))

const CLASSES = {
  version: 1,
  classes: {
    knowledge: { agentRead: true, committed: true, paths: ['wiki/**', 'Areas/**', 'Projects/**', 'index.md'] },
    derived: { agentRead: false, committed: true, paths: ['Areas/Documents/**'] },
    logs: { agentRead: false, committed: false, paths: ['Logs/**', '**/*.log'] },
    records: { agentRead: false, committed: true, paths: ['Records/**'] },
  },
  ignore: ['.*/**'],
}

const LINT = `import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
const errors = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === '.git') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    else if (readFileSync(path, 'utf8').includes('LINT' + '-ERROR')) errors.push(path)
  }
}
walk(process.cwd())
console.log(JSON.stringify({ errors, warnings: [], ok: errors.length === 0 }))
`

// Every case runs git and the lint process several times: on a loaded host that takes seconds.
const SLOW = 60_000
let n = 0
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function makeVault(deps: VaultWriteDeps = {}) {
  const dir = join(base, `case-${++n}`)
  const vault = join(dir, 'vault')
  const remote = join(dir, 'remote.git')
  mkdirSync(join(vault, '.scripts'), { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', remote])
  git(vault, 'init', '-q', '-b', 'master')
  git(vault, 'config', 'user.name', 'Test')
  git(vault, 'config', 'user.email', 'test@example.com')
  git(vault, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(vault, '.scripts', 'vault-classes.json'), JSON.stringify(CLASSES))
  writeFileSync(join(vault, '.scripts', 'vault-lint.mjs'), LINT)
  mkdirSync(join(vault, 'wiki'), { recursive: true })
  writeFileSync(join(vault, 'wiki', 'page.md'), '# Page\n')
  git(vault, 'add', '-A')
  git(vault, 'commit', '-q', '-m', 'init')
  git(vault, 'remote', 'add', 'origin', remote)
  git(vault, 'push', '-q', '-u', 'origin', 'master')
  const sleeps: number[] = []
  const lockDir = join(dir, 'brain-sync.lock')
  const [, , write] = createBrainCapabilities({
    env: { AGW_BRAIN_DIR: vault },
    write: {
      lockDir,
      lockAttempts: 2,
      lockDelayMs: 1,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      ...deps,
    },
  })
  return { vault, remote, lockDir, sleeps, write }
}

const read = (vault: string, rel: string) => readFileSync(join(vault, rel), 'utf8')
const page = (path: string, content: string, extra: Record<string, unknown> = {}) => ({
  paths: [path],
  stdin: true,
  content,
  message: 'test write',
  ...extra,
})

async function refusal(call: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await call
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('the write was not refused')
}

const fromDisk = (...paths: string[]) => ({ paths, fromDisk: true, message: 'm' })

/** A page staged in one version and changed again on disk, beside an untracked one; both on disk fail lint unless `clean`. */
function stagedAndDirty(vault: string, clean?: 'clean') {
  const marker = clean ? 'fine' : 'LINT-ERROR'
  writeFileSync(join(vault, 'wiki', 'page.md'), 'staged\n')
  git(vault, 'add', 'wiki/page.md')
  writeFileSync(join(vault, 'wiki', 'page.md'), `${marker} on disk\n`)
  writeFileSync(join(vault, 'wiki', 'new.md'), `${marker} untracked\n`)
  const now = () => ({
    page: read(vault, 'wiki/page.md'),
    untracked: read(vault, 'wiki/new.md'),
    status: git(vault, 'status', '--porcelain'),
    staged: git(vault, 'diff', '--cached'),
  })
  return { now, before: now() }
}

/** A pid that existed and is gone. */
function deadPid(): number {
  const child = spawnSync('true')
  return child.pid
}

function holdLock(lockDir: string, pid: number, expiresInS: number) {
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'pid'), String(pid))
  writeFileSync(join(lockDir, 'expires'), String(Math.floor(Date.now() / 1000) + expiresInS))
}

describe('brain.write gates', () => {
  test(
    'a page named with * beside another changed page commits itself alone',
    async () => {
      const { vault, write } = makeVault()
      writeFileSync(join(vault, 'wiki', 'pa*.md'), '# Star\n')
      writeFileSync(join(vault, 'wiki', 'page.md'), '# Page changed\n')
      const out = await write.call(fromDisk('wiki/pa*.md'))
      expect(out.committed).toBe(true)
      expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('wiki/pa*.md')
      expect(git(vault, 'status', '--porcelain')).toBe('M wiki/page.md')
    },
    SLOW,
  )

  test(
    'a path in no class is refused',
    async () => {
      const { vault, write } = makeVault()
      const error = await refusal(write.call(page('Elsewhere/x.md', 'hi\n')))
      expect(error.code).toBe('VAULT_CLASS_REFUSED')
      expect(existsSync(join(vault, 'Elsewhere', 'x.md'))).toBe(false)
    },
    SLOW,
  )

  test(
    'a logs path is refused',
    async () => {
      const { vault, write } = makeVault()
      const error = await refusal(write.call(page('Logs/run.md', 'hi\n')))
      expect(error.code).toBe('VAULT_CLASS_REFUSED')
      expect(existsSync(join(vault, 'Logs'))).toBe(false)
    },
    SLOW,
  )

  test(
    'a hash mismatch is refused and leaves the page byte-identical',
    async () => {
      const { vault, write } = makeVault()
      const before = readFileSync(join(vault, 'wiki', 'page.md'))
      const stale = '0'.repeat(40)
      const error = await refusal(write.call(page('wiki/page.md', 'new\n', { expectHash: stale })))
      expect(error.code).toBe('VAULT_HASH_MISMATCH')
      expect(readFileSync(join(vault, 'wiki', 'page.md')).equals(before)).toBe(true)
    },
    SLOW,
  )

  test(
    '--expect-hash on a missing page is refused and creates nothing',
    async () => {
      const { vault, write } = makeVault()
      const error = await refusal(write.call(page('wiki/new.md', 'new\n', { expectHash: 'a'.repeat(40) })))
      expect(error.code).toBe('VAULT_HASH_MISMATCH')
      expect(existsSync(join(vault, 'wiki', 'new.md'))).toBe(false)
    },
    SLOW,
  )

  test(
    'a live lock is refused after the retries',
    async () => {
      const { vault, lockDir, sleeps, write } = makeVault()
      holdLock(lockDir, process.pid, 600)
      const error = await refusal(write.call(page('wiki/page.md', 'new\n')))
      expect(error.code).toBe('VAULT_LOCKED')
      expect(sleeps).toEqual([1, 1])
      expect(read(vault, 'wiki/page.md')).toBe('# Page\n')
      expect(existsSync(join(lockDir, 'pid'))).toBe(true)
    },
    SLOW,
  )

  test(
    'a dead-pid lock is reclaimed',
    async () => {
      const { lockDir, write } = makeVault()
      holdLock(lockDir, deadPid(), 600)
      const out = await write.call(page('wiki/page.md', 'reclaimed\n'))
      expect(out.committed).toBe(true)
      expect(existsSync(lockDir)).toBe(false)
    },
    SLOW,
  )

  test(
    'an expired lock is reclaimed, even with a live pid',
    async () => {
      const { lockDir, sleeps, write } = makeVault()
      holdLock(lockDir, process.pid, -5)
      const out = await write.call(page('wiki/page.md', 'reclaimed\n'))
      expect(out.committed).toBe(true)
      expect(sleeps).toEqual([])
    },
    SLOW,
  )

  test(
    'a lint error restores the tree and commits nothing',
    async () => {
      const { vault, write } = makeVault()
      const head = git(vault, 'rev-parse', 'HEAD')
      const edited = await refusal(write.call(page('wiki/page.md', 'LINT-ERROR\n')))
      expect(edited.code).toBe('VAULT_LINT_FAILED')
      expect(read(vault, 'wiki/page.md')).toBe('# Page\n')
      const created = await refusal(write.call(page('wiki/deep/new.md', 'LINT-ERROR\n')))
      expect(created.code).toBe('VAULT_LINT_FAILED')
      expect(existsSync(join(vault, 'wiki', 'deep'))).toBe(false)
      expect(git(vault, 'rev-parse', 'HEAD')).toBe(head)
      expect(git(vault, 'status', '--porcelain')).toBe('')
    },
    SLOW,
  )

  test(
    "a --from-disk lint refusal leaves the caller's tracked and untracked files and staging",
    async () => {
      const { vault, write } = makeVault()
      const head = git(vault, 'rev-parse', 'HEAD')
      const state = stagedAndDirty(vault)
      const error = await refusal(write.call(fromDisk('wiki/page.md', 'wiki/new.md')))
      expect(error.code).toBe('VAULT_LINT_FAILED')
      expect(state.now()).toEqual(state.before)
      expect(git(vault, 'rev-parse', 'HEAD')).toBe(head)
    },
    SLOW,
  )

  test(
    'a --stdin lint refusal puts back the page and what was staged for it',
    async () => {
      const { vault, write } = makeVault()
      const state = stagedAndDirty(vault)
      const error = await refusal(write.call(page('wiki/page.md', 'LINT-ERROR\n')))
      expect(error.code).toBe('VAULT_LINT_FAILED')
      expect(state.now()).toEqual(state.before)
    },
    SLOW,
  )

  test(
    'a commit a hook refuses leaves the files and staging',
    async () => {
      const { vault, write } = makeVault()
      writeFileSync(join(vault, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const state = stagedAndDirty(vault, 'clean')
      await refusal(write.call(fromDisk('wiki/page.md', 'wiki/new.md')))
      expect(state.now()).toEqual(state.before)
    },
    SLOW,
  )

  test(
    'the 4th derived commit in 24 hours is refused',
    async () => {
      const { vault, write } = makeVault()
      for (let i = 1; i <= 3; i++) {
        const out = await write.call(page(`Areas/Documents/d${i}.md`, `doc ${i}\n`))
        expect(out.committed).toBe(true)
      }
      const error = await refusal(write.call(page('Areas/Documents/d4.md', 'doc 4\n')))
      expect(error.code).toBe('VAULT_CAP_REACHED')
      expect(error.message).toContain('derived')
      expect(existsSync(join(vault, 'Areas/Documents/d4.md'))).toBe(false)
      // A records page has a cap of its own; a knowledge page is not capped.
      expect((await write.call(page('Records/r.md', 'record\n'))).committed).toBe(true)
      expect((await write.call(page('wiki/page.md', 'still open\n'))).committed).toBe(true)
    },
    SLOW,
  )

  test(
    'the 11th records commit in 24 hours is refused',
    async () => {
      const { vault, write } = makeVault()
      for (let i = 1; i <= 10; i++) {
        const out = await write.call(page(`Records/r${i}.md`, `record ${i}\n`))
        expect(out.committed).toBe(true)
      }
      const error = await refusal(write.call(page('Records/r11.md', 'record 11\n')))
      expect(error.code).toBe('VAULT_CAP_REACHED')
      expect(error.message).toContain('records')
      expect(existsSync(join(vault, 'Records/r11.md'))).toBe(false)
      expect((await write.call(page('Areas/Documents/d.md', 'doc\n'))).committed).toBe(true)
    },
    SLOW,
  )

  test(
    'the 6th patch in 7 days is refused',
    async () => {
      const { vault, write } = makeVault()
      const hash = () => git(vault, 'hash-object', 'wiki/page.md')
      for (let i = 1; i <= 5; i++) {
        const out = await write.call(page('wiki/page.md', `patch ${i}\n`, { expectHash: hash() }))
        expect(out.committed).toBe(true)
      }
      const error = await refusal(write.call(page('wiki/page.md', 'patch 6\n', { expectHash: hash() })))
      expect(error.code).toBe('VAULT_CAP_REACHED')
      expect(read(vault, 'wiki/page.md')).toBe('patch 5\n')
    },
    SLOW,
  )

  test(
    'the caps count from the trailers of commits made outside the port too',
    async () => {
      const { vault, write } = makeVault()
      for (let i = 0; i < 10; i++)
        git(vault, 'commit', '-q', '--allow-empty', '-m', 'steward', '-m', 'Vault-Port: records')
      const error = await refusal(write.call(page('Records/r.md', 'record\n')))
      expect(error.code).toBe('VAULT_CAP_REACHED')
      expect((await write.call(page('Areas/Documents/d.md', 'doc\n'))).committed).toBe(true)
    },
    SLOW,
  )

  test(
    'derived trailers of commits made outside the port count against the derived cap only',
    async () => {
      const { vault, write } = makeVault()
      for (let i = 0; i < 3; i++)
        git(vault, 'commit', '-q', '--allow-empty', '-m', 'steward', '-m', 'Vault-Port: derived')
      const error = await refusal(write.call(page('Areas/Documents/d.md', 'doc\n')))
      expect(error.code).toBe('VAULT_CAP_REACHED')
      expect((await write.call(page('Records/r.md', 'record\n'))).committed).toBe(true)
    },
    SLOW,
  )
})

describe('brain.write commits', () => {
  test(
    'a clean write commits exactly the named path with the Vault-Port trailer and pushes',
    async () => {
      const { vault, remote, write } = makeVault()
      writeFileSync(join(vault, 'wiki', 'other.md'), 'not mine\n')
      const out = await write.call(page('wiki/new.md', '# New\n', { effectKey: 'step-1' }))
      expect(out).toMatchObject({ paths: ['wiki/new.md'], committed: true, pushed: true })
      expect(out.sha).toBe(git(vault, 'rev-parse', 'HEAD'))
      expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('wiki/new.md')
      expect(git(vault, 'log', '-1', '--format=%(trailers:key=Vault-Port,valueonly)')).toBe('knowledge')
      expect(git(vault, 'log', '-1', '--format=%(trailers:key=Effect-Key,valueonly)')).toBe('step-1')
      expect(git(vault, 'log', '-1', '--format=%s')).toBe('test write')
      expect(git(remote, 'rev-parse', 'master')).toBe(out.sha)
      expect(git(vault, 'status', '--porcelain')).toBe('?? wiki/other.md')
    },
    SLOW,
  )

  test(
    '--from-disk commits the named pages as they are on disk',
    async () => {
      const { vault, write } = makeVault()
      writeFileSync(join(vault, 'wiki', 'page.md'), '# Edited\n')
      mkdirSync(join(vault, 'Areas', 'Documents'), { recursive: true })
      writeFileSync(join(vault, 'Areas', 'Documents', 'd.md'), 'doc\n')
      writeFileSync(join(vault, 'wiki', 'left.md'), 'left alone\n')
      const out = await write.call({
        paths: ['wiki/page.md', 'Areas/Documents/d.md'],
        fromDisk: true,
        message: 'hermes',
      })
      expect(out.committed).toBe(true)
      expect(git(vault, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual([
        'Areas/Documents/d.md',
        'wiki/page.md',
      ])
      expect(git(vault, 'log', '-1', '--format=%(trailers:key=Vault-Port,valueonly,separator=%x2C)')).toBe(
        'knowledge,derived',
      )
    },
    SLOW,
  )

  test(
    'an unchanged page commits nothing',
    async () => {
      const { vault, write } = makeVault()
      const head = git(vault, 'rev-parse', 'HEAD')
      const out = await write.call(page('wiki/page.md', '# Page\n'))
      expect(out).toMatchObject({ committed: false, pushed: false, sha: head })
    },
    SLOW,
  )

  test(
    'a rejected push is reported, the commit stays',
    async () => {
      const { vault, remote, write } = makeVault()
      rmSync(remote, { recursive: true, force: true })
      const out = await write.call(page('wiki/page.md', 'local only\n'))
      expect(out).toMatchObject({ committed: true, pushed: false })
      expect(out.pushError).toBeString()
      expect(git(vault, 'rev-parse', 'HEAD')).toBe(out.sha)
    },
    SLOW,
  )

  test(
    'paths that leave the vault or are hidden are refused before anything runs',
    async () => {
      const { write } = makeVault()
      for (const path of ['../x.md', '/etc/x.md', 'wiki/../../x.md', '.git/config', 'wiki/.hidden/x.md']) {
        const error = await refusal(write.call(page(path, 'x\n')))
        expect(error.code).toBe('INVALID_INPUT')
      }
      const both = await refusal(write.call({ paths: ['wiki/page.md'], stdin: true, fromDisk: true, message: 'm' }))
      expect(both.code).toBe('INVALID_INPUT')
    },
    SLOW,
  )
})

describe('brain.write in a caller-named checkout', () => {
  test(
    "commits there alone: no push, no brain-sync lock, none of the host's environment",
    async () => {
      const host = makeVault()
      const other = makeVault()
      const head = git(host.vault, 'rev-parse', 'HEAD')
      writeFileSync(
        join(other.vault, '.scripts', 'vault-lint.mjs'),
        'console.log(JSON.stringify({ ok: !process.env.AGW_API_SECRET, errors: ["the secret leaked"] }))\n',
      )
      holdLock(host.lockDir, process.pid, 600)
      const had = process.env.AGW_API_SECRET
      process.env.AGW_API_SECRET = 'not-for-the-checkout'
      try {
        const out = await host.write.call(page('wiki/new.md', 'there\n', { vault: other.vault }))
        expect(out).toMatchObject({ committed: true, pushed: false })
        expect(out.pushError).toContain('never pushed')
        expect(out.sha).toBe(git(other.vault, 'rev-parse', 'HEAD'))
      } finally {
        if (had === undefined) delete process.env.AGW_API_SECRET
        else process.env.AGW_API_SECRET = had
      }
      expect(git(other.remote, 'rev-parse', 'master')).not.toBe(git(other.vault, 'rev-parse', 'HEAD'))
      expect(git(host.vault, 'rev-parse', 'HEAD')).toBe(head)
      expect(existsSync(join(host.vault, 'wiki', 'new.md'))).toBe(false)
    },
    SLOW,
  )

  test(
    "naming the host's own vault changes nothing",
    async () => {
      const { vault, write } = makeVault()
      const out = await write.call(page('wiki/page.md', 'named\n', { vault }))
      expect(out).toMatchObject({ committed: true, pushed: true })
    },
    SLOW,
  )

  test(
    "a relative path, a missing one, a plain directory and a directory inside the host's vault are refused",
    async () => {
      const { vault, write } = makeVault()
      const plain = mkdtempSync(join(base, 'plain-'))
      for (const named of ['vault', join(base, 'gone'), plain, join(vault, 'wiki')]) {
        const error = await refusal(write.call(page('wiki/page.md', 'x\n', { vault: named })))
        expect(error.code).toBe('INVALID_INPUT')
      }
      expect(read(vault, 'wiki/page.md')).toBe('# Page\n')
    },
    SLOW,
  )
})
