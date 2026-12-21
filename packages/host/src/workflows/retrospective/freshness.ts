import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { SampledRun } from './sample.ts'
import type { RetroAnalysis } from './schema.ts'

type Proposal = RetroAnalysis['proposals'][number]

/**
 * What the retrospective asks of the repository's default branch before it files a proposal: when a path last changed,
 * and what a file holds there. Both answer null when they cannot (no history in this deploy, a directory, a git error):
 * a proposal that cannot be checked is filed, never lost.
 */
export interface TargetHistory {
  /** The committer date of the last commit on the default branch that touched the path. */
  lastChange(path: string): Promise<Date | null>
  /** The file's text on the default branch; null for a directory or a path it does not have. */
  read(path: string): Promise<string | null>
}

export type Freshness = { ok: true; proposal: Proposal } | { ok: false; status: 'stale' | 'present'; reason: string }

const normalize = (text: string) => text.toLowerCase().replaceAll(/\s+/g, ' ').trim()

/** A sentence, not an identifier: a backticked or quoted span of at least this many characters with a space in it. */
const MIN_PHRASE_CHARS = 20
const PHRASE = /`([^`\n]+)`|"([^"\n]+)"|\u201c([^\u201d\n]+)\u201d/g

/** The wording a proposal quotes as the guidance it wants added: its backticked or quoted sentences. */
export function quotedPhrases(change: string): string[] {
  const found = [...change.matchAll(PHRASE)].map((m) => normalize(m[1] ?? m[2] ?? m[3] ?? ''))
  return [...new Set(found.filter((p) => p.length >= MIN_PHRASE_CHARS && p.includes(' ')))]
}

/**
 * Whether a proposal is still worth a lead's start, judged against the default branch:
 * - `stale`: every cited run finished before the target's last change, so the evidence shows what the change may
 *   already have fixed. A run with no finish time is kept (it cannot be shown to predate anything). Runs that predate
 *   it are left out of the proposal the signal names.
 * - `present`: the proposal quotes the guidance it wants (one or more sentences) and the target already holds all of it.
 */
export async function judgeFreshness(args: {
  proposal: Proposal
  path: string
  runs: readonly Pick<SampledRun, 'runId' | 'finishedAt'>[]
  history: TargetHistory
}): Promise<Freshness> {
  const { path, runs, history } = args
  let proposal = args.proposal
  const changed = await history.lastChange(path)
  if (changed) {
    const finished = new Map(runs.map((r) => [r.runId, r.finishedAt]))
    const after = proposal.evidence.filter((id) => {
      const at = finished.get(id)
      return !at || new Date(at).getTime() >= changed.getTime()
    })
    if (after.length === 0) {
      return {
        ok: false,
        status: 'stale',
        reason: `every evidence run predates the last change to ${path} on the default branch (${changed.toISOString()})`,
      }
    }
    proposal = { ...proposal, evidence: after }
  }
  const phrases = quotedPhrases(proposal.change)
  if (phrases.length > 0) {
    const text = await history.read(path)
    if (text !== null) {
      const held = normalize(text)
      if (phrases.every((p) => held.includes(p))) {
        return {
          ok: false,
          status: 'present',
          reason: `${path} on the default branch already holds the quoted guidance`,
        }
      }
    }
  }
  return { ok: true, proposal }
}

const GIT_WALL_MS = 30_000

async function git(dir: string, args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(['git', '-C', dir, ...args], { stdout: 'pipe', stderr: 'pipe', timeout: GIT_WALL_MS })
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return code === 0 ? out : null
  } catch {
    return null
  }
}

/**
 * The default branch's history from git. A dev checkout is its own git dir; a release (`git archive`, no `.git`) sits
 * at `<root>/releases/<sha>` beside the clone `make deploy` fetches into, `<root>/repo`. With neither, every answer is null.
 * A release's tree is the default branch as deployed, so a file is read from it when git has no clone to ask.
 */
export function gitTargetHistory(options: { root: string; ref?: string }): TargetHistory {
  const { root } = options
  const ref = options.ref ?? 'origin/master'
  const gitDir = [root, resolve(root, '../../repo')].find((dir) => existsSync(join(dir, '.git'))) ?? null
  return {
    async lastChange(path) {
      if (!gitDir) return null
      const out = await git(gitDir, ['log', '-1', '--format=%cI', ref, '--', path])
      const at = out ? new Date(out.trim()) : null
      return at && !Number.isNaN(at.getTime()) ? at : null
    },
    async read(path) {
      if (gitDir) return git(gitDir, ['show', `${ref}:${path}`])
      return readFile(join(root, path), 'utf8').catch(() => null)
    },
  }
}
