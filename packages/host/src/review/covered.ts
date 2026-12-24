// `agw review covered`: does every first-parent commit of a range sit under a submitted review at its required tier?
// The wave gate and the software factory read `covered`; the router is `routeRange`, never a second copy.
//
// It answers from the ledger and from git, never from a model, and its cost is the number of git processes: the host runs
// it at load 30, and a busy repo holds more than a thousand jobs in the window. So every question about history (is A an
// ancestor of B, which commits are a job's, does the reviewed head exist) is answered from one in-process commit graph,
// the commit facts come from one `git log`, what differs between two trees comes from batched `git diff-tree` calls, and
// a git process for a (commit, job) pair is made only for a job those reads cannot rule out.
import { createHash } from 'node:crypto'
import type { Annotate } from '../operations.ts'
import type { ReviewContext } from './context.ts'
import type { CoverJob } from './ledger.ts'
import { diffTrees, patchId, replayTree, repoIdentity, resolveRoot, tryGit } from './repo.ts'
import {
  atLeast,
  DEFAULT_REVIEW_CONFIG,
  type GitRunner,
  keepsReview,
  maxTier,
  parseReviewMd,
  type ReviewConfig,
  routeRange,
  TEST,
  type Tier,
} from './route.ts'
import { type CoveredOutputValue, ReviewError } from './schema.ts'
import { scopeProblem, splitRange } from './scope.ts'

const CANDIDATE_DAYS = 30
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
/** Commits routed at once: git processes in flight, not CPU. */
const CONCURRENCY = 4
const RELATED_LIMIT = 3
/** A longer list of paths is not named to git: the unrestricted diff answers. */
const NAMED_PATHS = 200
const FIELD = '\x1f'
const RECORD = '\x1e'

interface CommitFacts {
  sha: string
  parent: string | null
  tree: string
  subject: string
}

/** One reviewed change, `git diff base head`, that a landed commit can repeat. */
type Change = [base: string, head: string]

/** The commit graph of the range's head and the jobs' bases and heads, with generation numbers to cut every ancestry walk short. */
interface Graph {
  has: (sha: string) => boolean
  treeOf: (sha: string) => string | undefined
  /** The commits of `base..head` as (first parent, commit), oldest first; not a merge that brings history `base` holds. */
  commitsOf: (base: string, head: string) => Change[]
  /** `a` is `b` or an ancestor of `b`. A commit the graph does not hold is nobody's ancestor. */
  reaches: (a: string, b: string) => boolean
}

async function commitGraph(git: GitRunner, root: string, tip: string, heads: string[]): Promise<Graph> {
  // `--ignore-missing`: a job head that was a snapshot commit and has been collected is left out, never an error
  const format = ['--no-commit-header', '--format=%H %T %P', '--topo-order', '--ignore-missing']
  const out = await tryGit(git, root, ['rev-list', ...format, tip, ...heads])
  if (out === null) throw new Error(`could not read the commit graph of ${root}`)
  const parents = new Map<string, string[]>()
  const trees = new Map<string, string>()
  const order: string[] = []
  for (const line of out.split('\n')) {
    const [sha, tree, ...rest] = line.split(' ')
    if (!sha || !tree) continue
    trees.set(sha, tree)
    parents.set(sha, rest.filter(Boolean))
    order.push(sha)
  }
  // topo order lists a child before its parents: walking it backwards sees every parent first
  const generation = new Map<string, number>()
  for (let i = order.length - 1; i >= 0; i--) {
    const sha = order[i]!
    generation.set(sha, 1 + Math.max(0, ...(parents.get(sha) ?? []).map((p) => generation.get(p) ?? 0)))
  }
  const verdicts = new Map<string, boolean>()
  const reaches = (a: string, b: string): boolean => {
    if (a === b) return parents.has(a)
    const floor = generation.get(a)
    if (floor === undefined || !parents.has(b)) return false
    const key = `${a} ${b}`
    const known = verdicts.get(key)
    if (known !== undefined) return known
    const seen = new Set([b])
    const stack = [b]
    let found = false
    while (stack.length > 0 && !found) {
      for (const parent of parents.get(stack.pop()!) ?? []) {
        if (parent === a) {
          found = true
          break
        }
        if (seen.has(parent) || (generation.get(parent) ?? 0) <= floor) continue
        seen.add(parent)
        stack.push(parent)
      }
    }
    verdicts.set(key, found)
    return found
  }
  // A merge's first-parent diff is what it brought in. A review of `base..head` read that only if `base` held none of it:
  // merging the base branch brings commits the diff starts after.
  const bringsOnlyNew = (merge: string[], base: string): boolean => {
    const [first, ...others] = merge as [string, ...string[]]
    const seen = new Set<string>()
    while (others.length > 0) {
      const sha = others.pop()!
      if (seen.has(sha) || reaches(sha, first)) continue
      if (reaches(sha, base)) return false
      seen.add(sha)
      others.push(...(parents.get(sha) ?? []))
    }
    return true
  }
  const commitsOf = (base: string, head: string): Change[] => {
    if (!parents.has(base) || !parents.has(head)) return []
    const found: Change[] = []
    const seen = new Set<string>()
    const stack = [head]
    while (stack.length > 0) {
      const sha = stack.pop()!
      if (seen.has(sha) || reaches(sha, base)) continue
      seen.add(sha)
      const mine = parents.get(sha) ?? []
      if (mine.length === 1 || (mine.length > 1 && bringsOnlyNew(mine, base))) found.push([mine[0]!, sha])
      stack.push(...mine)
    }
    return found.reverse()
  }
  return { has: (sha) => parents.has(sha), treeOf: (sha) => trees.get(sha), commitsOf, reaches }
}

const pathSet = (paths: string[]): string => [...paths].sort().join('\n')

/** One line of `diff-tree --raw`: `:<mode> <mode> <old> <new> <status>\t<path>`. */
function rawEntry(line: string) {
  const [meta = '', ...rest] = line.split('\t')
  const [, , from = '', to = '', status = ''] = meta.split(' ')
  return { from, to, status, path: rest.join('\t') }
}

/** `items` through `work`, at most `limit` at a time; the results keep the order of `items`. */
async function pooled<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await work(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

/** One promise per key: the same question is never put to git twice. */
function memo<T>(cache = new Map<string, Promise<T>>()) {
  return (key: string, make: () => Promise<T>): Promise<T> => {
    let hit = cache.get(key)
    if (!hit) {
      hit = make()
      cache.set(key, hit)
    }
    return hit
  }
}

type Phase = 'ledger' | 'graph' | 'index' | 'examine'

/**
 * Where one call's time goes, as attributes of its request span. A phase is the wall time in which at least one commit
 * was in it, so commits examined side by side are not added up; `graph` and `index` lie inside `examine`.
 */
function coverMeter() {
  const phases = new Map<Phase, { ms: number; active: number; since: number }>()
  const attributes: Record<string, string | number> = {}
  let gitProcesses = 0
  return {
    spawned: () => void gitProcesses++,
    set: (name: 'repo_hash' | 'commits' | 'candidate_jobs', value: string | number) =>
      void (attributes[`agw.review.${name}`] = value),
    async time<T>(name: Phase, work: () => Promise<T>): Promise<T> {
      const phase = phases.get(name) ?? { ms: 0, active: 0, since: 0 }
      phases.set(name, phase)
      if (phase.active++ === 0) phase.since = performance.now()
      try {
        return await work()
      } finally {
        if (--phase.active === 0) phase.ms += performance.now() - phase.since
      }
    },
    /** A phase the call never entered is absent; one still running when another commit failed counts up to now. */
    attributes: (): Record<string, string | number> => {
      const now = performance.now()
      const spent = [...phases].map(([name, { ms, active, since }]) => [
        `agw.review.${name}_ms`,
        Math.round(active > 0 ? ms + now - since : ms),
      ])
      return { ...attributes, 'agw.review.git_processes': gitProcesses, ...Object.fromEntries(spent) }
    },
  }
}

/** `annotate` gets the call's measures once, also when it fails. */
export async function covered(
  ctx: ReviewContext,
  input: { cwd: string; range: string },
  annotate?: Annotate,
): Promise<CoveredOutputValue> {
  const meter = coverMeter()
  const git: GitRunner = (cwd, args, stdin) => {
    meter.spawned()
    return ctx.git(cwd, args, stdin)
  }
  try {
    return await coverRange({ ...ctx, git }, input, meter)
  } finally {
    annotate?.(meter.attributes())
  }
}

async function coverRange(
  ctx: ReviewContext,
  input: { cwd: string; range: string },
  meter: ReturnType<typeof coverMeter>,
): Promise<CoveredOutputValue> {
  const { git, ledger } = ctx
  const root = await resolveRoot(git, input.cwd)
  const repo = await repoIdentity(git, root)
  // the span leaves the machine: it can group by repo, never name one
  meter.set('repo_hash', createHash('sha256').update(repo).digest('hex').slice(0, 12))
  const halves = splitRange(input.range)
  const problem = scopeProblem(input.range)
  if (!halves || !halves.from || problem || input.range.includes('...')) {
    throw new ReviewError(`range must be <a>..<b>${problem ? `: ${problem}` : ''}`)
  }
  const tip = halves.to || 'HEAD'
  // one process for every commit's parent, tree and subject (`%P` lists the first parent first, as `<sha>^` does)
  const listed = await tryGit(git, root, [
    '-c',
    'log.showSignature=false',
    'log',
    '--first-parent',
    '--reverse',
    `--format=%H${FIELD}%P${FIELD}%T${FIELD}%s${RECORD}`,
    `${halves.from}..${tip}`,
  ])
  if (listed === null) throw new ReviewError(`"${input.range}" is not a range of commits in ${root}`)
  const facts = listed
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean)
    .map((record): CommitFacts => {
      const [sha = '', parents = '', tree = '', subject = ''] = record.split(FIELD)
      return { sha, parent: parents.split(' ')[0] || null, tree, subject }
    })

  meter.set('commits', facts.length)

  const since = new Date(ctx.now().getTime() - CANDIDATE_DAYS * 86_400_000)
  const { candidates, jobsOf, tiersOf, openImportant } = await meter.time('ledger', async () => {
    const jobs = await ledger.submittedSince(repo, since)
    const byThread = Map.groupBy(jobs, (j) => j.thread)
    const threads = [...byThread.keys()]
    const [tiers, open] = await Promise.all([
      ledger.threadTiers(repo, threads, 'counted'),
      ledger.openImportant(repo, threads),
    ])
    const tiersByThread = Map.groupBy(tiers, (t) => t.thread)
    return { candidates: jobs, jobsOf: byThread, tiersOf: tiersByThread, openImportant: open }
  })
  meter.set('candidate_jobs', candidates.length)
  const coverTier = (job: CoverJob): Tier =>
    (tiersOf.get(job.thread) ?? [])
      .filter((t) => t.round <= job.round)
      .reduce<Tier>((tier, t) => maxTier(tier, t.tier), job.tier)

  // REVIEW.md of one revision is read once, whoever routes against it
  const reviewMd = memo<string>()
  const routingGit: GitRunner = (cwd, args) =>
    args[0] === 'show' && args[1]?.endsWith(':REVIEW.md') ? reviewMd(args[1], () => git(cwd, args)) : git(cwd, args)

  const graphOf = memo<Graph>()
  const graph = () =>
    graphOf('graph', () =>
      meter.time('graph', () =>
        commitGraph(git, root, tip, [...new Set(candidates.flatMap((j) => [j.diffBase, j.head]))]),
      ),
    )

  // A reviewed change that was rebased or replayed: another tree. Two shapes land it: a squash-merge (one commit that
  // carries the whole job's change) and a rebase-merge (one commit per job commit, every SHA new, merges remade). Both are
  // matched first by equal patch-id, then by replaying the reviewed change onto the commit's parent. Computed lazily, once per
  // (base, head), and only for a job that touched the commit's files.
  const patchIds = memo<string | null>()
  const idOf = (base: string, head: string, options: { context?: 0 } = {}) =>
    patchIds(`${options.context ?? 'full'} ${base} ${head}`, () =>
      patchId(git, root, base, head, { ...options, onSpawn: meter.spawned }),
    )
  const replays = memo<string | null>()
  // A multi-round thread chains: round N's diffBase is round N-1's head, so a squash of the whole branch equals no single
  // job's patch but the cumulative one, from the first round's diffBase to this job's head.
  const chainStart = (job: CoverJob): string => {
    let start = job
    for (;;) {
      const prev = (jobsOf.get(start.thread) ?? [])
        .filter((j) => j.round < start.round && j.head === start.diffBase)
        .reduce<CoverJob | null>((best, j) => (best && best.round > j.round ? best : j), null)
      if (!prev) return start.diffBase
      start = prev
    }
  }
  // The reviewed changes a commit can repeat, cheapest first: the job's whole diff, the thread's chain up to it, each
  // of its commits. A change whose head or base no longer exists is not listed.
  const changesOf = (known: Graph, job: CoverJob): Change[] => {
    if (!known.has(job.head)) return []
    const first = chainStart(job)
    const whole: Change[] = [[job.diffBase, job.head]]
    if (first !== job.diffBase) whole.push([first, job.head])
    return [...whole.filter(([base]) => known.has(base)), ...known.commitsOf(job.diffBase, job.head)]
  }
  // Equal patch-ids (with or without context) name the same files, so only a change of exactly the commit's files is ever
  // asked for one. The file sets are read for the jobs that can cover the commit only: one batch per commit, of the
  // changes no earlier commit has read (or is reading).
  const changesByJob = new Map<string, Change[]>()
  const filesByChange = new Map<string, Promise<string>>()
  /** By job id, the changes of `jobs` that name exactly `files`. */
  const repeatsAmong = async (jobs: CoverJob[], files: string): Promise<Map<string, Change[]>> => {
    const known = await graph()
    return meter.time('index', async () => {
      const unread = new Map<string, Change>()
      for (const job of jobs) {
        if (changesByJob.has(job.id)) continue
        const changes = changesOf(known, job)
        changesByJob.set(job.id, changes)
        for (const change of changes) if (!filesByChange.has(change.join(' '))) unread.set(change.join(' '), change)
      }
      const trees = [...unread.values()].map(([base, head]): [string, string] => [
        known.treeOf(base)!,
        known.treeOf(head)!,
      ])
      const listing = diffTrees(git, root, trees, { args: ['--name-status'] })
      for (const [i, key] of [...unread.keys()].entries()) {
        filesByChange.set(
          key,
          listing.then((listed) => pathSet(listed[i]!.map((line) => line.slice(line.indexOf('\t') + 1)))),
        )
      }
      const repeats = await Promise.all(
        jobs.map(async (job): Promise<[string, Change[]]> => {
          const changes = changesByJob.get(job.id)!
          const sets = await Promise.all(changes.map((change) => filesByChange.get(change.join(' '))!))
          return [job.id, changes.filter((_, i) => sets[i] === files)]
        }),
      )
      return new Map(repeats)
    })
  }
  // the whole diff comes first and answers a squash: the others are asked only when it did not match
  const anyChange = async ([first, ...rest]: Change[], matches: (base: string, head: string) => Promise<boolean>) => {
    if (!first) return false
    if (await matches(...first)) return true
    return (await pooled(rest, CONCURRENCY, (change) => matches(...change))).includes(true)
  }
  const samePatch = async (changes: Change[], parent: string, sha: string): Promise<boolean> => {
    if (changes.length === 0) return false
    const mine = await idOf(parent, sha)
    if (!mine) return false // an empty or unreadable diff matches nothing, and no job's patch needs computing
    return anyChange(changes, async (base, head) => (await idOf(base, head)) === mine)
  }
  // A master that changed a context line of the reviewed change alters its patch-id but not the change. Git's own merge
  // decides: the commit is covered when replaying the reviewed change onto its parent gives exactly its tree. The
  // context-free patch-id only spares a merge per (commit, job) pair for changes that cannot give that tree.
  const sameReplay = async (changes: Change[], parent: string, sha: string, tree: string): Promise<boolean> => {
    if (changes.length === 0) return false
    const mine = await idOf(parent, sha, { context: 0 })
    if (!mine) return false
    return anyChange(changes, async (base, head) => {
      if ((await idOf(base, head, { context: 0 })) !== mine) return false
      const replayed = await replays(`${base} ${head} ${parent}`, () => replayTree(git, root, base, head, parent))
      return replayed === tree
    })
  }

  // `J.head..c` routes to none or is tests-only only if no other file that needs review has a real content change between
  // the two trees. One modified file that does disproves it, for every job that holds the same two blobs: routing (three
  // diffs of two distant trees) is left to the jobs nothing disproves. A file only added or only removed disproves
  // nothing: it can be a rename.
  const contentChanges = memo<boolean>()
  const hasContent = (from: string, to: string, entry: ReturnType<typeof rawEntry>) =>
    contentChanges(`${entry.from} ${entry.to} ${entry.path}`, async () => {
      const flags = ['--numstat', '--no-renames', '-w', '--ignore-blank-lines']
      const out = await tryGit(git, root, ['--literal-pathspecs', 'diff', ...flags, from, to, '--', entry.path])
      const [added, removed] = (out ?? '').split('\t')
      return Number(added) + Number(removed) > 0
    })
  const configs = memo<ReviewConfig>()
  const configOf = (object: string) =>
    configs(object, async () => parseReviewMd(await tryGit(git, root, ['show', object])).config)
  const disproven = async (from: string, to: string, lines: string[]): Promise<boolean> => {
    const entries = lines.map(rawEntry)
    // the config the router would read: REVIEW.md at the job's head, which is `to`'s unless the two differ
    const own = entries.find((e) => e.path === 'REVIEW.md')
    let config = DEFAULT_REVIEW_CONFIG
    if (!own) config = await configOf(`${to}:REVIEW.md`)
    else if (!/^0+$/.test(own.from)) config = await configOf(own.from)
    for (const entry of entries) {
      if (entry.status !== 'M' || entry.from === entry.to) continue
      if (TEST.test(entry.path) || !keepsReview(entry.path, config)) continue
      if (await hasContent(from, to, entry)) return true
    }
    return false
  }
  /** The head trees of `jobs` nothing disproves against `tree`: first over the commit's own files, then all. */
  const notDisproven = async (jobs: CoverJob[], tree: string, paths: string[]): Promise<Set<string>> => {
    let left = [...new Set(jobs.map((j) => j.headTree))]
    const named = paths.length <= NAMED_PATHS ? [[...new Set([...paths, 'REVIEW.md'])]] : []
    for (const only of [...named, undefined]) {
      const pairs = left.map((from): [string, string] => [from, tree])
      const diffs = await diffTrees(git, root, pairs, { args: ['--raw', '--no-abbrev'], paths: only })
      const kept: string[] = []
      for (const [i, from] of left.entries()) if (!(await disproven(from, tree, diffs[i]!))) kept.push(from)
      left = kept
    }
    return new Set(left)
  }

  const examine = async (fact: CommitFacts): Promise<CoveredOutputValue['commits'][number]> => {
    const { sha, parent, tree, subject } = fact
    const required = await routeRange({ git: routingGit, repo: root, base: parent ?? EMPTY_TREE, head: sha })
    if (required.tier === 'none' || !parent) {
      return { sha, subject, required: required.tier, rule: required.rule, coveredBy: null }
    }
    const { reaches, has } = await graph()
    const touched = new Set(required.changes.map((c) => c.path))
    // a job with no recorded files is not known to be unrelated
    const overlaps = (job: CoverJob) => job.files.length === 0 || job.files.some((f) => touched.has(f))

    // The commit's files a job's reply left out: a review that did not read them does not cover the commit
    const skipped = (job: CoverJob) => job.unreviewed.filter((f) => touched.has(f))

    // J.base ≤ c^ and the thread's tier up to J.round reaches the required one
    const lineage = candidates.filter((job) => reaches(job.base, parent))
    const related = lineage.filter(overlaps)
    const atRequired = lineage.filter((job) => atLeast(coverTier(job), required.tier))
    const eligible = atRequired.filter((job) => skipped(job).length === 0)
    const overlapping = eligible.filter(overlaps)
    const atTier = overlapping.length > 0

    const repeatsOf = memo<Map<string, Change[]>>()
    const repeats = async (job: CoverJob) =>
      (await repeatsOf('repeats', () => repeatsAmong(overlapping, pathSet([...touched])))).get(job.id) ?? []
    const deltas = memo<Set<string>>()
    const undisproven = () =>
      deltas('heads', () => {
        const jobs = overlapping.filter((job) => has(job.head))
        return notDisproven(jobs, tree, [...touched])
      })

    // The ways a job's head can cover the commit, cheapest first and each over every eligible job before the next one
    // starts: a covered commit is found by a free test and never pays for a git process per job.
    const ways: ((job: CoverJob) => boolean | Promise<boolean>)[] = [
      (job) => job.headTree === tree || reaches(sha, job.head),
      async (job) => overlaps(job) && samePatch(await repeats(job), parent, sha),
      async (job) => overlaps(job) && sameReplay(await repeats(job), parent, sha, tree),
      async (job) => {
        if (!overlaps(job) || !has(job.head) || !(await undisproven()).has(job.headTree)) return false
        // the squash's delta from the job's head is docs-only or tests-only: no code a review would read, and land
        // takes such a commit without one
        const delta = await routeRange({ git: routingGit, repo: root, base: job.head, head: sha }).catch(() => null)
        return delta !== null && (delta.tier === 'none' || delta.changes.every((c) => TEST.test(c.path)))
      },
    ]
    let coveredBy: string | null = null
    const blocking = new Set<string>()
    const settled = new Set<string>()
    for (const way of ways) {
      for (const job of eligible) {
        if (settled.has(job.id) || !(await way(job))) continue
        const open = openImportant.get(job.thread)
        if (open) {
          for (const id of open) blocking.add(id)
          settled.add(job.id) // it covers, but its thread blocks it: no other test can change that
          continue
        }
        coveredBy = job.id
        break
      }
      if (coveredBy !== null) break
    }
    const base = { sha, subject, required: required.tier, rule: required.rule, coveredBy }
    if (coveredBy !== null) return base
    if (blocking.size > 0) return { ...base, reason: 'open-important', findings: [...blocking].sort() }
    const left = [...new Set(atRequired.filter(overlaps).flatMap(skipped))].sort()
    if (left.length > 0) return { ...base, reason: 'unreviewed', unreviewed: left }
    const nearest = related.slice(-RELATED_LIMIT).map((j) => j.id)
    if (related.length === 0) return { ...base, reason: 'no-review' }
    return { ...base, reason: atTier ? 'stale' : 'tier-too-low', related: nearest }
  }

  const commits = await meter.time('examine', () => pooled(facts, CONCURRENCY, examine))
  const uncovered = commits.filter((c) => c.required !== 'none' && c.coveredBy === null)
  const state =
    uncovered.length === 0 ? 'covered' : uncovered.every((c) => c.reason === 'no-review') ? 'no-review' : 'uncovered'
  return { covered: uncovered.length === 0, state, commits, uncovered: uncovered.map((c) => c.sha) }
}
