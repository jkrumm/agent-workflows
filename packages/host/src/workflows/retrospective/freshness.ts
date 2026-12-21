import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { SampledRun } from './sample.ts'
import { normalize } from './signal.ts'
import { gitRunner } from '../../review/route.ts'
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
  /** The file's text on the default branch; null for a directory (a tree is not text) or a path it does not have. */
  read(path: string): Promise<string | null>
}

export type Freshness = { ok: true; proposal: Proposal } | { ok: false; status: 'stale' | 'present'; reason: string }

/** A sentence, not an identifier: a backticked or quoted span of at least this many characters with a space in it. */
const MIN_PHRASE_CHARS = 20
const PHRASE = /`([^`\n]+)`|"([^"\n]+)"|\u201c([^\u201d\n]+)\u201d/g

/**
 * What may stand around a quoted sentence for a proposal to count as "add this line": an addition verb and filler
 * words, nothing else. A removal can be phrased with any verb or a second sentence ("... should go", "is outdated",
 * "rather than"), so no list of removal words can close it; this allowlist does: any other word files the proposal.
 */
const ADDITION_VERBS = new Set([
  'add',
  'append',
  'insert',
  'include',
  'state',
  'say',
  'tell',
  'instruct',
  'require',
  'mention',
  'document',
  'write',
  'specify',
])
const FILLER = new Set([
  'the',
  'a',
  'an',
  'line',
  'lines',
  'sentence',
  'sentences',
  'text',
  'rule',
  'rules',
  'instruction',
  'instructions',
  'guidance',
  'note',
  'section',
  'file',
  'prompt',
  'definition',
  'output',
  'answer',
  'docs',
  'doc',
  'readme',
  'agent',
  'agents',
  "agent's",
  "agents'",
  'to',
  'in',
  'into',
  'of',
  'on',
  'for',
  'it',
  'this',
  'that',
  'these',
  'those',
  'explicitly',
  'verbatim',
  'clearly',
  'agents.md',
])

/** Whether the wording around the quotes is only an addition verb and filler. */
function isPlainAddition(change: string): boolean {
  const words = change
    .replace(PHRASE, ' ')
    .toLowerCase()
    .replaceAll(/\.+(?=\s|$)/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  return words.some((w) => ADDITION_VERBS.has(w)) && words.every((w) => ADDITION_VERBS.has(w) || FILLER.has(w))
}

/**
 * What the file says, normalised, as the units a quote may equal: each paragraph or list item (a hard-wrapped one is
 * joined, a heading stands alone), each sentence in it and each run of neighbouring sentences, without the final
 * punctuation. A quote counts as held only when it equals one whole unit, so "Stop at the first failure" is held by
 * neither "Do not stop at the first failure" nor "Stop at the first failure unless the step is optional".
 */
function statements(text: string, maxChars: number): Set<string> {
  const blocks: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(?:(#{1,6})|[>*+-]|\d+[.)])\s+/.exec(line)
    const last = blocks.length - 1
    if (!line.trim()) blocks.push('')
    else if (marker) {
      blocks.push(line.slice(marker[0].length))
      if (marker[1]) blocks.push('') // a heading is its own block: the paragraph under it starts a new one
    } else if (last < 0 || blocks[last] === '') blocks.push(line)
    else blocks[last] += ` ${line}`
  }
  const units = new Set<string>()
  for (const block of blocks) {
    const sentences = normalize(block)
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean)
    for (let from = 0; from < sentences.length; from++) {
      let run = ''
      // A run longer than the longest quote can equal none and is not built, so each sentence starts at most about
      // maxChars of text (the file's size times maxChars over the shortest sentence, never its square).
      for (let to = from; to < sentences.length; to++) {
        const next = run ? `${run} ${sentences[to]}` : (sentences[to] ?? '')
        const unit = trimEnd(next)
        if (unit.length > maxChars) break
        units.add(unit)
        run = next
      }
    }
  }
  return units
}

/** An agent target is a directory; its guidance lives in the `AGENTS.md` under it. */
async function readGuidance(history: TargetHistory, path: string): Promise<string | null> {
  return (await history.read(path)) ?? history.read(`${path}/AGENTS.md`)
}

const trimEnd = (text: string) => text.replace(/[\s.!?:;,]+$/, '')

/**
 * The guidance a proposal quotes as what it wants added: its backticked or quoted sentences. All or nothing: one quoted
 * span that is not a sentence (an identifier, a path, a short word) leaves nothing to compare, so the proposal is
 * filed; a quote never counts for less than it says.
 */
export function quotedPhrases(change: string): string[] {
  const found = [...change.matchAll(PHRASE)].map((m) => trimEnd(normalize(m[1] ?? m[2] ?? m[3] ?? '')))
  if (!found.every((p) => p.length >= MIN_PHRASE_CHARS && p.includes(' '))) return []
  return [...new Set(found)]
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
  // Only the words around the quotes say what is wanted (the quoted sentence may itself say "instead of").
  const phrases = isPlainAddition(proposal.change) ? quotedPhrases(proposal.change) : []
  if (phrases.length > 0) {
    const text = await readGuidance(history, path)
    if (text !== null) {
      const held = statements(text, Math.max(...phrases.map((p) => p.length)))
      if (phrases.every((p) => held.has(p))) {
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

/** A git answer, or null when git fails or has no such object: the checks fail open. */
const git = (dir: string, args: string[]) => gitRunner(dir, args).catch(() => null)

/**
 * The default branch's history from git. A dev checkout is its own git dir; a release (`git archive`, no `.git`) sits
 * at `<root>/releases/<sha>` beside the clone `make deploy` fetches into, `<root>/repo`. With neither there is no last-change date,
 * and a file is read from the release's own tree (the default branch as deployed).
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
      if (gitDir) return git(gitDir, ['cat-file', 'blob', `${ref}:${path}`])
      return readFile(join(root, path), 'utf8').catch(() => null)
    },
  }
}
