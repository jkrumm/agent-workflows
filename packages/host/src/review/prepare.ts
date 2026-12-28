// `agw review prepare`: thread and round from the ledger, the route, the quota reading and the deep cap, a throwaway worktree
// at the head and the job dir the reviewer agent reads (`README.md` §The job dir).
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { makeTree, parkTree, sweepParked } from './checkout.ts'
import { removeClone, sweepStaleClones } from './clone.ts'
import { cloneGroups } from './clones.ts'
import { nestedAgentsMd, packagesFor } from './deps.ts'
import { jobsRoot, type QuotaReading, type ReviewContext, type SweepFiles } from './context.ts'
import { type Job, UNCOUNTED_REVIEWERS } from './ledger.ts'
import { isAncestor, repoIdentity, type ResolvedScope, resolveRoot, resolveScope, threadId, tryGit } from './repo.ts'
import { routeRange, type Seat, type Tier } from './route.ts'
import type { PrepareInputValue, PrepareOutputValue } from './schema.ts'
import { deleteTrashed, trashRoot } from './trash.ts'

/** The cap is for a fix loop: submitted rounds in a row that ended with an open important finding. */
export const MAX_ROUNDS = 3
/** A runaway guard far above the factory's busiest day (112 deep jobs in 24 h on 2026-11-16, ~73 counted); the quota reading is only recorded. */
const DEFAULT_DEEP_CAP = 300
/** A deep review that a sensitive path forces may pass the cap by this share of it: routine deep ones do not eat it. */
const SENSITIVE_RESERVE = 0.5
const PRIOR_LIMIT = 20
const PROMPT_FILE = 'prompt.txt'
const HISTORY_COMMITS = 15
const STALE_TREE_MS = 24 * 3_600_000
const STALE_JOB_MS = 14 * 24 * 3_600_000
/** A job this old is not handed back: the sweep may take its tree while the reviewer reads it. */
const REUSE_MS = STALE_TREE_MS - 3_600_000
const SWEEP_EVERY_MS = 3_600_000
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

const newJobId = (): string => `rv_${[...randomBytes(20)].map((b) => BASE32[b % 32]).join('')}`

const nextUtcMidnight = (now: Date) => new Date(utcMidnight(now).getTime() + 86_400_000)

function deepCap(env: Record<string, string | undefined>): number {
  const raw = Number(env.AGW_REVIEW_DEEP_CAP)
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_DEEP_CAP
}

/** First 12 hex characters of the sha256 of the agent file `<dir>/<name>`; null when it cannot be read. */
function fingerprint(dir: string, name: string): string | null {
  try {
    return createHash('sha256')
      .update(readFileSync(join(dir, name)))
      .digest('hex')
      .slice(0, 12)
  } catch {
    return null
  }
}

/** The reviewer and verifier agent files in force at prepare, from `AGW_REVIEWER_AGENT_DIR` or `<HOME>/.claude/agents`. */
function promptFingerprints(env: Record<string, string | undefined>): {
  reviewerPrompt: string | null
  verifierPrompt: string | null
} {
  const dir = env.AGW_REVIEWER_AGENT_DIR || join(env.HOME || homedir(), '.claude', 'agents')
  return { reviewerPrompt: fingerprint(dir, 'reviewer.md'), verifierPrompt: fingerprint(dir, 'review-verifier.md') }
}

/** What the quota port said about the caller's account; recorded on the job, never a reason to hold it. */
interface QuotaRecord {
  ceiling: 'ok' | 'unknown' | 'unjudged'
  fiveHour: number | null
  sevenDay: number | null
}

async function readQuota(ctx: ReviewContext, account: string | null): Promise<QuotaRecord> {
  if (account === null) return { ceiling: 'unjudged', fiveHour: null, sevenDay: null }
  const reading: QuotaReading | null = ctx.quota ? await ctx.quota(account) : null
  const fiveHour = reading?.fiveHour ?? null
  const sevenDay = reading?.sevenDay ?? null
  return { ceiling: fiveHour === null && sevenDay === null ? 'unknown' : 'ok', fiveHour, sevenDay }
}

const utcMidnight = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))

const DISK: SweepFiles = {
  readdir: (dir) => readdir(dir, { withFileTypes: true }),
  stat: (path) => stat(path),
  remove: (path) => rm(path, { recursive: true, force: true }),
}

/** Per jobs root, for this process. */
const sweeps = new Map<string, { at: number; running: boolean }>()

/** What a restart left in the trash: queued behind this process's own deletions, not waited for. */
async function sweepTrash(ctx: ReviewContext, files: SweepFiles): Promise<void> {
  const trash = trashRoot(ctx.stateDir)
  if (!existsSync(trash)) return
  for (const entry of await files.readdir(trash)) deleteTrashed(ctx.clonePorts, join(trash, entry.name))
}

/** Best effort: the trash, parked trees and job trees after 24 h, whole job dirs after 14 days, stale review clones. */
async function sweepJobs(ctx: ReviewContext): Promise<void> {
  const files = ctx.sweepFiles ?? DISK
  const root = jobsRoot(ctx)
  const now = ctx.now().getTime()
  try {
    sweepStaleClones(ctx.clonePorts)
  } catch {
    // next sweep
  }
  try {
    await sweepTrash(ctx, files)
  } catch (error) {
    console.warn(`[agw-review] the trash was not swept: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    await sweepParked(ctx, files)
  } catch (error) {
    console.warn(
      `[agw-review] parked checkouts were not swept: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  for (const entry of await files.readdir(root)) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    try {
      const age = now - (await files.stat(dir)).mtimeMs
      if (age >= STALE_JOB_MS) await files.remove(dir)
      else if (age >= STALE_TREE_MS) await files.remove(join(dir, 'tree'))
    } catch {
      // gone meanwhile (a submit, another process) or unreadable: next sweep
    }
  }
}

/** Starts a sweep at most once an hour and one at a time; a prepare never waits for it and never fails on it. */
function startSweep(ctx: ReviewContext): void {
  const root = jobsRoot(ctx)
  const now = ctx.now().getTime()
  const last = sweeps.get(root)
  if (last && (last.running || now - last.at < SWEEP_EVERY_MS)) return
  const sweep = { at: now, running: true }
  sweeps.set(root, sweep)
  void sweepJobs(ctx)
    .catch(() => {
      // no jobs root yet, or unreadable: next sweep
    })
    .finally(() => {
      sweep.running = false
    })
}

/** Ends a job's checkout: the tree under the job dir is parked, the review clone of a pr/branch (under the clone root) goes. */
export function removeWorktree(ctx: ReviewContext, jobDir: string, worktree: string): void {
  try {
    if (worktree.startsWith(`${jobDir}${sep}`)) parkTree(ctx, worktree)
    else removeClone(ctx.clonePorts, worktree)
  } catch {
    // the sweep takes it
  }
}

export async function prepare(ctx: ReviewContext, input: PrepareInputValue): Promise<PrepareOutputValue> {
  const root = await resolveRoot(ctx.git, input.cwd)
  const repo = await repoIdentity(ctx.git, root)
  const jobId = newJobId()
  startSweep(ctx)
  const resolved = await resolveScope(ctx, root, input, `review-v4:${jobId}`)
  mkdirSync(jobsRoot(ctx), { recursive: true })
  const jobDir = join(realpathSync(jobsRoot(ctx)), jobId)
  let ready = false
  try {
    const out = await prepareResolved(ctx, input, { root, repo, jobId, jobDir, resolved })
    ready = out.status === 'ready' && !out.reused // a reused job keeps its own dir; this call's clone and dir go
    return out
  } finally {
    if (!ready) {
      rmSync(jobDir, { recursive: true, force: true })
      if (resolved.clone) removeWorktree(ctx, jobDir, resolved.clone)
    }
  }
}

const THREAD_ID = /^[0-9a-f]{12}$/

/** `--thread` is a key, or the 12-hex id of a thread this repo already holds (what `status` prints): used as is. */
async function resolveThread(
  ledger: ReviewContext['ledger'],
  repo: string,
  given: string | undefined,
  defaultKey: string,
): Promise<{ thread: string; threadKey: unknown }> {
  const known = given && THREAD_ID.test(given) ? await ledger.threadJob(repo, given) : null
  if (known) return { thread: known.thread, threadKey: known.scope.threadKey }
  const key = given ?? defaultKey
  return { thread: threadId(repo, key), threadKey: key }
}

/**
 * The quota reading (recorded) and the deep cap, the only hold: `reason` when the job is held. A sensitive path that forces
 * deep may pass the cap by `SENSITIVE_RESERVE` of it, so routine deep reviews cannot hold a security-adjacent change.
 */
async function checkLimits(
  ctx: ReviewContext,
  at: { account: string | null; tier: Tier; rule: string; thread: string },
): Promise<{ quota: QuotaRecord; reason?: string }> {
  const quota = await readQuota(ctx, at.account)
  if (at.tier !== 'deep') return { quota }
  const base = deepCap(ctx.env)
  const forced = at.rule.startsWith('sensitive path:')
  const cap = forced ? base + Math.max(1, Math.floor(base * SENSITIVE_RESERVE)) : base
  const today = await ctx.ledger.deepCount(at.account, utcMidnight(ctx.now()), at.thread)
  if (today < cap) return { quota }
  const who = at.account ?? 'no account'
  return {
    quota,
    reason: `held: ${who} at the deep cap, ${today}/${cap} deep reviews today (UTC); the count resets at ${nextUtcMidnight(ctx.now()).toISOString()}, another Max account counts apart (--account), AGW_REVIEW_DEEP_CAP on the agw host raises it`,
  }
}

/** One line for the caller: what the job is, so a cut stdout still says what was prepared. */
function summaryOf(job: {
  tier: Tier
  round: number
  rule: string
  changes: { added: number; removed: number }[]
}): string {
  const added = job.changes.reduce((n, c) => n + c.added, 0)
  const removed = job.changes.reduce((n, c) => n + c.removed, 0)
  const files = job.changes.length
  return `${job.tier} review, round ${job.round}: ${files} ${files === 1 ? 'file' : 'files'}, +${added} -${removed}; ${job.rule}`
}

const promptLine = (job: { jobDir: string; worktree: string; tier: Tier; round: number }) =>
  `job=${job.jobDir} worktree=${job.worktree} tier=${job.tier} round=${job.round}`

/** Age of a job dir; infinite when the running sweep has just removed it. */
function jobAge(dir: string, now: number): number {
  try {
    return now - statSync(dir).mtimeMs
  } catch {
    return Infinity
  }
}

/** A prepared job a repeat prepare may hand back: its dir and tree are still on disk and no sweep is due on them. */
function reusable(job: Job, account: string | null, context: string, now: number): boolean {
  return (
    job.account === account &&
    job.intent === context &&
    existsSync(join(job.jobDir, PROMPT_FILE)) &&
    existsSync(job.worktree) &&
    jobAge(job.jobDir, now) < REUSE_MS
  )
}

/** The `note` of an answer: what the scope resolved to and a REVIEW.md that routing had to ignore. */
const noteOf = (...parts: (string | undefined)[]): { note?: string } => {
  const note = parts.filter(Boolean).join('; ')
  return note ? { note } : {}
}

const scopeOf = (input: PrepareInputValue) =>
  input.pr !== undefined
    ? { pr: input.pr }
    : input.branch !== undefined
      ? { branch: input.branch }
      : { scope: input.scope ?? 'uncommitted' }

/** The files of the job dir the reviewer reads (diff, stat, intent, history, prior findings, REVIEW.md, job.json). */
async function writeJobDir(
  ctx: ReviewContext,
  job: {
    input: PrepareInputValue
    at: { root: string; repo: string; jobId: string; jobDir: string; resolved: ResolvedScope }
    thread: string
    round: number
    diffBase: string
    worktree: string
    files: string[]
    deleted: string[]
    reviewMd: string | null
    route: { tier: Tier; seat: Seat | null }
    prompt: string
  },
): Promise<void> {
  const { git, ledger } = ctx
  const { input, thread, files, deleted, worktree, diffBase } = job
  const { root, repo, jobId, jobDir, resolved } = job.at
  const { gitDir, base, head } = resolved
  const range = `${diffBase}..${head}`
  const paths = {
    diff: join(jobDir, 'diff.patch'),
    stat: join(jobDir, 'stat.txt'),
    deleted: join(jobDir, 'deleted.txt'),
    intent: join(jobDir, 'intent.md'),
    history: join(jobDir, 'history.txt'),
    prior: join(jobDir, 'prior.json'),
    reviewMd: join(jobDir, 'REVIEW.md'),
    agentsMd: join(worktree, 'AGENTS.md'),
  }
  const diff = await git(gitDir, ['-c', 'core.quotePath=false', 'diff', '-M', range])
  writeFileSync(paths.diff, diff)
  const clones = await cloneGroups(ctx, worktree, diff)
  const clonesPath = join(jobDir, 'clones.txt')
  if (clones !== null) writeFileSync(clonesPath, clones)
  // stat.txt is what the reviewer reads whole and echoes: whole-file deletions go to deleted.txt so a mostly-deleting diff fits.
  const skip = new Set(deleted)
  const numstat = await git(gitDir, ['diff', '--numstat', '--no-renames', range])
  const statLines = numstat.split('\n').filter(Boolean)
  const statPath = (line: string) => line.split('\t').slice(2).join('\t')
  const lines = (keep: boolean) =>
    statLines
      .filter((l) => skip.has(statPath(l)) === keep)
      .map((l) => `${l}\n`)
      .join('')
  writeFileSync(paths.stat, lines(false))
  writeFileSync(paths.deleted, lines(true))
  const commits = resolved.snapshot
    ? ''
    : (await git(gitDir, ['log', '--format=### %s%n%n%b', `${base}..${head}`])).trim()
  const intent = [
    input.context?.trim() || '(no context given)',
    '',
    resolved.label,
    ...(commits ? ['', '## Commits', '', commits] : []),
  ].join('\n')
  writeFileSync(paths.intent, `${intent}\n`)
  const history =
    files.length === 0
      ? ''
      : await git(gitDir, [
          'log',
          '-n',
          String(HISTORY_COMMITS),
          '--format=--- %h %ad%n%s%n%n%b',
          '--date=short',
          base,
          '--',
          ...files,
        ])
  writeFileSync(paths.history, history)
  const prior = (await ledger.findingsOn(repo, thread, files, PRIOR_LIMIT)).map((f) => ({
    id: f.id,
    thread: f.thread,
    round: f.round,
    tag: f.tag,
    class: f.class,
    file: f.file,
    line: f.line,
    message: f.message,
    state: f.disposition,
    reason: f.reason,
  }))
  writeFileSync(paths.prior, `${JSON.stringify(prior, null, 1)}\n`)
  // The caller's checkout first, then the main one: a linked worktree may have no install of its own.
  const common = await tryGit(git, root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const roots = common === null ? [root] : [root, dirname(common.trim())]
  const changed = files.filter((path) => !skip.has(path))
  const packages = await packagesFor({ roots, worktree, changed, diff })
  const jobFiles = {
    ...paths,
    ...(clones === null ? {} : { clones: clonesPath }),
    nestedAgentsMd: nestedAgentsMd({ worktree, changed: files }),
  }
  writeFileSync(paths.reviewMd, job.reviewMd ?? 'This repository has no REVIEW.md at the base of the change.\n')
  writeFileSync(join(jobDir, PROMPT_FILE), `${job.prompt}\n`)
  const { tier, seat } = job.route
  writeFileSync(
    join(jobDir, 'job.json'),
    `${JSON.stringify({ jobId, repo, thread, round: job.round, tier, seat, base, diffBase, head, worktree, files: jobFiles, packages }, null, 1)}\n`,
  )
}

/** The predicate `covered` applies (ledger.ts COUNTED): a round whose reviewer is self or unknown proves no review ran. */
const counts = (job: Job): boolean => !(UNCOUNTED_REVIEWERS as readonly string[]).includes(job.reviewer ?? '')

/**
 * Why the fix loop of a thread takes no further round, or null. At the cap one more round is allowed: the verify round, after
 * the third one's important findings were fixed (none still open, one of the last round's disposed `fixed`). It counts too,
 * so an important finding in it ends the thread.
 */
async function roundCap(
  ledger: ReviewContext['ledger'],
  repo: string,
  thread: string,
  last: Job | null,
): Promise<string | null> {
  const rounds = await ledger.fixLoopRounds(repo, thread)
  if (rounds < MAX_ROUNDS) return null
  const cap = `${rounds} rounds on thread ${thread}`
  const rethink = `${cap}: step back and reconsider the approach`
  if (rounds > MAX_ROUNDS || !last) return rethink
  const important = (await ledger.threadFindings(repo, thread)).filter((f) => f.tag === 'important')
  if (important.some((f) => f.disposition === 'open'))
    return `${cap}: fix the open important findings, dispose each, and prepare again for one verify round; else step back and reconsider the approach`
  return important.some((f) => f.lastJobId === last.id && f.disposition === 'fixed') ? null : rethink
}

async function prepareResolved(
  ctx: ReviewContext,
  input: PrepareInputValue,
  at: { root: string; repo: string; jobId: string; jobDir: string; resolved: ResolvedScope },
): Promise<PrepareOutputValue> {
  const { git, ledger } = ctx
  const { root, repo, jobId, jobDir, resolved } = at
  const { gitDir, base, head } = resolved
  const { thread, threadKey } = await resolveThread(ledger, repo, input.thread, resolved.key)
  const account = input.account ?? null
  const last = await ledger.lastSubmitted(repo, thread)
  const round = last ? last.round + 1 : 1
  const common = { thread, round, base, head, account }
  const refusal = await roundCap(ledger, repo, thread, last)
  if (refusal) return { status: 'needs-human', reason: refusal, ...common }

  // The last head already landed on the asked base (a strict ancestor of it): the new base is the diff's start, never that head.
  const landed = last !== null && last.head !== base && (await isAncestor(git, gitDir, last.head, base))
  // An uncounted round is not followed: its head was never reviewed, so the range is read again in full, as on a fresh thread.
  const followsLast =
    last !== null &&
    counts(last) &&
    !landed &&
    (last.base === base || (await isAncestor(git, gitDir, last.head, head))) &&
    (await tryGit(git, gitDir, ['cat-file', '-e', `${last.head}^{commit}`])) !== null
  // A round that left files unreviewed is read again from its own diff base: the missing files come back with the rest.
  const unreviewed = last?.output?.unreviewed?.length ? last : null
  const rereadBase =
    unreviewed && (await tryGit(git, gitDir, ['cat-file', '-e', `${unreviewed.diffBase}^{commit}`])) !== null
      ? unreviewed.diffBase
      : null
  const diffBase = followsLast && last ? (rereadBase ?? last.head) : base
  const threadDeep = followsLast && (await ledger.threadTiers(repo, [thread])).some((t) => t.tier === 'deep')
  const decision = await routeRange({
    git,
    repo: gitDir,
    base: diffBase,
    head,
    min: input.min,
    configAt: base,
    threadDeep,
  })
  const { config, changes, warning, ...route } = decision
  const note = noteOf(resolved.note, warning)
  const decided = { tier: route.tier, seat: route.seat, rule: route.rule, decidedBy: route.decidedBy, diffBase }
  if (route.tier === 'none') return { status: 'skipped', ...note, ...common, ...decided }

  const headTree = (await git(gitDir, ['rev-parse', `${head}^{tree}`])).trim()
  // The same request again (the agent lost the prompt and prepared once more): the prepared job comes back, nothing is abandoned.
  const same = await ledger.preparedMatch({ repo, root, thread, headTree, diffBase, tier: route.tier })
  if (same && reusable(same, account, input.context ?? '', ctx.now().getTime())) {
    const changeList = Array.isArray(same.route.changes)
      ? (same.route.changes as { added: number; removed: number }[])
      : []
    return {
      status: 'ready',
      jobId: same.id,
      summary: summaryOf({ tier: same.tier, round: same.round, rule: same.rule, changes: changeList }),
      promptFile: join(same.jobDir, PROMPT_FILE),
      prompt: promptLine(same),
      reused: true,
      ...note,
      thread,
      round: same.round,
      base: same.base,
      head: same.head,
      account: same.account,
      tier: same.tier,
      seat: same.seat,
      rule: same.rule,
      decidedBy: same.decidedBy,
      diffBase: same.diffBase,
      jobDir: same.jobDir,
      worktree: same.worktree,
      files: same.files,
      ceiling: same.ceiling ?? 'unjudged',
    }
  }

  const limits = await checkLimits(ctx, { account, tier: route.tier, rule: route.rule, thread })
  const { quota } = limits
  if (limits.reason)
    return { status: 'held', reason: limits.reason, ...note, ...common, ...decided, ceiling: quota.ceiling }

  const files = changes.map((c) => c.path)
  const reviewMd = await tryGit(git, gitDir, ['show', `${base}:REVIEW.md`])
  mkdirSync(jobDir, { recursive: true })
  const worktree = resolved.clone ?? join(jobDir, 'tree')
  if (!resolved.clone) await makeTree(ctx, { root, tree: worktree, head })
  const prompt = promptLine({ jobDir, worktree, tier: route.tier, round })
  // summary and promptFile first, the long prompt line last: a stdout cut short still names the job and where the prompt is
  const jobPointers = {
    summary: summaryOf({ tier: route.tier, round, rule: route.rule, changes }),
    promptFile: join(jobDir, PROMPT_FILE),
    prompt,
    ...note,
  }

  await writeJobDir(ctx, {
    input,
    at,
    thread,
    round,
    diffBase,
    worktree,
    files,
    deleted: changes.filter((c) => c.deleted).map((c) => c.path),
    reviewMd,
    route: { tier: route.tier, seat: route.seat },
    prompt,
  })

  await ledger.insertJob({
    // The app clock stamps both ends of a job's wall time (`submitted_at` comes from `ctx.now()` too); Postgres'
    // `now()` differs from it by milliseconds and would give a fast job a negative wall time.
    createdAt: ctx.now(),
    id: jobId,
    repo,
    root,
    thread,
    round,
    scope: {
      ...scopeOf(input),
      ...(input.thread ? { thread: input.thread } : {}),
      ...(typeof threadKey === 'string' ? { threadKey } : {}),
    },
    base,
    diffBase,
    head,
    headTree,
    tier: route.tier,
    seat: route.seat,
    rule: route.rule,
    decidedBy: route.decidedBy,
    route: { ...route, changes },
    account,
    authorSession: input.session ?? null,
    reviewer: null,
    transport: 'in-session',
    intent: input.context ?? '',
    reviewConfig: config,
    files,
    jobDir,
    worktree,
    ceiling: quota.ceiling,
    quotaFiveHour: quota.fiveHour,
    quotaSevenDay: quota.sevenDay,
    ...promptFingerprints(ctx.env),
  })
  return {
    status: 'ready',
    jobId,
    ...jobPointers, // right after the id: a stdout cut short still holds what the caller needs
    ...common,
    ...decided,
    jobDir,
    worktree,
    files,
    ceiling: quota.ceiling,
  }
}
