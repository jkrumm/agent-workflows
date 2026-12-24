// Where a review's commits come from: the caller's toplevel, the repo identity, the scope's base and head (an uncommitted
// change becomes a snapshot commit), and the thread. The caller's index, HEAD, refs and work tree are never written.
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { type Exec, tail } from '../process.ts'
import { cloneForRef, removeClone, type ReviewPorts } from './clone.ts'
import { branchProblem, scopeProblem, splitRange } from './scope.ts'
import type { GitRunner } from './route.ts'
import { ReviewError } from './schema.ts'

const GIT_TIMEOUT_MS = 60_000
const AGW_IDENTITY = {
  GIT_AUTHOR_NAME: 'agw',
  GIT_AUTHOR_EMAIL: 'agw@localhost',
  GIT_COMMITTER_NAME: 'agw',
  GIT_COMMITTER_EMAIL: 'agw@localhost',
}

/** stdout, or null when git exits non-zero (a missing object, a failed ancestry test). */
export const tryGit = (git: GitRunner, cwd: string, args: string[]): Promise<string | null> =>
  git(cwd, args).catch(() => null)

export const isAncestor = async (git: GitRunner, cwd: string, a: string, b: string): Promise<boolean> =>
  (await tryGit(git, cwd, ['merge-base', '--is-ancestor', a, b])) !== null

/**
 * The stable patch-id of `git diff base head`: equal for two diffs of the same files with the same added, removed **and
 * context** lines, whatever the line numbers. `context: 0` leaves the context out, so it also matches added lines that sit somewhere else
 * in the file: a filter, never proof on its own. null for an empty diff or any failed git call (never an error).
 */
export async function patchId(
  git: GitRunner,
  cwd: string,
  base: string,
  head: string,
  options: { context?: 0; onSpawn?: () => void } = {},
): Promise<string | null> {
  const unified = options.context === undefined ? [] : [`--unified=${options.context}`]
  const diff = await tryGit(git, cwd, ['diff', '--no-color', '--no-ext-diff', '--no-renames', ...unified, base, head])
  if (!diff?.trim()) return null
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    options.onSpawn?.() // the one git process that does not go through `git`
    const proc = Bun.spawn(['git', 'patch-id', '--stable'], {
      cwd,
      env,
      stdin: new TextEncoder().encode(diff),
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: GIT_TIMEOUT_MS, // a hang guard, as for every other git call; a kill exits non-zero → no match
    })
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return code === 0 ? out.trim().split(/\s+/)[0] || null : null
  } catch {
    return null
  }
}

/** Pairs per `diff-tree` process: bounds one call's run time (the hang guard) and its output. */
const PAIRS_PER_CALL = 200

/**
 * `git diff-tree --stdin` over many (from, to) tree pairs: the output lines of each pair, in the order asked. One process
 * per `PAIRS_PER_CALL` pairs, never one per pair. `paths` are literal file names. Every tree must exist.
 */
export async function diffTrees(
  git: GitRunner,
  cwd: string,
  pairs: [from: string, to: string][],
  options: { args: string[]; paths?: string[] },
): Promise<string[][]> {
  const args = ['--literal-pathspecs', 'diff-tree', '--stdin', '-r', '--no-renames', ...options.args]
  if (options.paths) args.push('--', ...options.paths)
  const answers = new Map<string, string[]>()
  for (let start = 0; start < pairs.length; start += PAIRS_PER_CALL) {
    const asked = pairs.slice(start, start + PAIRS_PER_CALL)
    const out = await git(cwd, args, asked.map(([from, to]) => `${from} ${to}\n`).join(''))
    // a pair that differs answers with a header line of its two ids, then lines that each hold a tab. One with nothing to
    // show may leave the header out (it does under a pathspec), so an answer is found by its header, never by position
    let lines: string[] = []
    for (const line of out.split('\n')) {
      if (!line) continue
      if (line.includes('\t')) lines.push(line)
      else {
        lines = []
        answers.set(line, lines)
      }
    }
  }
  return pairs.map(([from, to]) => answers.get(`${from} ${to}`) ?? [])
}

/**
 * The tree of `git diff base head` applied to `onto` by git's own three-way merge, as a rebase does it. null on a
 * conflict or any failed git call. Only unreferenced objects land in the object store.
 */
export async function replayTree(
  git: GitRunner,
  cwd: string,
  base: string,
  head: string,
  onto: string,
): Promise<string | null> {
  const out = await tryGit(git, cwd, [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    `--merge-base=${base}`,
    onto,
    head,
  ])
  return out?.split('\n')[0]?.trim() || null
}

const commitOf = async (git: GitRunner, cwd: string, ref: string): Promise<string> => {
  const out = await tryGit(git, cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (!out?.trim()) throw new ReviewError(`"${ref}" is not a commit in ${cwd}`)
  return out.trim()
}

/** The realpath of the toplevel of the work tree `cwd` is in. */
export async function resolveRoot(git: GitRunner, cwd: string): Promise<string> {
  let invoked: string
  try {
    if (!statSync(cwd).isDirectory()) throw new ReviewError(`cwd is not a directory: ${cwd}`)
    invoked = realpathSync(cwd)
  } catch (error) {
    if (error instanceof ReviewError) throw error
    throw new ReviewError(`cwd does not exist: ${cwd}`)
  }
  const top = await tryGit(git, invoked, ['rev-parse', '--show-toplevel'])
  if (!top?.trim()) throw new ReviewError(`cwd is not a git work tree: ${invoked}`)
  return realpathSync(top.trim())
}

/** `https://user:pw@github.com/o/n.git`, `git@github.com:o/n.git`, `ssh://git@github.com/o/n` → `github.com/o/n`. */
export function normalizeOrigin(url: string): string | null {
  let rest = url.trim()
  if (!rest) return null
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest)
  if (scheme) {
    if (rest.toLowerCase().startsWith('file://')) return null
    rest = rest.slice(scheme[0].length)
  } else {
    // scp-like `user@host:path`; a local path is not an identity of its own
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(rest)
    if (!scp) return null
    rest = `${scp[1]}/${scp[2]}`
  }
  rest = rest.replace(/^[^@/]*@/, '') // credentials
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const host = rest.slice(0, slash).toLowerCase().replace(/:\d+$/, '')
  const path = rest
    .slice(slash + 1)
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
  return path ? `${host}/${path}` : null
}

/** One identity for every worktree and clone of a repo: its origin, else the main worktree's toplevel. */
export async function repoIdentity(git: GitRunner, root: string): Promise<string> {
  const origin = await tryGit(git, root, ['remote', 'get-url', 'origin'])
  const normalized = origin ? normalizeOrigin(origin) : null
  if (normalized) return normalized
  const common = (await git(root, ['rev-parse', '--git-common-dir'])).trim()
  const abs = isAbsolute(common) ? common : resolve(root, common)
  return realpathSync(dirname(realpathSync(abs)))
}

export const threadId = (repo: string, key: string): string =>
  createHash('sha256').update(`${repo}\0${key}`).digest('hex').slice(0, 12)

/**
 * The work tree's changes as a commit on HEAD, through a temporary index: only unreferenced objects land in the
 * caller's object store. No change against HEAD → HEAD itself (an empty diff).
 */
async function snapshot(exec: Exec, root: string): Promise<{ head: string; snapshot: boolean }> {
  const index = join(tmpdir(), `agw-review-index-${randomBytes(8).toString('hex')}`)
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const r = await exec(['git', ...args], {
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
      env: { GIT_INDEX_FILE: index, ...env },
    })
    if (r.code !== 0) throw new ReviewError(`snapshot: git ${args[0]} failed: ${tail(r.stderr) || `exit ${r.code}`}`)
    return r.stdout.trim()
  }
  try {
    const head = await run(['rev-parse', '--verify', 'HEAD^{commit}'])
    await run(['read-tree', 'HEAD'])
    await run(['add', '-A'])
    const tree = await run(['write-tree'])
    if (tree === (await run(['rev-parse', 'HEAD^{tree}']))) return { head, snapshot: false }
    const commit = await run(['commit-tree', tree, '-p', head, '-m', 'agw review snapshot'], AGW_IDENTITY)
    return { head: commit, snapshot: true }
  } finally {
    rmSync(index, { force: true })
    rmSync(`${index}.lock`, { force: true })
  }
}

export type ScopeRequest = { scope?: string; pr?: number; branch?: string }

export interface ResolvedScope {
  /** Where base and head live: the caller's toplevel, or the review clone of a pr/branch. */
  gitDir: string
  base: string
  head: string
  snapshot: boolean
  /** The thread key without `--thread`. */
  key: string
  /** One line for intent.md. */
  label: string
  /** pr/branch: the review clone, already checked out at head. */
  clone: string | null
  /** What resolution did that the caller did not ask for: the base moved to the merge base. */
  note?: string
}

/** The scope's base and head. pr/branch fetch into a throwaway clone (`cloneForRef`, keyed by `cloneKey`). */
export async function resolveScope(
  ports: { git: GitRunner; exec: Exec; clonePorts: ReviewPorts },
  root: string,
  request: ScopeRequest,
  cloneKey: string,
): Promise<ResolvedScope> {
  const { git } = ports
  const { pr, branch } = request
  if (pr !== undefined && branch !== undefined) throw new ReviewError('`pr` and `branch` are mutually exclusive')
  if ((pr !== undefined || branch !== undefined) && request.scope !== undefined) {
    throw new ReviewError('`scope` must be omitted with `pr` or `branch`')
  }
  if (pr !== undefined || branch !== undefined) {
    const unsafe = branch === undefined ? null : branchProblem(branch)
    if (unsafe) throw new ReviewError(`invalid branch: ${unsafe}`)
    const made = await cloneForRef(ports.clonePorts, root, cloneKey, pr !== undefined ? { pr } : { branch })
    if ('error' in made) throw new ReviewError(made.error)
    const mergeBase = await tryGit(git, made.dir, ['merge-base', made.baseOid, made.headOid])
    if (!mergeBase?.trim()) {
      removeClone(ports.clonePorts, made.dir)
      throw new ReviewError(`no merge base between ${made.headOid} and origin's default branch`)
    }
    const what = pr !== undefined ? `pr:${pr}` : `branch:${branch}`
    return {
      gitDir: made.dir,
      base: mergeBase.trim(),
      head: made.headOid,
      snapshot: false,
      key: what,
      label:
        pr !== undefined
          ? `Scope: pull request #${pr} against origin's default branch`
          : `Scope: branch ${branch} against origin's default branch`,
      clone: made.dir,
    }
  }

  const scope = request.scope ?? 'uncommitted'
  const problem = scopeProblem(scope)
  if (problem) throw new ReviewError(`invalid scope: ${problem}`)
  // Two branches cut from the same base are two changes: the checked-out branch is part of the key (detached HEAD: base only).
  const branchName = (await tryGit(git, root, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim()
  const at = (base: string, head: string, label: string, snap = false): ResolvedScope => ({
    gitDir: root,
    base,
    head,
    snapshot: snap,
    key: branchName ? `base:${base}@${branchName}` : `base:${base}`,
    label,
    clone: null,
  })
  if (scope === 'uncommitted') {
    const base = await commitOf(git, root, 'HEAD')
    const snap = await snapshot(ports.exec, root)
    return at(base, snap.head, `Scope: uncommitted changes on ${base.slice(0, 12)}`, snap.snapshot)
  }
  if (scope === 'head') {
    return at(await commitOf(git, root, 'HEAD~1'), await commitOf(git, root, 'HEAD'), 'Scope: the last commit')
  }
  const range = splitRange(scope)
  if (range) {
    const from = await commitOf(git, root, range.from || 'HEAD')
    const to = await commitOf(git, root, range.to || 'HEAD')
    if (await isAncestor(git, root, from, to)) return at(from, to, `Scope: ${scope}`)
    // `a` moved past the point `b` branched from (origin/master after master advanced): a plain a..b would show master's
    // own commits reversed. The change is what `b` added since the merge base.
    const mergeBase = (await tryGit(git, root, ['merge-base', from, to]))?.trim()
    if (!mergeBase) throw new ReviewError(`no merge base between ${range.from || 'HEAD'} and ${range.to || 'HEAD'}`)
    const note = `${range.from || 'HEAD'} is not an ancestor of ${range.to || 'HEAD'}: diffed from the merge base ${mergeBase.slice(0, 12)} (${range.from || 'HEAD'}...${range.to || 'HEAD'})`
    return { ...at(mergeBase, to, `Scope: ${scope}, from the merge base ${mergeBase.slice(0, 12)}`), note }
  }
  const ref = await commitOf(git, root, scope)
  const head = await commitOf(git, root, 'HEAD')
  const mergeBase = await tryGit(git, root, ['merge-base', ref, head])
  if (!mergeBase?.trim()) throw new ReviewError(`no merge base between ${scope} and HEAD`)
  return at(mergeBase.trim(), head, `Scope: ${scope}..HEAD`)
}
