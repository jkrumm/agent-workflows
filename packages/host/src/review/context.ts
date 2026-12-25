// What every review command runs on, built once by `createReviewService`.
import { join } from 'node:path'
import type { Exec } from '../process.ts'
import type { ReviewPorts } from './clone.ts'
import type { ReviewLedger } from './ledger.ts'
import type { GitRunner } from './route.ts'

export type QuotaReading = { fiveHour: number | null; sevenDay: number | null }

/** The file calls of the job sweep. */
export interface SweepFiles {
  readdir(dir: string): Promise<{ name: string; isDirectory(): boolean }[]>
  stat(path: string): Promise<{ mtimeMs: number }>
  /** Recursive; a missing path is no error. */
  remove: (path: string) => Promise<void>
}

export interface ReviewContext {
  ledger: ReviewLedger
  git: GitRunner
  /** For the git calls that need an environment (the snapshot's temporary index, the worktree clone). */
  exec: Exec
  /** The clone helpers (pr/branch) run on these. */
  clonePorts: ReviewPorts
  stateDir: string
  /** Absent: `fs.promises`. */
  sweepFiles?: SweepFiles
  quota?: (account: string) => Promise<QuotaReading | null>
  /** The clone finder behind clones.txt: its script, run with this process's Bun, and its time limit. */
  dupes: { bin: string; timeoutMs: number }
  now: () => Date
  env: Record<string, string | undefined>
}

const JOBS_DIR = 'review-jobs'
export const jobsRoot = (ctx: Pick<ReviewContext, 'stateDir'>) => join(ctx.stateDir, JOBS_DIR)
