import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { fail, redactSecrets } from '../errors.ts'
import { defineCapability } from '../procedure.ts'
import { webUsage } from '../web/deps.ts'
import { classOf, type VaultClass } from './classes.ts'
import { type BrainDeps, openVault, type Vault, vaultDir } from './vault.ts'

// `brain.write` (`agw vault write`): the one write port into the vault. Gates in order, each refusal its own error code
// and the caller's disk and index left as they were: the path's class, the page's blob hash, the brain-sync lock, the
// commit caps (counted from the `Vault-Port` trailers of git history, never a state file), the vault's lint. Then the
// named paths alone are committed and pushed fail-soft. A caller may name another checkout (`vault`): what that runs
// and who may is the trusted boundary of the package README. Lifted from the podcast note's git chain (packages/audio/src/workflows/podcast-produce/brain-note.ts).

/** What a test replaces. Every field defaults to production. */
export interface VaultWriteDeps {
  /** brain-sync's mkdir lock (dotfiles brain/brain-sync.sh). Default `~/Library/Caches/brain-sync.lock`. */
  lockDir?: string
  /** Retries of a live lock before `VAULT_LOCKED`. Default 6, as brain-sync tolerates. */
  lockAttempts?: number
  /** Default 5000. */
  lockDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** The interpreter of `.scripts/vault-lint.mjs`. Default `node`. */
  node?: string
}

const LOCK_TTL_MS = 10 * 60_000
/** brain-sync's own rule: a lock without a pid file younger than this is a run still claiming it. */
const PIDLESS_GRACE_MS = 60_000
const DAY_MS = 24 * 60 * 60_000
/** At most this many `derived` commits in the last 24 hours. */
const DERIVED_CAP = 3
/** At most this many `records` commits in the last 24 hours, counted apart from `derived`. */
const RECORDS_CAP = 10
/** At most this many patches (a write with `--expect-hash`) in the last 7 days. */
const PATCH_CAP = 5
const CLASS_CAPS = { derived: DERIVED_CAP, records: RECORDS_CAP } as const
const CAPPED_CLASSES = Object.keys(CLASS_CAPS) as (keyof typeof CLASS_CAPS)[]
const GIT_TIMEOUT_MS = 60_000
const LINT_TIMEOUT_MS = 120_000
const MAX_CONTENT_CHARS = 2_000_000
const BLOB_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const writeInput = z.object({
  paths: z
    .array(z.string().min(1).max(500))
    .min(1)
    .max(50)
    .describe('Vault-relative page paths: exactly one with --stdin, one or more with --from-disk'),
  stdin: z.boolean().default(false).describe('Write the page content read from stdin to the one path, then commit it'),
  fromDisk: z.boolean().default(false).describe('Commit the pages as they already are on disk'),
  content: z
    .string()
    .max(MAX_CONTENT_CHARS)
    .optional()
    .describe('The page content of a --stdin write (the CLI reads it from stdin)'),
  message: z.string().trim().min(1).max(2000).describe('The commit message'),
  expectHash: z
    .string()
    .regex(BLOB_SHA)
    .optional()
    .describe(
      'With --stdin: the git blob sha of the page as it was read; refused unless the page exists and still hashes to it. Counts as a patch',
    ),
  vault: z
    .string()
    .min(1)
    .max(1000)
    .optional()
    .describe(
      "Absolute path of the checkout to write in (the CLI fills it from AGW_BRAIN_DIR). Another one than the host's vault is committed in and never pushed",
    ),
  effectKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\r\n]+$/)
    .optional()
    .describe('Recorded as the Effect-Key trailer of the commit'),
})

const writeOutput = z.object({
  paths: z.array(z.string()).describe('The vault-relative paths committed'),
  committed: z.boolean().describe('A commit was made; false when the pages already matched HEAD'),
  pushed: z.boolean().describe('The push went through; a rejected one is pushed by the 5-minute brain-sync'),
  sha: z.string().describe('The commit made, or HEAD when nothing changed'),
  pushError: z.string().optional().describe('Why the push failed or was not made'),
})

interface Exec {
  ok: boolean
  stdout: string
  stderr: string
}

/** A checkout and the environment its processes (git, its hooks, its lint) get. */
interface Repo {
  root: string
  env: NodeJS.ProcessEnv
}

/** All a caller-named checkout's processes inherit: none of the host's secrets, and no `GIT_*` that could point elsewhere. */
const CHECKOUT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR']

/**
 * One process, argv only (never a shell); a non-zero exit, a spawn failure and a timeout are `ok: false`. In its own
 * process group: a deploy signals the host's group, and a child cut by that reads as a real failure.
 */
async function exec(repo: Repo, file: string, args: string[], timeout: number): Promise<Exec> {
  try {
    const proc = Bun.spawn([file, ...args], {
      cwd: repo.root,
      env: { ...repo.env, GIT_TERMINAL_PROMPT: '0' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      maxBuffer: 32 * 1024 * 1024,
      detached: true,
    })
    // The whole group: a grandchild (ssh under `git push`, a hook) would otherwise hold the pipes past the timeout.
    const timer = setTimeout(() => process.kill(-proc.pid, 'SIGKILL'), timeout)
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      const why = code === 0 ? '' : `${file} exited ${proc.signalCode ?? code}`
      return { ok: code === 0, stdout, stderr: stderr || why }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) }
  }
}

const git = (repo: Repo, args: string[]) => exec(repo, 'git', args, GIT_TIMEOUT_MS)

async function gitOrThrow(repo: Repo, args: string[]): Promise<string> {
  const out = await git(repo, args)
  if (!out.ok) throw new Error(`git ${args[0]} failed: ${redactSecrets(out.stderr.trim().slice(-300))}`)
  return out.stdout
}

const inside = (root: string, real: string) => real === root || real.startsWith(root + sep)
const posix = (path: string) => path.split(sep).join('/')
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code

/** A request path as a vault-relative posix path; `INVALID_INPUT` when it could name anything outside or hidden. */
function cleanWritePath(raw: string): string {
  const refuse = () => fail('INVALID_INPUT', `not a vault page path: ${JSON.stringify(raw.slice(0, 200))}`)
  if (raw.includes('\0') || raw.includes('\\') || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw refuse()
  const parts = raw.split('/').filter((p) => p !== '.')
  if (!parts.length || parts.some((p) => p === '' || p === '..' || p.startsWith('.'))) throw refuse()
  return parts.join('/')
}

/** Gate 1: the path's most specific class must be one the vault commits (not `logs`); no class is refused. */
function classGate(classes: VaultClass[], rel: string): VaultClass {
  const cls = classOf(classes, rel)
  if (!cls) throw fail('VAULT_CLASS_REFUSED', `${rel} is in no class of .scripts/vault-classes.json`)
  if (cls.name === 'logs' || !cls.committed)
    throw fail('VAULT_CLASS_REFUSED', `${rel} is in the ${cls.name} class, which is never committed`)
  return cls
}

/**
 * The absolute path of a page, vetted: the nearest existing ancestor's real path is inside the vault, the real
 * path passes the class gate too (a symlinked directory cannot carry a write into another class), and an existing
 * page is a regular file, never a symlink.
 */
async function resolvePage(root: string, classes: VaultClass[], rel: string): Promise<string> {
  const abs = join(root, rel)
  let ancestor = dirname(abs)
  let real: string | undefined
  while (!real) {
    try {
      real = await realpath(ancestor)
    } catch (error) {
      if (errno(error) !== 'ENOENT' || ancestor === root) throw error
      ancestor = dirname(ancestor)
    }
  }
  const realRel = posix(relative(root, join(real, relative(ancestor, abs))))
  if (!inside(root, real) || realRel.startsWith('..')) throw fail('INVALID_INPUT', `${rel} leaves the vault`)
  classGate(classes, realRel)
  try {
    if (!(await lstat(abs)).isFile()) throw fail('INVALID_INPUT', `${rel} is not a regular file`)
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error
  }
  return abs
}

/** Gate 2: the page exists and `git hash-object` of it equals `expected`. */
async function hashGate(repo: Repo, rel: string, expected: string): Promise<void> {
  try {
    if (!(await lstat(join(repo.root, rel))).isFile()) throw new Error('not a file')
  } catch {
    throw fail('VAULT_HASH_MISMATCH', `${rel} does not exist: --expect-hash patches an existing page only`)
  }
  const actual = (await gitOrThrow(repo, ['hash-object', '--', rel])).trim()
  if (actual !== expected)
    throw fail('VAULT_HASH_MISMATCH', `${rel} changed since it was read: its blob is ${actual}, not ${expected}`)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: a live process of another user.
    return errno(error) === 'EPERM'
  }
}

/** A held lock nobody will release: its pid is dead, its expiry has passed, or it has had no pid past the grace. */
async function stale(dir: string, now: number): Promise<boolean> {
  const read = (name: string) =>
    readFile(join(dir, name), 'utf8').then(
      (t) => t.trim(),
      () => '',
    )
  const [pid, expires] = await Promise.all([read('pid'), read('expires')])
  if (expires && Number(expires) * 1000 < now) return true
  if (/^\d+$/.test(pid)) return !alive(Number(pid))
  try {
    return now - (await lstat(dir)).mtimeMs >= PIDLESS_GRACE_MS
  } catch {
    return false
  }
}

interface Lock {
  dir: string
  token: string
}

/**
 * Gate 3: brain-sync's mkdir lock with a `pid`, an `expires` (epoch seconds, 10 minutes on) and an `owner` token. A
 * stale lock is moved aside atomically (one rename wins) and taken; a live one is retried, then refused.
 */
async function acquireLock(deps: Required<VaultWriteDeps>): Promise<Lock> {
  const dir = deps.lockDir
  await mkdir(dirname(dir), { recursive: true })
  let reclaims = 0
  for (let attempt = 0; ;) {
    try {
      await mkdir(dir)
      const token = randomUUID()
      await Promise.all([
        writeFile(join(dir, 'pid'), String(process.pid)),
        writeFile(join(dir, 'expires'), String(Math.floor((deps.now() + LOCK_TTL_MS) / 1000))),
        writeFile(join(dir, 'owner'), token),
      ])
      return { dir, token }
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error
    }
    if (reclaims < 3 && (await stale(dir, deps.now()))) {
      reclaims++
      const aside = `${dir}.stale-${randomUUID()}`
      try {
        await rename(dir, aside)
        await rm(aside, { recursive: true, force: true })
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error
      }
      continue
    }
    if (attempt++ >= deps.lockAttempts)
      throw fail('VAULT_LOCKED', `the brain-sync lock is held by a live run after ${deps.lockAttempts} retries`)
    await deps.sleep(deps.lockDelayMs)
  }
}

/** Removes the lock only while it is still this call's (an expired one may have been reclaimed by another). */
async function releaseLock(lock: Lock): Promise<void> {
  const owner = await readFile(join(lock.dir, 'owner'), 'utf8').catch(() => '')
  if (owner === lock.token) await rm(lock.dir, { recursive: true, force: true }).catch(() => undefined)
}

/** The `Vault-Port` trailer values of a write: each class it touches, and `patch` for a hash-checked write. */
function portValues(classes: VaultClass[], patch: boolean): string[] {
  return [...new Set(classes.map((c) => c.name)), ...(patch ? ['patch'] : [])]
}

/** Gate 4: the caps, counted from the trailers of HEAD's history in the last 7 days. */
async function capGate(repo: Repo, values: string[], now: number): Promise<void> {
  const capped = CAPPED_CLASSES.filter((c) => values.includes(c))
  const patch = values.includes('patch')
  if (capped.length === 0 && !patch) return
  const since = new Date(now - 7 * DAY_MS).toISOString()
  const out = await git(repo, [
    'log',
    `--since=${since}`,
    '--format=%ct%x09%(trailers:key=Vault-Port,valueonly,separator=%x2C)',
    'HEAD',
  ])
  // An unborn HEAD has no history to count; any other failed log fails closed.
  if (!out.ok && (await git(repo, ['rev-parse', '--verify', '-q', 'HEAD'])).ok)
    throw new Error(`git log failed, the caps cannot be counted: ${redactSecrets(out.stderr.trim().slice(-300))}`)
  const commits = out.ok
    ? out.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [ct, trailers = ''] = line.split('\t')
          return { at: Number(ct) * 1000, values: trailers.split(',').map((v) => v.trim().toLowerCase()) }
        })
    : []
  for (const cls of capped) {
    const n = commits.filter((c) => c.at > now - DAY_MS && c.values.includes(cls)).length
    if (n >= CLASS_CAPS[cls])
      throw fail('VAULT_CAP_REACHED', `${n} ${cls} commits in the last 24 hours: the cap is ${CLASS_CAPS[cls]}`)
  }
  if (patch) {
    const n = commits.filter((c) => c.at > now - 7 * DAY_MS && c.values.includes('patch')).length
    if (n >= PATCH_CAP) throw fail('VAULT_CAP_REACHED', `${n} patches in the last 7 days: the cap is ${PATCH_CAP}`)
  }
}

/** Writes one page through a descriptor opened with `O_NOFOLLOW`; returns how to put back what was there. */
async function writePage(abs: string, content: string): Promise<() => Promise<void>> {
  const before = await readFile(abs).catch((error) => {
    if (errno(error) === 'ENOENT') return null
    throw error
  })
  const created = await mkdir(dirname(abs), { recursive: true })
  const handle = await open(
    abs,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o644,
  )
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
  return async () => {
    if (before) return writeFile(abs, before)
    await unlink(abs).catch(() => undefined)
    // The directories this write made, deepest first; one that holds anything else stays.
    for (let dir = dirname(abs); created && dir.length >= created.length; dir = dirname(dir)) {
      if (
        !(await rmdir(dir).then(
          () => true,
          () => false,
        ))
      )
        break
    }
  }
}

/** Gate 5: `.scripts/vault-lint.mjs --json` over the vault; a lint that does not answer `ok: true` refuses. */
async function lintErrors(repo: Repo, node: string): Promise<string[] | null> {
  const out = await exec(repo, node, ['.scripts/vault-lint.mjs', '--json'], LINT_TIMEOUT_MS)
  let report: { ok?: unknown; errors?: unknown }
  try {
    report = JSON.parse(out.stdout) as typeof report
  } catch {
    return [`vault-lint gave no JSON report: ${out.stderr.trim().slice(0, 200)}`]
  }
  if (report.ok === true) return null
  const errors = Array.isArray(report.errors) ? report.errors.map(String) : []
  return errors.length ? errors : ['vault-lint answered ok: false']
}

/**
 * Commits the named paths from a scratch index (HEAD plus those paths), so a refused commit (a hook, a merge in
 * progress) leaves what the caller had staged; only a commit that was made moves the real index, for those paths alone.
 * False when the pages already match HEAD.
 */
async function commitPaths(repo: Repo, paths: string[], messages: string[], w: Required<VaultWriteDeps>) {
  const dir = await mkdtemp(join(tmpdir(), 'agw-vault-index-'))
  try {
    const scratch: Repo = { root: repo.root, env: { ...repo.env, GIT_INDEX_FILE: join(dir, 'index') } }
    if ((await git(repo, ['rev-parse', '--verify', '-q', 'HEAD'])).ok) await gitOrThrow(scratch, ['read-tree', 'HEAD'])
    await gitOrThrow(scratch, ['add', '--all', '--', ...paths])
    if ((await git(scratch, ['diff', '--cached', '--quiet', '--', ...paths])).ok) return false
    await gitOrThrow(scratch, ['commit', '-q', ...messages.flatMap((m) => ['-m', m]), '--', ...paths])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  // Another git process may hold the index for a moment; left stale, the pages would read as staged reverts.
  for (let attempt = 0; !(await git(repo, ['reset', '-q', '--', ...paths])).ok; attempt++) {
    if (attempt >= w.lockAttempts) {
      console.warn('brain.write: committed, but the index was not updated', { paths })
      break
    }
    await w.sleep(w.lockDelayMs)
  }
  return true
}

/** Where one call writes. */
interface Target {
  vault: Vault
  repo: Repo
  lockDir: string
  push: boolean
}

const sameDir = async (a: string, b: string) => {
  const [x, y] = await Promise.all([stat(a), stat(b)].map((s) => s.catch(() => null)))
  return !!x && !!y && x.dev === y.dev && x.ino === y.ino
}

/**
 * The host's own vault (brain-sync's lock, pushed), or the other checkout the caller named: the root of a git work
 * tree, its processes on `CHECKOUT_ENV` alone, a lock of its own in its git directory, never pushed.
 */
async function openTarget(deps: BrainDeps, named: string | undefined, lockDir: string): Promise<Target> {
  if (named !== undefined && !isAbsolute(named)) throw fail('INVALID_INPUT', 'vault must be an absolute path')
  if (named === undefined || (await sameDir(named, vaultDir(deps)))) {
    const vault = await openVault(deps)
    return { vault, repo: { root: vault.root, env: process.env }, lockDir, push: true }
  }
  const refuse = () => fail('INVALID_INPUT', `vault is not the root of a git work tree: ${named.slice(0, 200)}`)
  const root = await realpath(named).catch(() => {
    throw refuse()
  })
  const env = Object.fromEntries(CHECKOUT_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])))
  const repo: Repo = { root, env }
  const out = await git(repo, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])
  const [top, gitDir] = out.stdout.split('\n')
  if (!out.ok || !top || !gitDir || !(await sameDir(resolve(root, top), root))) throw refuse()
  const vault = await openVault({ ...deps, env: { AGW_BRAIN_DIR: root } })
  return { vault, repo, lockDir: join(gitDir, 'agw-vault.lock'), push: false }
}

export const createWrite = (deps: BrainDeps) =>
  defineCapability({
    id: 'brain.write',
    summary:
      'Write a vault page from stdin, or commit pages changed on disk: class, hash, lock, cap and lint gates, then commit and push',
    input: writeInput,
    output: writeOutput,
    cli: {
      command: ['vault', 'write'],
      positional: ['paths'],
      stdin: 'content',
      stdinOnly: true,
      stdinFlag: 'stdin',
      mutating: true,
      defaultFormat: 'json',
      envPaths: { vault: 'AGW_BRAIN_DIR' },
    },
    async handler(input, ctx) {
      if (input.stdin === input.fromDisk) throw fail('INVALID_INPUT', 'give exactly one of --stdin and --from-disk')
      if (input.stdin && input.paths.length !== 1) throw fail('INVALID_INPUT', '--stdin writes exactly one page')
      if (input.stdin && input.content === undefined)
        throw fail('INVALID_INPUT', '--stdin needs the page content: pipe it on stdin')
      if (input.fromDisk && (input.content !== undefined || input.expectHash))
        throw fail('INVALID_INPUT', '--from-disk takes neither page content nor --expect-hash')
      const w: Required<VaultWriteDeps> = {
        lockDir: join(homedir(), 'Library', 'Caches', 'brain-sync.lock'),
        lockAttempts: 6,
        lockDelayMs: 5000,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: Date.now,
        node: 'node',
        ...deps.write,
      }
      const { vault, repo, lockDir, push: pushes } = await openTarget(deps, input.vault, w.lockDir)
      const { root } = vault
      // A local write sends nothing out and costs nothing: priced at $0, not unknown.
      ctx.addUsage(webUsage('brain-vault', 0))

      const paths = [...new Set(input.paths.map(cleanWritePath))]
      const classes = paths.map((rel) => classGate(vault.classes, rel))
      const pages = await Promise.all(paths.map((rel) => resolvePage(root, vault.classes, rel)))
      if (input.expectHash) await hashGate(repo, paths[0] as string, input.expectHash)

      const lock = await acquireLock({ ...w, lockDir })
      try {
        // Again under the lock: the page may have changed while the call waited for it.
        if (input.expectHash) await hashGate(repo, paths[0] as string, input.expectHash)
        const values = portValues(classes, input.expectHash !== undefined)
        await capGate(repo, values, w.now())

        if (input.fromDisk) {
          for (const rel of paths) {
            const exists = await lstat(join(root, rel)).then(
              () => true,
              () => false,
            )
            if (!exists && !(await git(repo, ['cat-file', '-e', `HEAD:${rel}`])).ok)
              throw fail('INVALID_INPUT', `${rel} is neither on disk nor in HEAD`)
          }
        }
        // Only a --stdin write changes the caller's tree, so only it has anything to put back.
        const restore = input.stdin ? await writePage(pages[0] as string, input.content as string) : undefined
        const trailers = [
          ...values.map((v) => `Vault-Port: ${v}`),
          ...(input.effectKey ? [`Effect-Key: ${input.effectKey}`] : []),
        ].join('\n')
        let committed: boolean
        try {
          const errors = await lintErrors(repo, w.node)
          if (errors) {
            const kept = restore ? 'the page was restored' : 'your files and staging are untouched'
            throw fail('VAULT_LINT_FAILED', `vault-lint failed, ${kept}: ${errors.slice(0, 5).join('; ')}`)
          }
          committed = await commitPaths(repo, paths, [input.message, trailers], w)
        } catch (error) {
          await restore?.()
          throw error
        }
        const sha = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
        if (!committed) return { paths, committed, pushed: false, sha }
        if (!pushes)
          return {
            paths,
            committed,
            pushed: false,
            sha,
            pushError: 'not pushed: a caller-named checkout is never pushed',
          }
        const push = await git(repo, ['push'])
        return {
          paths,
          committed,
          pushed: push.ok,
          sha,
          ...(push.ok ? {} : { pushError: redactSecrets(push.stderr.trim().slice(-300)) }),
        }
      } finally {
        await releaseLock(lock)
      }
    },
  })
