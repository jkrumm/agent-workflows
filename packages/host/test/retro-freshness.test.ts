import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  gitTargetHistory,
  judgeFreshness,
  quotedPhrases,
  type TargetHistory,
} from '../src/workflows/retrospective/freshness.ts'

const PATH = 'agents/research/AGENTS.md'
const FIXED = new Date('2026-12-18T12:00:00Z')
const proposal = (over: { change?: string; evidence?: string[] } = {}) => ({
  kind: 'agents-md' as const,
  target: PATH,
  title: 'Tell research to cite the page it read',
  change: 'Research answers name no source; add a line about citing.',
  evidence: ['run-before1', 'run-after01'],
  confidence: 'medium' as const,
  ...over,
})
const runs = [
  { runId: 'run-before1', finishedAt: '2026-12-17T08:00:00.000Z' },
  { runId: 'run-after01', finishedAt: '2026-12-19T08:00:00.000Z' },
  { runId: 'run-nodate1', finishedAt: null },
]
const history = (over: { changed?: Date | null; text?: string | null } = {}): TargetHistory => ({
  lastChange: async () => (over.changed === undefined ? null : over.changed),
  read: async () => (over.text === undefined ? null : over.text),
})

describe('judgeFreshness: evidence that predates the last change to the target', () => {
  test('runs older than the last commit are left out of the proposal; the newer ones stay', async () => {
    const out = await judgeFreshness({ proposal: proposal(), path: PATH, runs, history: history({ changed: FIXED }) })
    expect(out).toMatchObject({ ok: true, proposal: { evidence: ['run-after01'] } })
  })

  test('every run older than the last commit: stale, with the date of that commit', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ evidence: ['run-before1'] }),
      path: PATH,
      runs,
      history: history({ changed: FIXED }),
    })
    expect(out).toMatchObject({ ok: false, status: 'stale' })
    expect(out.ok ? '' : out.reason).toContain('2026-12-18T12:00:00.000Z')
  })

  test('a run with no finish time cannot be shown to predate the change and is kept', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ evidence: ['run-before1', 'run-nodate1'] }),
      path: PATH,
      runs,
      history: history({ changed: FIXED }),
    })
    expect(out).toMatchObject({ ok: true, proposal: { evidence: ['run-nodate1'] } })
  })

  test('no history (a deploy without a clone, a git error): the proposal passes untouched', async () => {
    const p = proposal()
    expect(await judgeFreshness({ proposal: p, path: PATH, runs, history: history() })).toEqual({
      ok: true,
      proposal: p,
    })
  })

  test('a run finished exactly at the commit time still counts', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ evidence: ['run-before1'] }),
      path: PATH,
      runs: [{ runId: 'run-before1', finishedAt: FIXED.toISOString() }],
      history: history({ changed: FIXED }),
    })
    expect(out.ok).toBe(true)
  })
})

describe('judgeFreshness: guidance already in the target', () => {
  const sentence = 'Cite the page you read for every claim'
  const change = `Add the line "${sentence}" to the agent's instructions.`

  test('every quoted sentence is already in the file (case and spacing aside): present', async () => {
    const text = `# Research\n\n- cite the page   you read for every claim.\n`
    const out = await judgeFreshness({ proposal: proposal({ change }), path: PATH, runs, history: history({ text }) })
    expect(out).toMatchObject({ ok: false, status: 'present' })
  })

  test('a quote that is only the start of a longer target sentence is not held', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ change }),
      path: PATH,
      runs,
      history: history({ text: `- ${sentence} unless the step is optional.\n` }),
    })
    expect(out.ok).toBe(true)
  })

  test('a short quoted line beside a held one is not ignored: filed', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ change: `Add "${sentence}" "Be brief" to the instructions.` }),
      path: PATH,
      runs,
      history: history({ text: `- ${sentence}.\n` }),
    })
    expect(out.ok).toBe(true)
  })

  test('a quoted sentence the file lacks: filed', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ change }),
      path: PATH,
      runs,
      history: history({ text: '# Research\n\nBe brief.\n' }),
    })
    expect(out.ok).toBe(true)
  })

  test('a quote inside a longer or negated sentence is not held', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ change: 'Add the line "Stop at the first failure" to the instructions.' }),
      path: PATH,
      runs,
      history: history({ text: '- Do not stop at the first failure.\n' }),
    })
    expect(out.ok).toBe(true)
  })

  test('a target wrapped over lines, and a quote of two sentences, are still held', async () => {
    const text = '# Research\n\nBe brief.\n\n- Cite the page you read\n  for every claim. Then answer.\n'
    for (const quote of [
      'Cite the page you read for every claim',
      'Cite the page you read for every claim. Then answer.',
    ]) {
      const out = await judgeFreshness({
        proposal: proposal({ change: `Add the line "${quote}" to the instructions.` }),
        path: PATH,
        runs,
        history: history({ text }),
      })
      expect(out).toMatchObject({ ok: false, status: 'present' })
    }
  })

  test('a heading directly above the paragraph, and a paragraph that opens with a number, do not hide a held quote', async () => {
    const text =
      '## Rules\nAlways cite the page you read for every claim. Keep answers short.\n\n2 weeks is the limit on runs.\n'
    for (const quote of ['Always cite the page you read for every claim', '2 weeks is the limit on runs']) {
      const out = await judgeFreshness({
        proposal: proposal({ change: `Add the line "${quote}" to the instructions.` }),
        path: PATH,
        runs,
        history: history({ text }),
      })
      expect(out).toMatchObject({ ok: false, status: 'present' })
    }
  })

  test('a long paragraph of short sentences is read in linear space and still matches a quote inside it', async () => {
    const text = Array.from({ length: 3000 }, (_, i) => `Sentence number ${i} stands alone.`).join(' ')
    const out = await judgeFreshness({
      proposal: proposal({ change: 'Add the line "Sentence number 2999 stands alone" to the instructions.' }),
      path: PATH,
      runs,
      history: history({ text }),
    })
    expect(out).toMatchObject({ ok: false, status: 'present' })
  })

  test('one of two quoted sentences missing: filed', async () => {
    const both = `Add "${sentence}" and "Never answer from memory for a version number".`
    const out = await judgeFreshness({
      proposal: proposal({ change: both }),
      path: PATH,
      runs,
      history: history({ text: sentence }),
    })
    expect(out.ok).toBe(true)
  })

  test('a proposal that quotes nothing, or only identifiers, is never judged present', async () => {
    const text = 'agents/research/AGENTS.md mentions bun test and the cite flag'
    for (const c of ['Cite more.', 'Run `bun test` and `agents/research/AGENTS.md`.']) {
      expect(
        await judgeFreshness({ proposal: proposal({ change: c }), path: PATH, runs, history: history({ text }) }),
      ).toMatchObject({ ok: true })
    }
  })

  test('an agent target is a directory: the guidance is looked for in the AGENTS.md under it', async () => {
    const files = new Map([[`${'agents/research'}/AGENTS.md`, `- ${sentence}.`]])
    const dirs: TargetHistory = { lastChange: async () => null, read: async (p) => files.get(p) ?? null }
    const out = await judgeFreshness({ proposal: proposal({ change }), path: 'agents/research', runs, history: dirs })
    expect(out).toMatchObject({ ok: false, status: 'present' })
  })

  test('a proposal that removes or replaces quoted text is filed even though the text is still there', async () => {
    const text = `- ${sentence}.`
    for (const verb of ['Remove', 'Replace', 'delete']) {
      const c = `${verb} the line "${sentence}" from the instructions.`
      expect(
        await judgeFreshness({ proposal: proposal({ change: c }), path: PATH, runs, history: history({ text }) }),
      ).toMatchObject({ ok: true })
    }
  })

  test('a removal with a verb nobody listed, or a proposal that never says add, is filed', async () => {
    const text = `- ${sentence}.`
    for (const c of [
      `State "${sentence}". The line "Always run the old lint first" should go.`,
      `State "Always run the old lint first" is outdated.`,
      `Say "${sentence}" rather than "Always run the old lint first".`,
      `State "${sentence}" and "Always run the old lint first".`,
    ]) {
      const held = `Always run the old lint first. ${sentence}.`
      expect(
        await judgeFreshness({ proposal: proposal({ change: c }), path: PATH, runs, history: history({ text: held }) }),
      ).toMatchObject({ ok: true })
    }
    const twoInstructions = `State "${sentence}" and discard "Always run the old lint first".`
    expect(
      await judgeFreshness({
        proposal: proposal({ change: twoInstructions }),
        path: PATH,
        runs,
        history: history({ text: `Always run the old lint first. ${sentence}.` }),
      }),
    ).toMatchObject({ ok: true })
    const mixed = `Stop mentioning "Always run the old lint first"; state "${sentence}".`
    expect(
      await judgeFreshness({
        proposal: proposal({ change: mixed }),
        path: PATH,
        runs,
        history: history({ text: `Always run the old lint first. ${sentence}.` }),
      }),
    ).toMatchObject({ ok: true })
    for (const c of [`Strip the line "${sentence}" from the instructions.`, `The line "${sentence}" is redundant.`]) {
      expect(
        await judgeFreshness({ proposal: proposal({ change: c }), path: PATH, runs, history: history({ text }) }),
      ).toMatchObject({ ok: true })
    }
  })

  test('removal words inside the quoted sentence do not veto the check: only the words around it count', async () => {
    const quoted = 'Prefer the sandbox instead of the host shell'
    const out = await judgeFreshness({
      proposal: proposal({ change: `Add the line "${quoted}." to the instructions.` }),
      path: PATH,
      runs,
      history: history({ text: `- ${quoted}.` }),
    })
    expect(out).toMatchObject({ ok: false, status: 'present' })
  })

  test('a file the history cannot read (a directory): filed', async () => {
    const out = await judgeFreshness({
      proposal: proposal({ change }),
      path: 'agents/research',
      runs,
      history: history({ text: null }),
    })
    expect(out.ok).toBe(true)
  })
})

describe('quotedPhrases', () => {
  test('backticked, double-quoted and curly-quoted sentences; identifiers and short spans are not guidance', () => {
    expect(
      quotedPhrases(
        'Add `Always read the test file first`, "Never guess a flag name." and \u201cRun the check before you ship\u201d.',
      ),
    ).toEqual(['always read the test file first', 'never guess a flag name', 'run the check before you ship'])
    // all or nothing: one span that is no sentence leaves nothing to compare
    expect(quotedPhrases('Add `Always read the test file first` and "Be brief".')).toEqual([])
    expect(quotedPhrases('Add `Always read the test file first` beside `packages/host/src/boot.ts`.')).toEqual([])
  })
})

describe('gitTargetHistory', () => {
  const git = (cwd: string, args: string[], date: string) =>
    Bun.spawnSync(['git', ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_DATE: date,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      stderr: 'pipe',
    })
  function repo() {
    const root = mkdtempSync(join(tmpdir(), 'agw-freshness-'))
    mkdirSync(join(root, 'agents/research'), { recursive: true })
    git(root, ['init', '-q', '-b', 'master'], '2026-12-01T00:00:00Z')
    writeFileSync(join(root, 'agents/research/AGENTS.md'), 'first\n')
    writeFileSync(join(root, 'other.md'), 'other\n')
    const commit = (message: string, date: string) => {
      git(root, ['add', '-A'], date)
      const done = git(
        root,
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message],
        date,
      )
      expect(done.exitCode).toBe(0)
    }
    commit('add', '2026-12-10T10:00:00Z')
    writeFileSync(join(root, 'other.md'), 'changed\n')
    commit('touch other', '2026-12-20T10:00:00Z')
    return root
  }

  test('the date of the last commit that touched the path, and the file as the branch holds it', async () => {
    const root = repo()
    const h = gitTargetHistory({ root, ref: 'HEAD' })
    expect((await h.lastChange('agents/research/AGENTS.md'))?.toISOString()).toBe('2026-12-10T10:00:00.000Z')
    expect((await h.lastChange('other.md'))?.toISOString()).toBe('2026-12-20T10:00:00.000Z')
    expect((await h.lastChange('agents/research'))?.toISOString()).toBe('2026-12-10T10:00:00.000Z')
    expect(await h.read('agents/research/AGENTS.md')).toBe('first\n')
    expect(await h.read('agents/research')).toBeNull() // a tree is not text
    writeFileSync(join(root, 'agents/research/AGENTS.md'), 'dirty\n')
    expect(await h.read('agents/research/AGENTS.md')).toBe('first\n')
  })

  test('a path the branch never had, or a ref it lacks, answers null', async () => {
    const root = repo()
    expect(await gitTargetHistory({ root, ref: 'HEAD' }).lastChange('nope.md')).toBeNull()
    expect(await gitTargetHistory({ root, ref: 'HEAD' }).read('nope.md')).toBeNull()
    expect(await gitTargetHistory({ root }).lastChange('other.md')).toBeNull() // no origin/master here
  })

  test('a release (no .git, no clone beside it): no history, files read from its tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agw-release-'))
    writeFileSync(join(root, 'AGENTS.md'), 'shipped\n')
    const h = gitTargetHistory({ root })
    expect(await h.lastChange('AGENTS.md')).toBeNull()
    expect(await h.read('AGENTS.md')).toBe('shipped\n')
    expect(await h.read('missing.md')).toBeNull()
  })
})
