// The checkout of a review job: a throwaway shared clone at the head, or the parked checkout of an earlier review of the
// repository switched to it (README.md §The job dir). A fresh clone writes every tracked file; a switch writes only the
// files that differ.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tail } from '../process.ts'
import { removeEscapingSymlinks } from './clone.ts'
import type { ReviewContext, SweepFiles } from './context.ts'
import { discardDir } from './trash.ts'

/** Trees parked for one object store: three served 96 % of a week's prepares. */
const PARKED_PER_STORE = 3
const STALE_PARKED_MS = 24 * 3_600_000
const CLONE_TIMEOUT_MS = 120_000
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']

const parkedRoot = (ctx: ReviewContext) => join(ctx.stateDir, 'review-parked')

/** One directory per object store: every linked worktree of a repository shares it. */
const parkedDir = (ctx: ReviewContext, objects: string) =>
  join(parkedRoot(ctx), createHash('sha256').update(realpathSync(objects)).digest('hex').slice(0, 16))

/** Sorts by the time it was parked, which the sweep reads back. */
const parkedName = (now: number) => `${String(now).padStart(15, '0')}-${randomUUID()}`

const warn = (what: string, error: unknown) =>
  console.warn(`[agw-review] ${what}: ${error instanceof Error ? error.message : String(error)}`)

async function git(ctx: ReviewContext, cwd: string, args: string[]): Promise<string> {
  const r = await ctx.exec(['git', ...args], { cwd, timeoutMs: CLONE_TIMEOUT_MS, env: { GIT_LFS_SKIP_SMUDGE: '1' } })
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${tail(r.stderr) || `exit ${r.code}`}`)
  return r.stdout.trim()
}

const cloneShared = (ctx: ReviewContext, root: string, dir: string) =>
  git(ctx, root, ['clone', '--quiet', '--shared', '--no-checkout', '--', root, dir])

/** `tree` is gone when this returns: parked for the next review of its repository, or in the trash when it cannot be. */
export function parkTree(ctx: ReviewContext, tree: string): void {
  if (!lstatSync(tree, { throwIfNoEntry: false })) return
  try {
    // A shared clone names the store it borrows from; the caller's worktree may be gone by now.
    const objects = readFileSync(join(tree, '.git/objects/info/alternates'), 'utf8').split('\n', 1)[0] ?? ''
    const dir = parkedDir(ctx, objects)
    mkdirSync(dir, { recursive: true })
    const oldestFirst = readdirSync(dir).toSorted()
    const surplus = Math.max(0, oldestFirst.length - PARKED_PER_STORE + 1)
    for (const name of oldestFirst.slice(0, surplus)) discardDir(ctx.clonePorts, join(dir, name))
    renameSync(tree, join(dir, parkedName(ctx.now().getTime())))
  } catch (error) {
    warn(`could not park ${tree}, deleting it`, error)
    discardDir(ctx.clonePorts, tree)
  }
}

/** Renames the newest parked tree of the store to `tree`; false when there is none. The rename decides between two prepares. */
function takeParked(dir: string, tree: string): boolean {
  if (!existsSync(dir)) return false
  for (const name of readdirSync(dir).toSorted().toReversed()) {
    try {
      renameSync(join(dir, name), tree)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return false
}

/**
 * Switches a taken tree to `head`; throws unless it then equals it. Of the old `.git` only the index stays (it is what
 * makes the switch fast): config, refs, hooks and excludes are those of a new clone.
 */
async function switchTree(ctx: ReviewContext, at: { root: string; tree: string; head: string }): Promise<void> {
  const { root, tree, head } = at
  const fresh = join(dirname(tree), 'fresh')
  try {
    await cloneShared(ctx, root, fresh)
    renameSync(join(tree, '.git/index'), join(fresh, '.git/index'))
    discardDir(ctx.clonePorts, join(tree, '.git'))
    renameSync(join(fresh, '.git'), join(tree, '.git'))
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
  // Attributes decide how a file is written, and a switch leaves a file whose content is the same: exit 1 when they differ.
  await git(ctx, tree, ['diff', '--cached', '--quiet', head, '--', ':(glob)**/.gitattributes'])
  await git(ctx, tree, [...NO_HOOKS, 'checkout', '--quiet', '--force', '--detach', head])
  await git(ctx, tree, [...NO_HOOKS, 'clean', '--quiet', '-ffdx'])
  const now = await git(ctx, tree, ['rev-parse', 'HEAD'])
  if (now !== head) throw new Error(`HEAD is ${now}, not ${head}`)
  const dirty = await git(ctx, tree, ['status', '--porcelain', '--ignored', '--untracked-files=all'])
  if (dirty) throw new Error(`not clean after the switch: ${tail(dirty)}`)
}

/** True when `tree` is a parked checkout, now at `head`. Any failure leaves no tree and is logged: the caller clones. */
async function reuseParked(ctx: ReviewContext, at: { root: string; tree: string; head: string }): Promise<boolean> {
  try {
    const common = await git(ctx, at.root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (!takeParked(parkedDir(ctx, join(common, 'objects')), at.tree)) return false
    await switchTree(ctx, at)
    return true
  } catch (error) {
    warn('a parked checkout was not reused, cloning', error)
    discardDir(ctx.clonePorts, at.tree)
    return false
  }
}

/** The checkout of `root` at `head` in `tree`, a path no other job has. */
export async function makeTree(ctx: ReviewContext, at: { root: string; tree: string; head: string }): Promise<void> {
  if (!(await reuseParked(ctx, at))) {
    await cloneShared(ctx, at.root, at.tree)
    await git(ctx, at.tree, [...NO_HOOKS, 'checkout', '--quiet', '--detach', at.head])
  }
  removeEscapingSymlinks(at.tree)
}

/** Trees parked for over 24 h go to the trash; the rename keeps a prepare from taking one that is being deleted. */
export async function sweepParked(ctx: ReviewContext, files: SweepFiles): Promise<void> {
  const root = parkedRoot(ctx)
  if (!existsSync(root)) return
  for (const store of await files.readdir(root)) {
    for (const { name } of await files.readdir(join(root, store.name))) {
      const parkedAt = Number(name.split('-', 1)[0])
      if (ctx.now().getTime() - parkedAt < STALE_PARKED_MS) continue
      discardDir(ctx.clonePorts, join(root, store.name, name))
    }
  }
}
