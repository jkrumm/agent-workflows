// Review v4 contracts: the reviewer agent's reply (the dotfiles `agents/reviewer.md`, §Reply), REVIEW_OUTPUT v4 and the
// operations' inputs and outputs.
import { z } from 'zod'
import { ACCOUNT_ID_PATTERN } from '../fleet/quota.ts'
import { TIERS } from './route.ts'

export const REVIEW_OUTPUT_VERSION = 4
const TAGS = ['important', 'nit', 'pre-existing'] as const
const CLASSES = ['intent', 'domain', 'duplication', 'architecture', 'bug', 'security'] as const
export const DISPOSITIONS = ['open', 'fixed', 'wrong', 'intentional', 'irrelevant'] as const
const JOB_STATES = ['prepared', 'submitted', 'abandoned'] as const
const OUTCOMES = ['clean', 'actionable', 'needs-human'] as const
export type Tag = (typeof TAGS)[number]
export type FindingClass = (typeof CLASSES)[number]
export type Disposition = (typeof DISPOSITIONS)[number]
export type Outcome = (typeof OUTCOMES)[number]

const TIER = z.enum(TIERS)
const RAISE = z.enum(['light', 'standard', 'deep'])
/** An empty string from the agent reads as absent. */
const optionalText = z
  .string()
  .nullish()
  .transform((s) => (s?.trim() ? s : undefined))

/** One finding as the reviewer replies it; unknown fields are dropped. */
const ReplyFinding = z.object({
  id: optionalText.describe('Only with stillOpen: the id of the prior finding still present'),
  tag: z.enum(TAGS),
  class: z.enum(CLASSES),
  file: z.string().min(1),
  line: z
    .number()
    .int()
    .nullish()
    .transform((n) => (n && n > 0 ? n : null)),
  existing: optionalText,
  message: z.string().min(1),
  failureScenario: z.string().default(''),
  fix: optionalText,
  otherInstances: z.array(z.string()).nullish(),
  votes: optionalText,
  stillOpen: z.boolean().nullish(),
})
export type ReplyFindingValue = z.output<typeof ReplyFinding>

const CRITERION_STATUSES = ['met', 'not-met', 'unclear'] as const

/** One acceptance criterion of the brief and what the reviewer found; stored, never gating. */
const Criterion = z.object({
  item: z.string().min(1),
  status: z.enum(CRITERION_STATUSES),
  evidence: z.string().default(''),
})

export const ReviewerReply = z.object({
  intent: z.string().default(''),
  files: z.array(z.string()),
  findings: z.array(ReplyFinding).default([]),
  checked: z.array(z.string()).default([]),
  stepBack: z.string().nullish(),
  criteria: z.array(Criterion).optional(),
})
export type ReviewerReplyValue = z.output<typeof ReviewerReply>

const SEAT = z.object({
  model: z.enum(['sonnet', 'haiku']),
  effort: z.enum(['low', 'medium', 'high']),
  vote: z.number().optional(),
})

const OutputFinding = z.object({
  id: z.string(),
  tag: z.enum(TAGS),
  class: z.enum(CLASSES),
  file: z.string(),
  line: z.number().int().nullable(),
  existing: z.string().optional(),
  message: z.string(),
  failureScenario: z.string(),
  fix: z.string().optional(),
  otherInstances: z.array(z.string()).optional(),
  votes: z.string().optional(),
  stillOpen: z.literal(true).optional(),
  lineValid: z.boolean().optional().describe('Code: the line exists in the file (absent: no line, or unknown)'),
  anchored: z.boolean().optional().describe('Code: the line is within 3 lines of a changed line (absent: unknown)'),
})
export type OutputFindingValue = z.output<typeof OutputFinding>

/** REVIEW_OUTPUT v4: `outcome`, `summary`, `stepBack` and `tier` are code's, never the reply's. */
export const ReviewOutputV4 = z.object({
  schemaVersion: z.literal(REVIEW_OUTPUT_VERSION),
  jobId: z.string(),
  thread: z.string(),
  round: z.number().int(),
  tier: TIER,
  seat: SEAT.nullable(),
  rule: z.string(),
  reviewer: z
    .object({
      model: z
        .string()
        .describe('The model that ran the reviewer, as submit was told; `unknown` or `self` when it was not'),
    })
    .optional()
    .describe(
      'Who ran the review (absent on a job submitted before migration 0023). `unknown` and `self` are not counted by `covered`',
    ),
  account: z.string().nullable(),
  intent: z.string().describe("The reviewer's one line on what the change was asked to do"),
  outcome: z.enum(OUTCOMES),
  summary: z.string().describe('Count first: "2 important, 1 nit." or "Nothing needs fixing."'),
  findings: z.array(OutputFinding),
  checked: z.array(z.string()),
  criteria: z.array(Criterion).optional().describe("The brief's acceptance criteria, when the reviewer judged them"),
  stepBack: z.string().nullable(),
  files: z.array(z.string()),
  dropped: z.object({
    repeats: z.number().int().describe('Findings the thread already holds'),
    nits: z.number().int().describe('Nits past the REVIEW.md cap'),
  }),
  unreviewed: z
    .array(z.string())
    .optional()
    .describe(
      "Stat paths the reply did not echo (absent: none). `covered` treats them as not reviewed; the next prepare on the thread diffs from this round's diff base, so they are read again",
    ),
  base: z.string(),
  diffBase: z.string(),
  head: z.string(),
})
export type ReviewOutputV4Value = z.output<typeof ReviewOutputV4>

const SESSION = z.string().trim().min(1).max(200)

const CWD = z
  .string()
  .refine((cwd) => cwd.startsWith('/'), { message: 'cwd must be an absolute path' })
  .describe('Absolute path inside the git work tree')

export const PrepareInput = z
  .object({
    cwd: CWD,
    scope: z
      .string()
      .optional()
      .describe(
        '"uncommitted" (default; a snapshot commit, the work tree untouched), "head" (the last commit), a ref (merge-base(ref, HEAD)..HEAD) or "<a>..<b>". Omit with pr or branch',
      ),
    pr: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pull request number on origin; reviewed against origin's default branch"),
    branch: z.string().optional().describe("Remote branch on origin; reviewed against origin's default branch"),
    context: z.string().optional().describe('What the change was asked to do: the brief, the plan step, the PR body'),
    min: RAISE.optional().describe('Raise the routed tier to at least this one (never lowers it)'),
    thread: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Thread key, or the id of an existing thread of the repo; default pr:<n>, branch:<b> or the base commit',
      ),
    account: z
      .string()
      .regex(new RegExp(ACCOUNT_ID_PATTERN))
      .optional()
      .describe("The caller's Max account: recorded on the job with its quota reading"),
    session: SESSION.optional().describe(
      "The caller's own session id: recorded as the change's author, so a submit from it that names no reviewer reads as `self`",
    ),
  })
  .strict()
export type PrepareInputValue = z.output<typeof PrepareInput>

const DECISION = {
  tier: TIER,
  seat: SEAT.nullable(),
  rule: z.string(),
  decidedBy: z.enum(['rule', 'default', 'caller', 'classifier']),
}

export const PrepareOutput = z.object({
  status: z.enum(['ready', 'skipped', 'held', 'needs-human']),
  reason: z.string().optional().describe('held (the deep cap) and needs-human: why'),
  jobId: z.string().optional(),
  summary: z.string().optional().describe('One line: tier, round, file and line counts, the rule'),
  promptFile: z.string().optional().describe('The prompt line as a file in the job dir: read it when stdout was cut'),
  prompt: z.string().optional().describe('The reviewer agent prompt line (also the content of `promptFile`)'),
  reused: z
    .literal(true)
    .optional()
    .describe(
      'The prepared, unsubmitted job of this thread, head tree and tier came back as it was: nothing was abandoned',
    ),
  note: z
    .string()
    .optional()
    .describe(
      'What the caller did not ask for and should know: a scope prepare changed (a merge-base diff), a REVIEW.md frontmatter ignored as malformed (its globs are off)',
    ),
  thread: z.string(),
  round: z.number().int(),
  tier: TIER.optional(),
  seat: SEAT.nullable().optional(),
  rule: z.string().optional(),
  decidedBy: DECISION.decidedBy.optional(),
  base: z.string(),
  diffBase: z.string().optional(),
  head: z.string(),
  jobDir: z.string().optional(),
  worktree: z.string().optional(),
  files: z.array(z.string()).optional(),
  account: z.string().nullable(),
  ceiling: z
    .enum(['ok', 'unknown', 'unjudged'])
    .optional()
    .describe('The quota reading recorded on the job. ok: a reading; unknown: none; unjudged: no account given'),
})
export type PrepareOutputValue = z.output<typeof PrepareOutput>

/** Accepted by the operations that do not read a repo, so a caller that passes it everywhere is not refused. */
const IGNORED_CWD = CWD.optional().describe('Accepted and ignored: the job names its repo')

export const CancelInput = z.object({ jobId: z.string().min(1).describe('A prepared job'), cwd: IGNORED_CWD }).strict()

export const CancelOutput = z.object({ status: z.literal('cancelled'), jobId: z.string() })

export const SubmitInput = z
  .object({
    jobId: z.string().min(1).describe('The job from prepare'),
    cwd: IGNORED_CWD,
    attempt: z.number().int().positive().describe('The reviewer attempt; a submit is idempotent per (job, attempt)'),
    reply: z.string().min(1).describe("The reviewer agent's JSON reply"),
    account: z
      .string()
      .regex(new RegExp(ACCOUNT_ID_PATTERN))
      .optional()
      .describe("The account the reviewer session ran on; sets the job's account only when it has none"),
    reviewer: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'The model id of the agent that ran the reviewer, as its provider names it. Without it the job is recorded as `unknown` (`self` from the author session) and `covered` does not count it',
      ),
    session: SESSION.optional().describe(
      "The submitting session's id; with no --reviewer, the author's own session records `self`",
    ),
  })
  .strict()

export const DisposeInput = z
  .object({
    jobId: z.string().min(1).describe('A job of the finding thread'),
    cwd: IGNORED_CWD,
    findingId: z
      .string()
      .min(1)
      .optional()
      .describe('The finding id; several as a comma-separated list (all or none are disposed)'),
    disposition: z.enum(DISPOSITIONS).optional().describe('What happened to the findings'),
    allOpen: z
      .enum(DISPOSITIONS)
      .optional()
      .describe("Instead of ids: this disposition for every open finding of the job's thread"),
    reason: z.string().optional().describe('Why (wrong, intentional, irrelevant)'),
  })
  .strict()

const FindingRecord = z.object({
  id: z.string(),
  jobId: z.string(),
  lastJobId: z.string(),
  round: z.number().int(),
  tag: z.enum(TAGS),
  class: z.enum(CLASSES),
  file: z.string(),
  line: z.number().int().nullable(),
  message: z.string(),
  failureScenario: z.string(),
  fix: z.string().nullable(),
  disposition: z.enum(DISPOSITIONS),
  reason: z.string().nullable(),
  disposedAt: z.string().nullable(),
})
export type FindingRecordValue = z.output<typeof FindingRecord>

/** One id: that finding as before. Several ids or `--all-open`: `{ disposed }`, in the order given. */
export const DisposeOutput = z.union([FindingRecord, z.object({ disposed: z.array(FindingRecord) })])

export const StatusInput = z
  .object({
    jobId: z.string().min(1).optional().describe('A job: its state and its thread findings'),
    cwd: CWD.optional().describe('Without a job: the newest jobs of the repo at this path'),
  })
  .strict()

const JobSummary = z.object({
  id: z.string(),
  state: z.enum(JOB_STATES),
  thread: z.string(),
  threadKey: z.string().optional().describe('The key the thread was started with (absent on older jobs)'),
  round: z.number().int(),
  tier: TIER,
  transport: z.enum(['in-session', 'hidden']),
  outcome: z.enum(OUTCOMES).nullable(),
  openImportant: z.number().int().describe('Open important findings of the thread'),
  ageS: z.number().int(),
})

const StalledThread = z.object({
  thread: z.string(),
  threadKey: z.string().optional().describe('The key the thread was started with (absent on older jobs)'),
  jobId: z.string().describe('The last submitted round, outcome actionable'),
  round: z.number().int(),
  tier: TIER,
  openImportant: z.number().int(),
  ageS: z.number().int().describe('Seconds since that round was submitted'),
})

export const StatusOutput = z.object({
  job: z
    .object({
      id: z.string(),
      state: z.enum(JOB_STATES),
      repo: z.string(),
      thread: z.string(),
      threadKey: z.string().optional().describe('The key the thread was started with (absent on older jobs)'),
      round: z.number().int(),
      tier: TIER,
      seat: SEAT.nullable(),
      account: z.string().nullable(),
      reviewer: z.string().nullable().describe('The model that ran the review (null: not yet submitted, or older job)'),
      transport: z.enum(['in-session', 'hidden']),
      reviewerPrompt: z.string().nullable().describe('Fingerprint of the reviewer agent file at prepare'),
      verifierPrompt: z.string().nullable().describe('Fingerprint of the review-verifier agent file at prepare'),
      ceiling: z
        .enum(['ok', 'unknown', 'unjudged'])
        .nullable()
        .describe('The quota reading at prepare (null: older job)'),
      quotaFiveHour: z.number().nullable().describe("The account's 5-hour window in percent at prepare"),
      quotaSevenDay: z.number().nullable().describe("The account's 7-day window in percent at prepare"),
      createdAt: z.string(),
      submittedAt: z.string().nullable(),
      jobDir: z.string(),
      worktree: z.string(),
      outcome: z.enum(OUTCOMES).nullable(),
      output: ReviewOutputV4.nullable().describe('REVIEW_OUTPUT v4 once submitted'),
    })
    .optional(),
  findings: z.array(FindingRecord).optional(),
  jobs: z.array(JobSummary).optional(),
  stalled: z
    .array(StalledThread)
    .optional()
    .describe(
      'With --cwd: threads of the repo (last 14 days, newest 10) whose last submitted round was actionable and that no round followed: the fix loop stopped. Prepare on the thread (--thread <id>) re-reviews it',
    ),
})

export const RouteInput = z
  .object({
    cwd: CWD,
    base: z.string().min(1).describe('Base ref'),
    head: z.string().min(1).describe('Head ref'),
    min: RAISE.optional().describe('Raise the tier to at least this one'),
  })
  .strict()

export const RouteOutput = z.object({
  ...DECISION,
  files: z.number().int(),
  codeFiles: z.number().int(),
  codeLines: z.number().int(),
  prodLines: z.number().int(),
  packages: z.array(z.string()),
  config: z.object({ none: z.array(z.string()), sensitive: z.array(z.string()), nits: z.number().int() }),
  changes: z.array(z.object({ path: z.string(), added: z.number().int(), removed: z.number().int() })),
  warning: z.string().optional(),
})

export const CoveredInput = z
  .object({
    cwd: CWD,
    range: z.string().min(1).describe('<a>..<b>: every first-parent commit after a up to b'),
  })
  .strict()

export const CoveredOutput = z.object({
  covered: z.boolean(),
  commits: z.array(
    z.object({
      sha: z.string(),
      subject: z.string(),
      required: TIER,
      rule: z.string(),
      coveredBy: z.string().nullable(),
      /**
       * Why a commit that needs a review has none covering it. `no-review`: no submitted job of the last 30 days touched
       * its files; `tier-too-low`: reviews touched them, all below the tier it needs; `stale`: a review at its tier
       * exists, but its head is neither this commit, nor part of its history, nor the same patch; `open-important`:
       * reviewed at its tier, but the thread still has open important findings (`findings`); `unreviewed`: reviewed at
       * its tier, but the reply did not read some of the commit's files (`unreviewed`).
       */
      reason: z.enum(['open-important', 'no-review', 'stale', 'tier-too-low', 'unreviewed']).optional(),
      findings: z.array(z.string()).optional(),
      /** `unreviewed`: a review at the tier exists but its reply left these files of the commit out (a later round reads them). */
      unreviewed: z.array(z.string()).optional(),
      /** `stale` and `tier-too-low`: the newest submitted jobs that touched the commit's files (`agw review status <id>`). */
      related: z.array(z.string()).optional(),
    }),
  ),
  uncovered: z.array(z.string()),
  /** `covered`; `no-review`: every uncovered commit has no review recorded; `uncovered`: a review exists but does not cover. */
  state: z.enum(['covered', 'uncovered', 'no-review']),
})
export type CoveredOutputValue = z.output<typeof CoveredOutput>

const STATS_BY = ['tier', 'rule', 'prompt', 'repo', 'reviewer'] as const

export const StatsInput = z
  .object({
    since: z
      .string()
      .optional()
      .describe(
        'ISO datetime or a duration back from now (30m, 24h, 7d, 2w): only jobs created at or after it (default: all time)',
      ),
    repo: z.string().min(1).optional().describe('Exact repo id (as `status` prints it)'),
    by: z
      .enum(STATS_BY)
      .default('tier')
      .describe('Group by tier, normalized rule, reviewer prompt, repo or reviewer model'),
    bucket: z.enum(['week']).optional().describe('ISO week, Monday 00:00 UTC; with --by = one group per week and key'),
  })
  .strict()

const DISPOSITION_COUNTS = z.object({
  open: z.number().int(),
  fixed: z.number().int(),
  wrong: z.number().int(),
  intentional: z.number().int(),
  irrelevant: z.number().int(),
})
const TAG_COUNTS = z.object({ important: z.number().int(), nit: z.number().int(), preExisting: z.number().int() })

const StatsMetrics = z.object({
  jobs: z.number().int().describe('Submitted jobs'),
  abandoned: z.number().int(),
  prepared: z.number().int().describe('In flight'),
  wallS: z.object({ p50: z.number().nullable(), max: z.number().nullable() }).describe('Submitted jobs, seconds'),
  round1: z.object({ jobs: z.number().int(), clean: z.number().int(), cleanRate: z.number().nullable() }),
  findings: TAG_COUNTS.describe('By tag, attributed to the job that first reported them'),
  dispositions: z.object({ important: DISPOSITION_COUNTS, nit: DISPOSITION_COUNTS }),
  precision: z
    .object({ important: z.number().nullable(), nit: z.number().nullable() })
    .describe('fixed / (fixed + wrong + irrelevant)'),
  anchoredShare: z.number().nullable().describe('Of findings with a known value'),
  lineValidShare: z.number().nullable().describe('Of findings with a known value'),
  deepRound2: z.object({ count: z.number().int(), share: z.number().nullable() }),
  stalled: z
    .number()
    .int()
    .describe(
      'Threads whose last submitted round was actionable and that no later round followed (the fix loop stopped)',
    ),
})
export type StatsMetricsValue = z.output<typeof StatsMetrics>

export const StatsOutput = z.object({
  since: z.string().nullable(),
  by: z.enum(STATS_BY),
  bucket: z.enum(['week']).optional(),
  groups: z.array(StatsMetrics.extend({ key: z.string() })),
  weeks: z
    .array(z.object({ weekStart: z.string(), groups: z.array(StatsMetrics.extend({ key: z.string() })) }))
    .optional()
    .describe('With --bucket week: ascending by weekStart (YYYY-MM-DD, Monday UTC); `groups` is then empty'),
  total: StatsMetrics,
})
export type StatsOutputValue = z.output<typeof StatsOutput>

/** A caller's mistake or a refused state: the operations answer it as BAD_REQUEST with this message. */
export class ReviewError extends Error {
  override name = 'ReviewError'
}
