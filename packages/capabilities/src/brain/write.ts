import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { fail, redactSecrets } from '../errors.ts'
import { defineCapability } from '../procedure.ts'
import { webUsage } from '../web/deps.ts'
import { classOf, type VaultClass } from './classes.ts'
import { type BrainDeps, openVault } from './vault.ts'

// `brain.write` (`agw vault write`): the one write port into the vault. Gates in order, each refusal its own error code
// and nothing written: the path's class, the page's blob hash, the brain-sync lock, the commit caps (counted from the
// `Vault-Port` trailers of git history, never a state file), the vault's lint. Then the named paths alone are committed
// and pushed fail-soft. Lifted from the podcast note's git chain (packages/audio/src/workflows/podcast-produce/brain-note.ts).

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
/** At most this many `derived` or `records` commits in the last 24 hours. */
export const DERIVED_CAP = 3
/** At most this many patches (a write with `--expect-hash`) in the last 7 days. */
export const PATCH_CAP = 5
const CAPPED_CLASSES = new Set(['derived', 'records'])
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
  pushError: z.string().optional().describe('Why the push failed'),
})

interface Exec {
  ok: boolean
  stdout: string
  stderr: string
}

/** One process, argv only (never a shell); a non-zero exit, a spawn failure and a timeout are `ok: false`. */
function exec(cwd: string, file: string, args: string[], timeout: number): Promise<Exec> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr: stderr || error?.message || '' }),
    )
  })
}

const git = (cwd: string, args: string[]) => exec(cwd, 'git', args, GIT_TIMEOUT_MS)

async function gitOrThrow(cwd: string, args: string[]): Promise<string> {
  const out = await git(cwd, args)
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
async function hashGate(root: string, rel: string, expected: string): Promise<void> {
  try {
    if (!(await lstat(join(root, rel))).isFile()) throw new Error('not a file')
  } catch {
    throw fail('VAULT_HASH_MISMATCH', `${rel} does not exist: --expect-hash patches an existing page only`)
  }
  const actual = (await gitOrThrow(root, ['hash-object', '--', rel])).trim()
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
async function capGate(root: string, values: string[], now: number): Promise<void> {
  const capped = values.some((v) => CAPPED_CLASSES.has(v))
  const patch = values.includes('patch')
  if (!capped && !patch) return
  const since = new Date(now - 7 * DAY_MS).toISOString()
  const out = await git(root, [
    'log',
    `--since=${since}`,
    '--format=%ct%x09%(trailers:key=Vault-Port,valueonly,separator=%x2C)',
    'HEAD',
  ])
  // An unborn HEAD has no history to count; any other failed log fails closed.
  if (!out.ok && (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).ok)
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
  if (capped) {
    const n = commits.filter((c) => c.at > now - DAY_MS && c.values.some((v) => CAPPED_CLASSES.has(v))).length
    if (n >= DERIVED_CAP)
      throw fail('VAULT_CAP_REACHED', `${n} derived or records commits in the last 24 hours: the cap is ${DERIVED_CAP}`)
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

/** Puts pages committed from disk back to HEAD: a tracked page is checked out, an untracked one removed. */
async function restoreFromHead(root: string, rels: string[]): Promise<void> {
  await git(root, ['reset', '-q', '--', ...rels])
  for (const rel of rels) {
    const tracked = (await git(root, ['cat-file', '-e', `HEAD:${rel}`])).ok
    if (tracked) await gitOrThrow(root, ['checkout', 'HEAD', '--', rel])
    else await unlink(join(root, rel)).catch(() => undefined)
  }
}

/** Gate 5: `.scripts/vault-lint.mjs --json` over the vault; a lint that does not answer `ok: true` refuses. */
async function lintErrors(root: string, node: string): Promise<string[] | null> {
  const out = await exec(root, node, ['.scripts/vault-lint.mjs', '--json'], LINT_TIMEOUT_MS)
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
      const vault = await openVault(deps)
      const { root } = vault
      // A local write sends nothing out and costs nothing: priced at $0, not unknown.
      ctx.addUsage(webUsage('brain-vault', 0))

      const paths = [...new Set(input.paths.map(cleanWritePath))]
      const classes = paths.map((rel) => classGate(vault.classes, rel))
      const pages = await Promise.all(paths.map((rel) => resolvePage(root, vault.classes, rel)))
      if (input.expectHash) await hashGate(root, paths[0] as string, input.expectHash)

      const lock = await acquireLock(w)
      try {
        // Again under the lock: the page may have changed while the call waited for it.
        if (input.expectHash) await hashGate(root, paths[0] as string, input.expectHash)
        const values = portValues(classes, input.expectHash !== undefined)
        await capGate(root, values, w.now())

        if (input.fromDisk) {
          for (const rel of paths) {
            const exists = await lstat(join(root, rel)).then(
              () => true,
              () => false,
            )
            if (!exists && !(await git(root, ['cat-file', '-e', `HEAD:${rel}`])).ok)
              throw fail('INVALID_INPUT', `${rel} is neither on disk nor in HEAD`)
          }
        }
        const restore = input.stdin
          ? await writePage(pages[0] as string, input.content as string)
          : () => restoreFromHead(root, paths)

        const errors = await lintErrors(root, w.node)
        if (errors) {
          await restore()
          throw fail(
            'VAULT_LINT_FAILED',
            `vault-lint failed, the pages were restored: ${errors.slice(0, 5).join('; ')}`,
          )
        }

        const status = await gitOrThrow(root, ['status', '--porcelain', '--', ...paths])
        if (status.trim() === '') {
          const head = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim()
          return { paths, committed: false, pushed: false, sha: head }
        }
        const trailers = [
          ...values.map((v) => `Vault-Port: ${v}`),
          ...(input.effectKey ? [`Effect-Key: ${input.effectKey}`] : []),
        ].join('\n')
        try {
          await gitOrThrow(root, ['add', '--all', '--', ...paths])
          await gitOrThrow(root, ['commit', '-q', '-m', input.message, '-m', trailers, '--', ...paths])
        } catch (error) {
          if (input.stdin) {
            await git(root, ['reset', '-q', '--', ...paths])
            await restore()
          }
          throw error
        }
        const sha = (await gitOrThrow(root, ['rev-parse', 'HEAD'])).trim()
        const push = await git(root, ['push'])
        return {
          paths,
          committed: true,
          pushed: push.ok,
          sha,
          ...(push.ok ? {} : { pushError: redactSecrets(push.stderr.trim().slice(-300)) }),
        }
      } finally {
        await releaseLock(lock)
      }
    },
  })
