import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { Pool } from 'pg'
import { freshSchema, PG_URL, testRuntime } from '@agent-workflows/testing/pg'
import { createHash } from 'node:crypto'
import { DUPES_DEFAULTS } from '../src/review/clones.ts'
import { createReviewService, type QuotaReading, ReviewError, type SweepFiles } from '../src/review/index.ts'
import { reviewLedger } from '../src/review/ledger.ts'
import { normalizeOrigin, patchId } from '../src/review/repo.ts'
import { gitRunner } from '../src/review/route.ts'
import type { PrepareOutputValue, ReviewOutputV4Value } from '../src/review/schema.ts'
import { commit, fakeReviewer, git, lines, makeRepo, write } from './support/review-repo.ts'

const db = freshSchema('rv4')
const pool = new Pool({ connectionString: PG_URL, max: 4 })
const stateDir = realpathSync(tempDir('agw-rv4-state-'))
const repos: string[] = []

beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open() // migrates the schema, 0017_review_ledger included
  await rt.close()
})
afterAll(async () => {
  await pool.end()
  await db.drop()
  rmSync(stateDir, { recursive: true, force: true })
  for (const r of repos) rmSync(r, { recursive: true, force: true })
})

const service = (
  options: { quota?: (account: string) => Promise<QuotaReading | null>; env?: Record<string, string> } = {},
) =>
  withReviewer(
    createReviewService({
      pool,
      schema: db.schema,
      stateDir,
      git: gitRunner,
      env: { ...process.env, ...options.env },
      ...(options.quota ? { quota: options.quota } : {}),
    }),
  )

/** A submit names the model that ran the reviewer, as the skill does; `rawService` tests the one that does not. */
const REVIEWER = 'claude-sonnet-5-5'
const withReviewer = (s: ReturnType<typeof createReviewService>): ReturnType<typeof createReviewService> => ({
  ...s,
  submit: (input) => s.submit({ reviewer: REVIEWER, ...input }),
})

const repo = (files: Record<string, string>) => {
  const root = makeRepo(files)
  repos.push(root)
  return root
}

const REVIEW_MD = `---
none: [docs/**]
sensitive: [core/**]
nits: 1
---
# REVIEW.md
`

const rejects = async (promise: Promise<unknown>, pattern: RegExp) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ReviewError)
  expect((error as Error).message).toMatch(pattern)
}

const ready = async (out: Promise<PrepareOutputValue>) => {
  const prepared = await out
  const { jobId, jobDir, worktree, tier } = prepared
  if (prepared.status !== 'ready' || !jobId || !jobDir || !worktree || !tier) {
    throw new Error(`not ready: ${JSON.stringify(prepared)}`)
  }
  return { ...prepared, jobId, jobDir, worktree, tier }
}

const jobRow = async (id: string) =>
  (await pool.query(`select * from "${db.schema}".review_jobs where id = $1`, [id])).rows[0]
const jobRowOfAccount = async (account: string) =>
  (
    await pool.query(`select * from "${db.schema}".review_jobs where account = $1 order by created_at desc limit 1`, [
      account,
    ])
  ).rows[0]
const findingRows = async (thread: string) =>
  (await pool.query(`select * from "${db.schema}".review_findings where thread = $1 order by id`, [thread])).rows

describe('repo identity', () => {
  test('origin URLs normalize to host/owner/name without scheme, credentials or .git', () => {
    expect(normalizeOrigin('https://user:pw@GitHub.com/o/n.git')).toBe('github.com/o/n')
    expect(normalizeOrigin('git@github.com:o/n.git')).toBe('github.com/o/n')
    expect(normalizeOrigin('ssh://git@example.com:22/o/n/')).toBe('example.com/o/n')
    expect(normalizeOrigin('/some/local/path')).toBeNull()
  })
})

describe('clones.txt', () => {
  const at = (file: string) => ({ file, start_line: 1, end_line: 9 })
  const report = (...groups: string[][]) =>
    JSON.stringify({ clone_groups: groups.map((g) => ({ instances: g.map(at) })) })

  /** A stand-in for fallow: `body` is its script, run as the real bin is, with this Bun. */
  const prepared = async (body: string, options: { config?: boolean; timeoutMs?: number } = {}) => {
    const dir = realpathSync(tempDir('agw-rv4-dupes-'))
    repos.push(dir)
    const bin = join(dir, 'stub.js')
    writeFileSync(bin, body)
    const root = repo({ 'src/a.ts': lines(2), ...(options.config === false ? {} : { '.fallowrc.json': '{}\n' }) })
    write(root, 'src/a.ts', lines(4))
    const s = createReviewService({
      pool,
      schema: db.schema,
      stateDir,
      git: gitRunner,
      dupes: { bin, timeoutMs: options.timeoutMs ?? 60_000 },
    })
    const out = await ready(s.prepare({ cwd: root }))
    const file = join(out.jobDir, 'clones.txt')
    const job = JSON.parse(readFileSync(join(out.jobDir, 'job.json'), 'utf8'))
    expect(job.files.clones).toBe(existsSync(file) ? file : undefined)
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }

  test('lists a group, at most ten, and drops the places that repeat by design', async () => {
    const real = Array.from({ length: 11 }, (_, i) => [`src/a${i}.ts`, `src/b${i}.ts`])
    const noise = [
      ['src/one.ts', 'test/one.ts'],
      ['src/two.ts', 'src/fixtures/two.ts', 'src/generated/two.ts', 'web/tokens.tokens.css'],
    ]
    const text = await prepared(`
      const diff = await Bun.stdin.text()
      if (diff.includes('+++ b/src/a.ts')) process.stdout.write(${JSON.stringify(report(...noise, ...real))})
    `)
    expect(text).toContain('src/a0.ts:1-9\nsrc/b0.ts:1-9')
    expect(text).toContain('src/a9.ts')
    expect(text).not.toContain('src/a10.ts')
    expect(text).not.toContain('src/one.ts')
    expect(text).not.toContain('src/two.ts')
  })

  test('no file without a group, a config, or a fallow that answers in time; prepare is ready all the same', async () => {
    const listed = `process.stdout.write(${JSON.stringify(report(['src/a.ts', 'src/b.ts']))})`
    expect(await prepared(listed)).toContain('src/b.ts:1-9')
    expect(await prepared(`${listed}; process.exitCode = 1`)).toContain('src/b.ts:1-9')
    expect(await prepared(listed, { config: false })).toBeNull()
    expect(await prepared(`process.stdout.write(${JSON.stringify(report(['src/a.ts', 'test/a.ts']))})`)).toBeNull()
    expect(await prepared(`${listed}; process.exit(2)`)).toBeNull()
    expect(await prepared('process.stdout.write("not json")')).toBeNull()
    expect(await prepared('setInterval(() => {}, 1000)', { timeoutMs: 200 })).toBeNull()
    // Seven prepares, each a bun and a git spawn: a slow shared host needs more than the default timeout.
  }, 60_000)

  test('the default bin is the pinned dependency', () => {
    expect(existsSync(DUPES_DEFAULTS.bin)).toBe(true)
  })
})

describe('packages and nested AGENTS.md', () => {
  const lockOf = (entries: Record<string, string>) =>
    `{\n  "packages": {\n${Object.entries(entries)
      .map(([key, spec]) => `    "${key}": ["${spec}", "", {}, "sha512-x"],`)
      .join('\n')}\n  },\n}\n`
  const install = (root: string, entry: string, name: string) => {
    const dir = join(root, 'node_modules/.bun', entry, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}\n')
    return dir
  }
  const jobOf = async (cwd: string) => {
    const out = await ready(service().prepare({ cwd }))
    return { out, job: JSON.parse(readFileSync(join(out.jobDir, 'job.json'), 'utf8')) }
  }
  const project = (lock: Record<string, string>, imports: string[]) => {
    const root = repo({ '.gitignore': 'node_modules\n', 'bun.lock': lockOf(lock), 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', imports.map((i) => `import '${i}'\n`).join(''))
    return root
  }

  test('lists an imported package at its locked version, scoped and hashed store entries included', async () => {
    const root = project({ left: 'left@1.0.0', '@s/right': '@s/right@2.0.0' }, [])
    write(
      root,
      'src/a.ts',
      "import type { L } from 'left/sub'\nexport * from '@s/right'\nimport x from './x'\nimport 'node:fs'\nArray.from('gone')\n",
    )
    const left = install(root, 'left@1.0.0', 'left')
    const right = install(root, '@s+right@2.0.0+0a1b', '@s/right')
    expect((await jobOf(root)).job.packages).toEqual([
      { name: '@s/right', version: '2.0.0', dir: right },
      { name: 'left', version: '1.0.0', dir: left },
    ])
  })

  test('lists a dependency a changed package.json adds, not another added key', async () => {
    const root = repo({
      '.gitignore': 'node_modules\n',
      'bun.lock': lockOf({ left: 'left@1.0.0', test: 'test@1.0.0' }),
      'package.json': '{\n}\n',
    })
    write(
      root,
      'package.json',
      '{\n  "scripts": {\n    "test": "x"\n  },\n  "dependencies": {\n    "left": "1.0.0"\n  }\n}\n',
    )
    install(root, 'left@1.0.0', 'left')
    install(root, 'test@1.0.0', 'test')
    expect((await jobOf(root)).job.packages).toMatchObject([{ name: 'left' }])
  })

  test('a workspace link, another version and a vendored tarball list nothing', async () => {
    const root = project({ ws: 'ws@workspace:packages/ws', old: 'old@2.0.0', tar: 'tar@./vendor/tar-1.0.0.tgz' }, [
      'ws',
      'old',
      'tar',
    ])
    write(root, 'packages/ws/package.json', '{}\n')
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync('../packages/ws', join(root, 'node_modules/ws'))
    install(root, 'old@1.0.0', 'old')
    install(root, 'tar@1.0.0', 'tar')
    expect((await jobOf(root)).job.packages).toEqual([])
  })

  test('a name locked in two versions gives both', async () => {
    const root = project({ left: 'left@2.0.0', 'x/left': 'left@1.0.0' }, ['left'])
    install(root, 'left@1.0.0', 'left')
    install(root, 'left@2.0.0', 'left')
    expect((await jobOf(root)).job.packages).toMatchObject([{ version: '1.0.0' }, { version: '2.0.0' }])
  })

  test('a linked worktree without an install reads the main checkout store', async () => {
    const root = project({ left: 'left@1.0.0' }, [])
    const dir = install(root, 'left@1.0.0', 'left')
    const linked = join(realpathSync(tempDir('agw-rv4-linked-')), 'wt')
    repos.push(linked)
    git(root, 'worktree', 'add', '-q', linked)
    write(linked, 'src/a.ts', "import 'left'\n")
    expect((await jobOf(linked)).job.packages).toEqual([{ name: 'left', version: '1.0.0', dir }])
  })

  test('a missing store and an unreadable bun.lock give an empty list and a ready job', async () => {
    const noStore = await jobOf(project({ left: 'left@1.0.0' }, ['left']))
    expect(noStore.out.status).toBe('ready')
    expect(noStore.job.packages).toEqual([])

    const root = repo({ '.gitignore': 'node_modules\n', 'bun.lock/x': 'x\n', 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', "import 'left'\n")
    install(root, 'left@1.0.0', 'left')
    const unreadable = await jobOf(root)
    expect(unreadable.out.status).toBe('ready')
    expect(unreadable.job.packages).toEqual([])
  })

  test('names the AGENTS.md of each directory above a change, not the root one', async () => {
    const root = repo({ 'AGENTS.md': '# r\n', 'a/AGENTS.md': '# a\n', 'a/b/AGENTS.md': '# b\n', 'a/b/c.md': 'x\n' })
    write(root, 'a/b/c.md', 'y\n')
    write(root, 'a/b/d.ts', 'export const d = 1\n')
    const { out, job } = await jobOf(root)
    expect(job.files.nestedAgentsMd).toEqual([join(out.worktree, 'a/AGENTS.md'), join(out.worktree, 'a/b/AGENTS.md')])
  })
})

describe('prepare', () => {
  test('uncommitted: a snapshot with the untracked file; the caller tree, index, HEAD and refs untouched', async () => {
    const root = repo({ 'src/a.ts': lines(3), 'src/c.ts': lines(2) })
    write(root, 'src/a.ts', lines(5)) // unstaged
    write(root, 'src/c.ts', lines(4))
    git(root, 'add', 'src/c.ts') // staged
    write(root, 'src/u.ts', 'export const untracked = 1\n') // untracked
    const before = {
      status: git(root, 'status', '--porcelain'),
      cached: git(root, 'diff', '--cached'),
      head: git(root, 'rev-parse', 'HEAD'),
      refs: git(root, 'for-each-ref'),
    }

    const out = await ready(service().prepare({ cwd: join(root, 'src'), context: 'add the untracked helper' }))

    expect({
      status: git(root, 'status', '--porcelain'),
      cached: git(root, 'diff', '--cached'),
      head: git(root, 'rev-parse', 'HEAD'),
      refs: git(root, 'for-each-ref'),
    }).toEqual(before)
    expect(out).toMatchObject({
      round: 1,
      base: before.head,
      diffBase: before.head,
      ceiling: 'unjudged',
      account: null,
    })
    expect(out.head).not.toBe(before.head)
    expect(git(root, 'rev-parse', `${out.head}^`)).toBe(before.head) // the snapshot sits on HEAD, unreferenced
    expect(out.files?.sort()).toEqual(['src/a.ts', 'src/c.ts', 'src/u.ts'])
    expect(out.prompt).toBe(`job=${out.jobDir} worktree=${out.worktree} tier=${out.tier} round=1`)
    for (const f of ['job.json', 'diff.patch', 'stat.txt', 'intent.md', 'history.txt', 'prior.json', 'REVIEW.md']) {
      expect(existsSync(join(out.jobDir, f))).toBe(true)
    }
    expect(readFileSync(join(out.worktree, 'src/u.ts'), 'utf8')).toBe('export const untracked = 1\n')
    expect(git(out.worktree, 'rev-parse', 'HEAD')).toBe(out.head)
    expect(readFileSync(join(out.jobDir, 'intent.md'), 'utf8')).toStartWith('add the untracked helper\n')
    expect(readFileSync(join(out.jobDir, 'REVIEW.md'), 'utf8')).toContain('no REVIEW.md')
    const job = JSON.parse(readFileSync(join(out.jobDir, 'job.json'), 'utf8'))
    expect(job.files.agentsMd).toBe(join(out.worktree, 'AGENTS.md'))
    expect(job).toMatchObject({ thread: out.thread, round: 1, head: out.head })
    expect((await jobRow(out.jobId)).state).toBe('prepared')
  })

  test('tier none is skipped with the decision and no job', async () => {
    const root = repo({ 'REVIEW.md': REVIEW_MD, 'src/a.ts': lines(2) })
    commit(root, { 'docs/x.md': '# notes\n' })
    const out = await service().prepare({ cwd: root, scope: 'head' })
    expect(out).toMatchObject({ status: 'skipped', tier: 'none', rule: 'every file matches REVIEW.md none' })
    expect(out.jobId).toBeUndefined()
  })

  test('prepare routes TypeScript under src/docs as code', async () => {
    const root = repo({ 'REVIEW.md': REVIEW_MD, 'src/docs/decide.ts': lines(2) })
    commit(root, { 'src/docs/decide.ts': lines(4) })
    const out = await ready(service().prepare({ cwd: root, scope: 'head' }))
    expect(out).toMatchObject({ status: 'ready', tier: 'light', rule: 'small: 2 code lines in 1 files' })
  })

  test('prepare keeps git-quoted root docs as documentation', async () => {
    const root = repo({ 'docs/café.svg': 'old\n' })
    commit(root, { 'docs/café.svg': 'new\n' })
    const out = await service().prepare({ cwd: root, scope: 'head' })
    expect(out).toMatchObject({ status: 'skipped', tier: 'none', rule: 'docs only' })
  })

  test('the quota reading is recorded on the job and never holds it', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(4))
    const readings: Record<string, QuotaReading> = {
      hot: { fiveHour: 95, sevenDay: 99 },
      ultra: { fiveHour: null, sevenDay: 95 },
      empty: { fiveHour: null, sevenDay: null },
    }
    const s = service({ quota: async (a) => readings[a] ?? null })
    const recorded = async (account?: string) => {
      const out = await ready(s.prepare({ cwd: root, ...(account ? { account } : {}) }))
      const { job } = await s.status({ jobId: out.jobId })
      expect(out.status).toBe('ready')
      return [out.ceiling, job?.ceiling, job?.quotaFiveHour, job?.quotaSevenDay]
    }
    expect(await recorded('hot')).toEqual(['ok', 'ok', 95, 99])
    expect(await recorded('ultra')).toEqual(['ok', 'ok', null, 95])
    expect(await recorded('empty')).toEqual(['unknown', 'unknown', null, null])
    expect(await recorded('nobody')).toEqual(['unknown', 'unknown', null, null])
    expect(await recorded()).toEqual(['unjudged', 'unjudged', null, null])
    expect(await jobRowOfAccount('hot')).toMatchObject({ ceiling: 'ok', quota_five_hour: 95, quota_seven_day: 99 })
  })

  test('the deep cap holds a routine deep review past N per account and day; never a downgrade', async () => {
    const s = service({ env: { AGW_REVIEW_DEEP_CAP: '1' } })
    const big = () => {
      const r = repo({ 'REVIEW.md': REVIEW_MD, 'src/a.ts': lines(2) })
      write(r, 'src/a.ts', lines(900)) // > 800 changed code lines: deep by size
      return r
    }
    const one = big()
    const first = await ready(s.prepare({ cwd: one, account: 'capped' }))
    expect(first).toMatchObject({ tier: 'deep' })
    // a repeat prepare of the same thread is that job again; it does not count against itself
    expect(await s.prepare({ cwd: one, account: 'capped' })).toMatchObject({ status: 'ready', jobId: first.jobId })
    const two = big()
    const held = await s.prepare({ cwd: two, account: 'capped' })
    expect(held).toMatchObject({ status: 'held', tier: 'deep' })
    expect(held.reason).toStartWith('held: capped at the deep cap, 1/1 deep reviews today (UTC); the count resets at ')
    expect(held.reason).toContain('--account')
    expect(await s.prepare({ cwd: two, account: 'other' })).toMatchObject({ status: 'ready', tier: 'deep' })
  })

  test('a sensitive path that forces deep may pass the cap by half of it; then it is held too', async () => {
    const s = service({ env: { AGW_REVIEW_DEEP_CAP: '2' } })
    const sensitive = () => {
      const r = repo({ 'REVIEW.md': REVIEW_MD, 'core/x.ts': lines(2) })
      write(r, 'core/x.ts', lines(3))
      return r
    }
    const routine = () => {
      const r = repo({ 'REVIEW.md': REVIEW_MD, 'src/a.ts': lines(2) })
      write(r, 'src/a.ts', lines(900))
      return r
    }
    await ready(s.prepare({ cwd: routine(), account: 'reserve' }))
    await ready(s.prepare({ cwd: routine(), account: 'reserve' })) // 2/2 routine deep
    expect(await s.prepare({ cwd: routine(), account: 'reserve' })).toMatchObject({ status: 'held' })
    expect(await s.prepare({ cwd: sensitive(), account: 'reserve' })).toMatchObject({ status: 'ready', tier: 'deep' }) // 2 < 3
    const held = await s.prepare({ cwd: sensitive(), account: 'reserve' })
    expect(held).toMatchObject({ status: 'held' })
    expect(held.reason).toContain('3/3 deep reviews today')
  }, 60_000)

  test('--min raises the routed tier', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    expect(await service().prepare({ cwd: root, min: 'standard' })).toMatchObject({
      status: 'ready',
      tier: 'standard',
      decidedBy: 'caller',
    })
  })

  test('a repeat prepare of the same head returns the same prepared job and abandons nothing', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    const first = await ready(service().prepare({ cwd: root }))
    const again = await ready(service().prepare({ cwd: root }))
    expect(again).toMatchObject({ jobId: first.jobId, reused: true, round: 1, jobDir: first.jobDir })
    expect(again.prompt).toBe(first.prompt)
    expect(again.summary).toBe(first.summary)
    expect((await jobRow(first.jobId)).state).toBe('prepared')
    expect(existsSync(first.jobDir)).toBe(true)
    expect(existsSync(first.worktree)).toBe(true)
    expect(
      Number(
        (await pool.query(`select count(*) from "${db.schema}".review_jobs where thread = $1`, [first.thread])).rows[0]
          .count,
      ),
    ).toBe(1)
  })

  test('prepare writes the prompt to a file in the job dir and leads its output with it', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(5))
    const out = await ready(service().prepare({ cwd: root }))
    expect(out.promptFile).toBe(join(out.jobDir, 'prompt.txt'))
    expect(readFileSync(out.promptFile as string, 'utf8')).toBe(`${out.prompt}\n`)
    expect(out.summary).toMatch(/^\w+ review, round 1: 1 file, \+3 -0; /)
    // a stdout cut after 400 bytes still holds the job id, the summary and where the prompt is
    const head = JSON.stringify(out).slice(0, 400)
    expect(head).toContain(out.jobId)
    expect(head).toContain('"summary"')
    expect(head).toContain('"promptFile"')
  })

  test('a changed work tree is another request: the earlier prepared job is abandoned', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    const first = await ready(service().prepare({ cwd: root }))
    write(root, 'src/a.ts', lines(4))
    const second = await ready(service().prepare({ cwd: root }))
    expect(second.jobId).not.toBe(first.jobId)
    expect(second.reused).toBeUndefined()
    expect(second.thread).toBe(first.thread)
    expect(second.round).toBe(1)
    expect((await jobRow(first.jobId)).state).toBe('abandoned')
    await rejects(service().submit({ jobId: first.jobId, attempt: 1, reply: fakeReviewer(first.jobDir) }), /abandoned/)
  })

  test('another context or tier is another request', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    const first = await ready(service().prepare({ cwd: root, context: 'one' }))
    const second = await ready(service().prepare({ cwd: root, context: 'two' }))
    expect(second.jobId).not.toBe(first.jobId)
    const third = await ready(service().prepare({ cwd: root, context: 'two', min: 'deep' }))
    expect(third.jobId).not.toBe(second.jobId)
    expect(third.reused).toBeUndefined()
  })

  test('a..b with a base that moved past the merge base diffs from the merge base, as a...b', async () => {
    const root = repo({ 'src/a.ts': lines(2), 'src/m.ts': lines(2) })
    const fork = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', '-q', '-b', 'feature')
    const tip = commit(root, { 'src/a.ts': lines(5) }, 'feature change')
    git(root, 'checkout', '-q', 'master')
    const moved = commit(root, { 'src/m.ts': lines(7) }, 'master moved')
    git(root, 'checkout', '-q', 'feature')

    const out = await ready(service().prepare({ cwd: root, scope: `${moved}..${tip}` }))
    expect(out.base).toBe(fork)
    expect(out.diffBase).toBe(fork)
    expect(out.note).toContain('not an ancestor')
    expect(out.note).toContain(fork.slice(0, 12))
    expect(out.files).toEqual(['src/a.ts'])
    const threeDot = await ready(service().prepare({ cwd: root, scope: `${moved}...${tip}`, thread: 'three-dot' }))
    expect(readFileSync(join(out.jobDir, 'diff.patch'), 'utf8')).toBe(
      readFileSync(join(threeDot.jobDir, 'diff.patch'), 'utf8'),
    )
    expect(git(root, 'diff', '-M', `${fork}..${tip}`)).toBe(
      readFileSync(join(out.jobDir, 'diff.patch'), 'utf8').trimEnd(),
    )
    // an ancestor base is taken as given, with no note
    const plain = await ready(service().prepare({ cwd: root, scope: `${fork}..${tip}`, thread: 'plain' }))
    expect(plain.note).toBeUndefined()
  })

  test('a round whose head has landed on the base is no fix round: the diff starts at the base, not the landed head', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2), 'src/m.ts': lines(2) })
    const base0 = git(root, 'rev-parse', 'HEAD')
    const h1 = commit(root, { 'src/a.ts': lines(3) }, 'round one')
    const r1 = await ready(s.prepare({ cwd: root, scope: `${base0}..HEAD` }))
    expect(r1).toMatchObject({ round: 1, base: base0, head: h1 })
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
    // the round's head lands; master moves past it with an unrelated commit, then the change adds one commit
    const newBase = commit(root, { 'src/m.ts': lines(3) }, 'unrelated, master moved past the landed head')
    const tip = commit(root, { 'src/c.ts': lines(2) }, 'the new commit')
    const r2 = await ready(s.prepare({ cwd: root, scope: `${newBase}..HEAD`, thread: r1.thread }))
    expect(r2).toMatchObject({ round: 2, base: newBase, head: tip, diffBase: newBase })
    expect(r2.files).toEqual(['src/c.ts'])
    expect(readFileSync(join(r2.jobDir, 'diff.patch'), 'utf8')).not.toContain('src/m.ts')
  })

  test('scopes: a bad ref and pr with scope are refused', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    await rejects(service().prepare({ cwd: root, scope: 'nope' }), /not a commit/)
    await rejects(service().prepare({ cwd: root, scope: 'head', pr: 3 }), /omitted/)
    await rejects(service().prepare({ cwd: '/definitely/not/here' }), /does not exist/)
  })
})

describe('the job sweep and a broken REVIEW.md', () => {
  const sweeping = (sweepFiles: SweepFiles) =>
    createReviewService({
      pool,
      schema: db.schema,
      // its own state dir: the once-an-hour limit is per jobs root
      stateDir: realpathSync(tempDir('agw-rv4-sweep-')),
      git: gitRunner,
      sweepFiles,
    })
  const changed = () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    return root
  }

  test('a second prepare inside the hour reads no job directory', async () => {
    const reads: string[] = []
    const s = sweeping({
      readdir: async (dir) => {
        reads.push(dir)
        return []
      },
      stat: async () => ({ mtimeMs: Date.now() }),
      remove: async () => {},
    })
    const root = changed()
    await ready(s.prepare({ cwd: root }))
    await ready(s.prepare({ cwd: root }))
    expect(reads).toHaveLength(1)
  })

  test('prepare answers while a sweep still hangs', async () => {
    let started = false
    const hang = () => {
      started = true
      return new Promise<never>(() => {})
    }
    const s = sweeping({ readdir: hang, stat: hang, remove: hang })
    await ready(s.prepare({ cwd: changed() }))
    expect(started).toBe(true)
  })

  const disk = (remove: SweepFiles['remove']): SweepFiles => ({
    readdir: (dir) => readdir(dir, { withFileTypes: true }),
    stat: (path) => stat(path),
    remove,
  })

  for (const end of ['submit', 'cancel'] as const) {
    test(`${end} of a tree that cannot be parked answers while its delete hangs; the tree is already in the trash`, async () => {
      const removed: string[] = []
      const s = withReviewer(
        sweeping(
          disk((path) => {
            removed.push(path)
            return new Promise<never>(() => {})
          }),
        ),
      )
      const job = await ready(s.prepare({ cwd: changed() }))
      rmSync(join(job.worktree, '.git/objects/info/alternates'))
      if (end === 'submit') await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      else await s.cancel({ jobId: job.jobId })
      expect(existsSync(job.worktree)).toBe(false)
      expect(removed).toHaveLength(1)
      expect(removed[0]).toContain(`${sep}review-trash${sep}`)
      expect(existsSync(join(removed[0] as string, 'src/a.ts'))).toBe(true)
    })
  }

  test('an entry left in review-trash is gone after the next sweep', async () => {
    const own = realpathSync(tempDir('agw-rv4-trash-'))
    const left = join(own, 'review-trash', 'left-by-a-restart')
    mkdirSync(left, { recursive: true })
    writeFileSync(join(left, 'a.ts'), 'a')
    const s = createReviewService({ pool, schema: db.schema, stateDir: own, git: gitRunner })
    await ready(s.prepare({ cwd: changed() }))
    for (let i = 0; i < 200 && existsSync(left); i++) await Bun.sleep(10)
    expect(existsSync(left)).toBe(false)
  })

  test('a REVIEW.md with broken YAML: the answer names it in its note', async () => {
    const root = repo({ 'REVIEW.md': '---\nsensitive: [core/**\n---\n', 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    const first = await ready(service().prepare({ cwd: root }))
    expect(first.note).toContain('REVIEW.md frontmatter ignored')
    const again = await ready(service().prepare({ cwd: root }))
    expect(again).toMatchObject({ reused: true, note: first.note })
  })

  test('the same request on a prepared job of over 23 h gets a new job, also when no sweep has run since', async () => {
    const s = service()
    const root = changed()
    const first = await ready(s.prepare({ cwd: root }))
    const old = new Date(Date.now() - 23.5 * 3_600_000)
    utimesSync(first.jobDir, old, old)
    const again = await ready(s.prepare({ cwd: root }))
    expect(again.jobId).not.toBe(first.jobId)
    expect(again.reused).toBeUndefined()
  })
})

describe('the parked checkouts', () => {
  const pooled = (now?: () => Date) => {
    const own = realpathSync(tempDir('agw-rv4-pool-'))
    repos.push(own)
    const s = withReviewer(
      createReviewService({ pool, schema: db.schema, stateDir: own, git: gitRunner, ...(now ? { now } : {}) }),
    )
    const parked = () => {
      const dir = join(own, 'review-parked')
      if (!existsSync(dir)) return []
      return readdirSync(dir).flatMap((store) => readdirSync(join(dir, store)).map((name) => join(dir, store, name)))
    }
    return { s, own, parked }
  }
  /** Every path outside .git with its content or link target. */
  const treeOf = (root: string) =>
    Object.fromEntries(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .map((e) => join(e.parentPath, e.name))
        .filter((path) => relative(root, path).split(sep)[0] !== '.git')
        .toSorted()
        .map((path) => {
          const s = lstatSync(path)
          const what = s.isSymbolicLink() ? `-> ${readlinkSync(path)}` : s.isFile() ? readFileSync(path, 'utf8') : 'dir'
          return [relative(root, path), what]
        }),
    )
  const project = () => {
    const root = repo({ '.gitignore': 'out/\n', 'src/a.ts': lines(2), 'src/b.ts': lines(2), 'src/c.ts': lines(2) })
    symlinkSync('/etc', join(root, 'escapes'))
    symlinkSync('src/a.ts', join(root, 'stays'))
    commit(root, { 'src/a.ts': lines(3) })
    return root
  }
  const next = (root: string, n: number) => commit(root, { 'src/a.ts': lines(n) })
  const inode = (path: string) => lstatSync(path).ino

  test('a second review takes the tree of the first, whatever was left in it, and it equals a fresh clone at its head', async () => {
    const root = project()
    const { s, parked } = pooled()
    const first = await ready(s.prepare({ cwd: root, scope: 'head' }))
    const tree = inode(first.worktree)
    await s.submit({ jobId: first.jobId, attempt: 1, reply: fakeReviewer(first.jobDir) })
    expect(existsSync(first.worktree)).toBe(false)
    const [left] = parked()
    if (!left) throw new Error('nothing parked')
    writeFileSync(join(left, 'src/b.ts'), 'changed\n')
    rmSync(join(left, 'src/c.ts'))
    writeFileSync(join(left, 'src/untracked.ts'), 'left\n')
    write(left, 'out/ignored.ts', 'left\n')
    symlinkSync('/usr', join(left, 'src/link'))
    git(left, 'config', 'core.excludesFile', '/nowhere')
    writeFileSync(join(left, '.git/info/exclude'), 'src/untracked.ts\n')

    const head = next(root, 5)
    const second = await ready(s.prepare({ cwd: root, scope: 'head' }))
    expect(inode(second.worktree)).toBe(tree)
    expect(second.worktree).not.toBe(first.worktree)
    expect(parked()).toEqual([])
    expect(git(second.worktree, 'rev-parse', 'HEAD')).toBe(head)
    const cold = await ready(pooled().s.prepare({ cwd: root, scope: 'head' }))
    expect(treeOf(second.worktree)).toEqual(treeOf(cold.worktree))
    expect(treeOf(second.worktree)).toMatchObject({ stays: '-> src/a.ts', 'src/a.ts': lines(5) })
    expect(existsSync(join(second.worktree, 'escapes'))).toBe(false)
    const config = (dir: string) => readFileSync(join(dir, '.git/config'), 'utf8')
    expect(config(second.worktree)).toBe(config(cold.worktree))
  })

  test('two prepares at once never share a tree; a cancelled one is parked too', async () => {
    const root = project()
    const { s, parked } = pooled()
    const first = await ready(s.prepare({ cwd: root, scope: 'head' }))
    await s.cancel({ jobId: first.jobId })
    expect(existsSync(first.worktree)).toBe(false)
    expect(parked()).toHaveLength(1)
    const both = await Promise.all(['x', 'y'].map((thread) => ready(s.prepare({ cwd: root, scope: 'head', thread }))))
    const [x, y] = both.map((job) => job.worktree) as [string, string]
    expect(x).not.toBe(y)
    expect(inode(x)).not.toBe(inode(y))
    expect(treeOf(x)).toEqual(treeOf(y))
    expect(parked()).toEqual([])
  })

  test('a parked tree whose switch fails, or whose .gitattributes differ, leads to a clone', async () => {
    const root = project()
    const { s, parked } = pooled()
    const again = async (spoil: (left: string) => void) => {
      const job = await ready(s.prepare({ cwd: root, scope: 'head', thread: crypto.randomUUID() }))
      await s.cancel({ jobId: job.jobId })
      const [left] = parked()
      if (!left) throw new Error('nothing parked')
      spoil(left)
      // Not the inode: Linux hands a freed one to the clone.
      const warned = spyOn(console, 'warn')
      const after = await ready(s.prepare({ cwd: root, scope: 'head', thread: crypto.randomUUID() }))
      const cloned = warned.mock.calls.filter(([line]) => String(line).includes('was not reused, cloning'))
      warned.mockRestore()
      expect(cloned).toHaveLength(1)
      expect(git(after.worktree, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'))
      expect(readFileSync(join(after.worktree, 'src/b.ts'), 'utf8').replaceAll('\r\n', '\n')).toBe(lines(2))
      expect(parked()).toEqual([])
      expect(existsSync(join(after.jobDir, 'fresh'))).toBe(false)
      return after
    }
    await again((left) => writeFileSync(join(left, '.git/index'), 'no index'))
    await again((left) => rmSync(join(left, '.git'), { recursive: true }))
    const eol = await again(() => void commit(root, { '.gitattributes': '*.ts eol=crlf\n' }))
    expect(readFileSync(join(eol.worktree, 'src/c.ts'), 'utf8')).toContain('\r\n')
  })

  test('at most three trees stay parked per repository, the newest; the sweep takes one parked over 24 h ago', async () => {
    const root = project()
    let now = Date.now()
    const { s, parked } = pooled(() => new Date(now))
    const jobs = await Promise.all(
      ['a', 'b', 'c', 'd'].map((thread) => ready(s.prepare({ cwd: root, scope: 'head', thread }))),
    )
    const trees = jobs.map((job) => inode(job.worktree))
    for (const job of jobs) {
      now += 1000
      await s.cancel({ jobId: job.jobId })
    }
    expect(parked().map(inode).toSorted()).toEqual(trees.slice(1).toSorted())
    now += 25 * 3_600_000
    const other = repo({ 'src/a.ts': lines(2) })
    write(other, 'src/a.ts', lines(3))
    await ready(s.prepare({ cwd: other }))
    for (let i = 0; i < 200 && parked().length > 0; i++) await Bun.sleep(10)
    expect(parked()).toEqual([])
  })

  test('the clone of a branch review is never parked', async () => {
    const root = project()
    const origin = realpathSync(tempDir('agw-rv4-origin-'))
    repos.push(origin)
    git(origin, 'init', '-q', '--bare', '-b', 'master')
    git(root, 'remote', 'add', 'origin', origin)
    git(root, 'push', '-q', 'origin', 'master')
    git(root, 'switch', '-q', '-c', 'topic')
    next(root, 6)
    git(root, 'push', '-q', 'origin', 'topic')
    const { s, parked } = pooled()
    const job = await ready(s.prepare({ cwd: root, branch: 'topic' }))
    expect(job.worktree).toContain(`${sep}review-clones${sep}`)
    await s.cancel({ jobId: job.jobId })
    expect(existsSync(job.worktree)).toBe(false)
    expect(parked()).toEqual([])
  })
})

describe('submit', () => {
  const s = service()
  let root: string
  beforeAll(() => {
    root = repo({ 'REVIEW.md': REVIEW_MD, 'src/a.ts': lines(2), 'src/b.ts': lines(2) })
  })
  let n = 0
  const prepareChange = async () => {
    write(root, 'src/a.ts', lines(3 + ++n))
    write(root, 'src/b.ts', lines(4))
    return ready(s.prepare({ cwd: root, thread: `submit-${crypto.randomUUID()}` }))
  }

  test('an echoed path that stat.txt does not resolve is ignored: a stray word, stat.txt itself and a bare suffix', async () => {
    const job = await prepareChange()
    const reply = fakeReviewer(job.jobDir, [], {
      files: ['src/a.ts', 'src/b.ts', 'src/zzz.ts', 'stat.txt', 'ts', 'the file'],
    })
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply })
    expect(out.outcome).toBe('clean')
    expect(out.unreviewed).toBeUndefined()
    expect((await jobRow(job.jobId)).state).toBe('submitted')
  })

  test('an echoed path with a leading ./ or / resolves, and so does a bare suffix that ends one stat.txt path', async () => {
    const job = await prepareChange()
    const reply = fakeReviewer(
      job.jobDir,
      [
        { tag: 'nit', file: '/src/a.ts', message: 'x' },
        { tag: 'important', file: 'a.ts', message: 'y' },
      ],
      {
        files: ['/src/a.ts', 'b.ts'],
      },
    )
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply })
    expect(out.unreviewed).toBeUndefined()
    expect(out.findings.map((f) => f.file)).toEqual(['src/a.ts', 'src/a.ts'])
  })

  test('a list with only unknown paths is refused and nothing is written', async () => {
    const job = await prepareChange()
    const reply = fakeReviewer(job.jobDir, [], { files: ['src/zzz.ts', 'stat.txt'] })
    await rejects(
      s.submit({ jobId: job.jobId, attempt: 1, reply }),
      /echoes none of the files in stat\.txt.*missing: src\/a\.ts, src\/b\.ts/,
    )
    expect((await jobRow(job.jobId)).state).toBe('prepared')
    expect(await findingRows(job.thread)).toEqual([])
    expect(existsSync(job.worktree)).toBe(true)
  })

  test('the cut after twenty names still holds on the missing list', async () => {
    const files = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`src/f${i}.ts`, lines(2)]))
    const r = repo(files)
    for (const path of Object.keys(files)) write(r, path, lines(3))
    const job = await ready(s.prepare({ cwd: r, thread: `cut-${crypto.randomUUID()}` }))
    await rejects(
      s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir, [], { files: ['zzz.ts'] }) }),
      /missing: .* \(\+2 more\)/,
    )
  })

  test('README.md resolves to the top-level file when packages/x/README.md is in stat.txt too', async () => {
    const r = repo({ 'README.md': 'a\n', 'packages/x/README.md': 'a\n', 'src/a.ts': lines(2) })
    write(r, 'README.md', 'b\n')
    write(r, 'packages/x/README.md', 'b\n')
    write(r, 'src/a.ts', lines(3))
    const job = await ready(s.prepare({ cwd: r, thread: `readme-${crypto.randomUUID()}` }))
    const out = await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reply: fakeReviewer(job.jobDir, [], { files: ['README.md'] }),
    })
    expect(out.unreviewed).toEqual(['packages/x/README.md', 'src/a.ts'])
  })

  test('dispose: an id of an earlier round goes through a prepared job; an unknown id names what comes first', async () => {
    const r = repo({ 'src/a.ts': lines(2) })
    write(r, 'src/a.ts', lines(3))
    const thread = `dispose-${crypto.randomUUID()}`
    const r1 = await ready(s.prepare({ cwd: r, thread }))
    const t = r1.thread
    await s.submit({
      jobId: r1.jobId,
      attempt: 1,
      reply: fakeReviewer(r1.jobDir, [{ tag: 'important', file: 'src/a.ts', message: 'x' }]),
    })
    write(r, 'src/a.ts', lines(4))
    const r2 = await ready(s.prepare({ cwd: r, thread }))
    await rejects(s.dispose({ jobId: r2.jobId, findingId: `${t}-99`, disposition: 'fixed' }), /agw review submit/)
    await rejects(
      s.dispose({ jobId: r1.jobId, findingId: `${t}-99`, disposition: 'fixed' }),
      new RegExp(`is not in the thread of job .* open findings of the thread: ${t}-1`),
    )
    expect(await s.dispose({ jobId: r2.jobId, findingId: `${t}-1`, disposition: 'fixed' })).toMatchObject({
      id: `${t}-1`,
      disposition: 'fixed',
    })
  })

  test('a reply that leaves stat.txt files out is accepted: they are recorded as unreviewed', async () => {
    const job = await prepareChange()
    const reply = fakeReviewer(job.jobDir, [{ tag: 'nit', file: 'src/a.ts', message: 'x' }], { files: ['src/a.ts'] })
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply })
    expect(out).toMatchObject({ outcome: 'clean', unreviewed: ['src/b.ts'] })
    expect(out.summary).toBe('1 nit. 1 file unreviewed (the next prepare on the thread reads it).')
    const row = await jobRow(job.jobId)
    expect(row.state).toBe('submitted')
    expect(row.output.unreviewed).toEqual(['src/b.ts'])
    expect((await s.status({ jobId: job.jobId })).job?.output?.unreviewed).toEqual(['src/b.ts'])
    // the same attempt again is the stored output
    expect(await s.submit({ jobId: job.jobId, attempt: 1, reply: 'anything' })).toEqual(out)
  })

  test('a reply that echoes none of the text files is no review and is refused', async () => {
    const job = await prepareChange()
    await rejects(
      s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir, [], { files: [] }) }),
      /echoes none of the files in stat\.txt.*missing: src\/a\.ts, src\/b\.ts/,
    )
    expect((await jobRow(job.jobId)).state).toBe('prepared')
  })

  test('a binary file of the range may be listed in the reply or left out; a text file may not', async () => {
    const job = async () => {
      write(root, 'src/a.ts', lines(3 + ++n))
      writeFileSync(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
      return ready(s.prepare({ cwd: root, thread: `binary-${crypto.randomUUID()}` }))
    }
    const first = await job()
    expect(first.files).toContain('logo.png')
    const listed = fakeReviewer(first.jobDir)
    expect(JSON.parse(listed.slice(listed.indexOf('{'), listed.lastIndexOf('}') + 1)).files).toContain('logo.png')
    await s.submit({ jobId: first.jobId, attempt: 1, reply: listed })

    const second = await job()
    const left = fakeReviewer(second.jobDir, [], { files: (second.files ?? []).filter((f) => f !== 'logo.png') })
    expect(await s.submit({ jobId: second.jobId, attempt: 1, reply: left })).toMatchObject({ outcome: 'clean' })

    const third = await job()
    const text = fakeReviewer(third.jobDir, [], { files: ['logo.png'] })
    await rejects(s.submit({ jobId: third.jobId, attempt: 1, reply: text }), /missing: src\/a\.ts/)
  })

  test('a deleted file is listed in deleted.txt, not stat.txt: the reply may list it or leave it out, never unreviewed', async () => {
    const del = async () => {
      write(root, 'src/a.ts', lines(3 + ++n))
      write(root, `gone/${n}.ts`, lines(2))
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'add gone')
      git(root, 'rm', '-q', `gone/${n}.ts`)
      return ready(s.prepare({ cwd: root, thread: `deleted-${crypto.randomUUID()}` }))
    }
    const first = await del()
    const gone = `gone/${n}.ts`
    expect(first.files).toContain(gone)
    expect(readFileSync(join(first.jobDir, 'stat.txt'), 'utf8')).not.toContain(gone)
    expect(readFileSync(join(first.jobDir, 'deleted.txt'), 'utf8')).toContain(gone)
    const left = await s.submit({ jobId: first.jobId, attempt: 1, reply: fakeReviewer(first.jobDir) })
    expect(left.unreviewed).toBeUndefined()

    const second = await del()
    const listed = fakeReviewer(second.jobDir, [], { files: second.files ?? [] })
    expect((await s.submit({ jobId: second.jobId, attempt: 1, reply: listed })).unreviewed).toBeUndefined()
  })

  test('code computes summary, outcome and tier; nits capped by REVIEW.md; same attempt idempotent, another refused', async () => {
    const job = await prepareChange()
    const reply = fakeReviewer(job.jobDir, [
      { tag: 'important', file: 'src/a.ts', message: 'off by one' },
      { tag: 'nit', file: 'src/a.ts', message: 'nit one' },
      { tag: 'nit', file: 'src/b.ts', message: 'nit two' },
      { tag: 'nit', file: 'src/b.ts', message: 'nit three' },
    ])
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply })
    expect(out).toMatchObject({
      schemaVersion: 4,
      jobId: job.jobId,
      tier: job.tier, // the reply said deep
      outcome: 'actionable',
      summary: '1 important, 1 nit.',
      dropped: { repeats: 0, nits: 2 },
      intent: 'does what was asked',
      stepBack: null,
    })
    expect(out.findings.map((f) => f.id)).toEqual([`${job.thread}-1`, `${job.thread}-2`])
    expect(existsSync(job.worktree)).toBe(false) // the tree goes on submit
    expect(await s.submit({ jobId: job.jobId, attempt: 1, reply: 'anything' })).toEqual(out)
    await rejects(s.submit({ jobId: job.jobId, attempt: 2, reply }), /already submitted by attempt 1/)
    const row = await jobRow(job.jobId)
    expect(row).toMatchObject({ state: 'submitted', attempt: 1 })
    expect((await findingRows(job.thread)).length).toBe(2)
  })

  test.each([0, 1])('nits %i: a security and a domain nit are kept past the cap and do not count', async (nits) => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2), 'REVIEW.md': `---\nnits: ${nits}\n---\n` })
    write(root, 'src/a.ts', lines(4))
    const job = await ready(s.prepare({ cwd: root }))
    const reply = fakeReviewer(job.jobDir, [
      { tag: 'nit', class: 'security', file: 'src/a.ts', message: 'secret in a log' },
      { tag: 'nit', class: 'domain', file: 'src/a.ts', message: 'breaks a written rule' },
      { tag: 'nit', file: 'src/a.ts', message: 'first bug nit' },
      { tag: 'nit', file: 'src/a.ts', message: 'second bug nit' },
    ])
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply })
    expect(out.findings.map((f) => f.message)).toEqual(
      ['secret in a log', 'breaks a written rule', 'first bug nit'].slice(0, 2 + nits),
    )
    expect(out).toMatchObject({ outcome: 'clean', dropped: { repeats: 0, nits: 2 - nits } })
  })

  test('a clean reply is clean; a malformed one is refused; an unknown job is refused', async () => {
    const job = await prepareChange()
    await rejects(s.submit({ jobId: job.jobId, attempt: 1, reply: 'no json here' }), /no JSON object/)
    await rejects(s.submit({ jobId: job.jobId, attempt: 1, reply: '{"files": "nope"}' }), /reviewer schema/)
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
    expect(out).toMatchObject({ outcome: 'clean', summary: 'Nothing needs fixing.', findings: [] })
    await rejects(s.submit({ jobId: 'rv_unknown', attempt: 1, reply: '{}' }), /unknown job/)
  })
})

describe('convergence over rounds', () => {
  test('round 2 diffs since round 1, carries dispositions, drops repeats, keeps stillOpen ids; round 4 needs a human', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', `${lines(2)}export const roundOne = 1\n`)
    const r1 = await ready(s.prepare({ cwd: root }))
    const t = r1.thread
    const out1 = await s.submit({
      jobId: r1.jobId,
      attempt: 1,
      reply: fakeReviewer(r1.jobDir, [
        { tag: 'important', file: 'src/a.ts', message: 'Round one leaks a handle.' },
        { tag: 'important', file: 'src/a.ts', message: 'Round one drops an error' },
      ]),
    })
    expect(out1.findings.map((f) => f.id)).toEqual([`${t}-1`, `${t}-2`])
    expect(
      await s.dispose({ jobId: r1.jobId, findingId: `${t}-1`, disposition: 'wrong', reason: 'unreachable' }),
    ).toMatchObject({ id: `${t}-1`, disposition: 'wrong', reason: 'unreachable' })
    // idempotent
    expect(
      await s.dispose({ jobId: r1.jobId, findingId: `${t}-1`, disposition: 'wrong', reason: 'unreachable' }),
    ).toMatchObject({ disposition: 'wrong' })

    write(root, 'src/a.ts', `${lines(2)}export const roundOne = 1\nexport const roundTwo = 2\n`)
    const r2 = await ready(s.prepare({ cwd: root }))
    expect(r2).toMatchObject({ thread: t, round: 2, diffBase: r1.head, base: r1.base })
    const patch = readFileSync(join(r2.jobDir, 'diff.patch'), 'utf8')
    expect(patch).toContain('+export const roundTwo = 2')
    expect(patch).not.toContain('+export const roundOne = 1')
    const prior = JSON.parse(readFileSync(join(r2.jobDir, 'prior.json'), 'utf8'))
    expect(prior.map((p: { id: string; state: string }) => [p.id, p.state]).sort()).toEqual([
      [`${t}-1`, 'wrong'],
      [`${t}-2`, 'open'],
    ])
    const out2 = await s.submit({
      jobId: r2.jobId,
      attempt: 1,
      reply: fakeReviewer(r2.jobDir, [
        { tag: 'important', file: 'src/a.ts', message: 'round ONE leaks a handle' }, // a repeat
        { tag: 'important', file: 'src/a.ts', message: 'still drops it', id: `${t}-2`, stillOpen: true },
        { tag: 'important', file: 'src/a.ts', message: 'Round two overflows' },
      ]),
    })
    expect(out2.findings.map((f) => [f.id, f.stillOpen ?? false])).toEqual([
      [`${t}-2`, true],
      [`${t}-3`, false],
    ])
    expect(out2).toMatchObject({ round: 2, outcome: 'actionable', dropped: { repeats: 1, nits: 0 } })
    const rows = await findingRows(t)
    expect(rows.map((r) => [r.id, r.last_job_id])).toEqual([
      [`${t}-1`, r1.jobId],
      [`${t}-2`, r2.jobId],
      [`${t}-3`, r2.jobId],
    ])

    write(root, 'src/a.ts', `${lines(2)}export const roundOne = 1\nexport const roundTwo = 3\n`)
    const r3 = await ready(s.prepare({ cwd: root }))
    expect(r3).toMatchObject({ round: 3, diffBase: r2.head })
    const out3: ReviewOutputV4Value = await s.submit({
      jobId: r3.jobId,
      attempt: 1,
      reply: fakeReviewer(r3.jobDir, [{ tag: 'important', file: 'src/a.ts', message: 'Round three races' }]),
    })
    expect(out3.outcome).toBe('needs-human')
    expect(out3.stepBack).toMatch(/approach/)

    write(root, 'src/a.ts', `${lines(2)}export const roundFour = 4\n`)
    const r4 = await s.prepare({ cwd: root })
    expect(r4).toMatchObject({ status: 'needs-human', thread: t, round: 4 })
    expect(r4.reason).toMatch(/3 rounds on thread/)
    expect(r4.jobId).toBeUndefined()
    const status = await s.status({ jobId: r3.jobId })
    expect(status.job).toMatchObject({ state: 'submitted', round: 3, outcome: 'needs-human' })
    expect(status.findings?.map((f) => [f.id, f.disposition])).toEqual([
      [`${t}-1`, 'wrong'],
      [`${t}-2`, 'open'],
      [`${t}-3`, 'open'],
      [`${t}-4`, 'open'],
    ])
    const recent = await s.status({ cwd: root })
    expect(recent.jobs?.[0]).toMatchObject({
      id: r3.jobId,
      state: 'submitted',
      round: 3,
      transport: 'in-session',
      openImportant: 3,
    })
    await rejects(s.dispose({ jobId: r1.jobId, findingId: 'other-1', disposition: 'fixed' }), /not in the thread/)
  })
})

describe('the round cap is for a fix loop', () => {
  test('clean rounds do not count: a fourth review on a thread that settled clean is prepared', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    let thread = ''
    for (const n of [1, 2, 3, 4]) {
      write(root, 'src/a.ts', `${lines(2)}export const round${n} = ${n}\n`)
      const r = await ready(s.prepare({ cwd: root }))
      expect(r.round).toBe(n)
      thread = r.thread
      const out = await s.submit({ jobId: r.jobId, attempt: 1, reply: fakeReviewer(r.jobDir, []) })
      expect(out.outcome).toBe('clean')
    }
    write(root, 'src/a.ts', `${lines(2)}export const round5 = 5\n`)
    expect(await s.prepare({ cwd: root })).toMatchObject({ status: 'ready', thread, round: 5 })
  })

  test('a clean round ends the loop: the cap counts only the rounds after it', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const run = async (n: number, findings: { tag: 'important'; file: string; message: string }[]) => {
      write(root, 'src/a.ts', `${lines(2)}export const round${n} = ${n}\n`)
      const r = await ready(s.prepare({ cwd: root }))
      const out = await s.submit({ jobId: r.jobId, attempt: 1, reply: fakeReviewer(r.jobDir, findings) })
      return out
    }
    const finding = (message: string) => [{ tag: 'important' as const, file: 'src/a.ts', message }]
    expect((await run(1, finding('First problem'))).outcome).toBe('actionable')
    expect((await run(2, finding('Second problem'))).outcome).toBe('actionable')
    expect((await run(3, [])).outcome).toBe('clean')
    expect((await run(4, finding('Third problem'))).outcome).toBe('actionable')
    expect((await run(5, finding('Fourth problem'))).outcome).toBe('actionable')
    expect((await run(6, finding('Fifth problem'))).outcome).toBe('needs-human')
    write(root, 'src/a.ts', `${lines(2)}export const round7 = 7\n`)
    expect(await s.prepare({ cwd: root })).toMatchObject({ status: 'needs-human' })
  })
})

describe('the verify round at the cap', () => {
  const stuck = async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const run = async (n: number, messages: string[]) => {
      write(root, 'src/a.ts', `${lines(2)}export const round${n} = ${n}\n`)
      const r = await ready(s.prepare({ cwd: root }))
      const reply = fakeReviewer(
        r.jobDir,
        messages.map((message) => ({ tag: 'important' as const, file: 'src/a.ts', message })),
      )
      return { job: r, out: await s.submit({ jobId: r.jobId, attempt: 1, reply }) }
    }
    const fix = async (jobId: string, findingId: string) => s.dispose({ jobId, findingId, disposition: 'fixed' })
    for (const n of [1, 2]) {
      const { job, out } = await run(n, [`Problem ${n}`])
      await fix(job.jobId, out.findings[0]!.id)
    }
    const third = await run(3, ['Problem 3'])
    expect(third.out.outcome).toBe('needs-human')
    return { s, root, run, fix, third }
  }

  test('a fixed last finding gets one round that reads only the fix, and a clean one covers the range', async () => {
    const { s, root, run, fix, third } = await stuck()
    write(root, 'src/a.ts', `${lines(2)}export const round4 = 4\n`)
    expect(await s.prepare({ cwd: root })).toMatchObject({ status: 'needs-human', round: 4 })
    await fix(third.job.jobId, third.out.findings[0]!.id)

    const { job, out } = await run(4, [])
    expect(job).toMatchObject({ round: 4, thread: third.job.thread, diffBase: third.job.head })
    expect(out.outcome).toBe('clean')
  })

  test('on commits, the range is covered after the verify round and not before', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    const thread = 'verify-range'
    let last = { jobId: '', findingId: '' }
    for (const n of [1, 2, 3, 4]) {
      if (last.findingId) await s.dispose({ ...last, disposition: 'fixed' })
      commit(root, { 'src/a.ts': `${lines(2)}export const round${n} = ${n}\n` }, `round ${n}`)
      const range = { cwd: root, range: `${start}..HEAD` }
      expect((await s.covered(range)).covered).toBe(false)
      const r = await ready(s.prepare({ cwd: root, scope: start, thread }))
      const findings = n < 4 ? [{ tag: 'important' as const, file: 'src/a.ts', message: `Problem ${n}` }] : []
      const out = await s.submit({ jobId: r.jobId, attempt: 1, reply: fakeReviewer(r.jobDir, findings) })
      last = { jobId: r.jobId, findingId: out.findings[0]?.id ?? '' }
    }
    expect((await s.covered({ cwd: root, range: `${start}..HEAD` })).covered).toBe(true)
  })

  test('an important finding in the verify round ends the thread', async () => {
    const { s, root, run, fix, third } = await stuck()
    await fix(third.job.jobId, third.out.findings[0]!.id)
    const { job, out } = await run(4, ['Problem 4'])
    expect(out.outcome).toBe('needs-human')
    expect(out.stepBack).toMatch(/verify round did not hold/)
    await fix(job.jobId, out.findings[0]!.id)
    write(root, 'src/a.ts', `${lines(2)}export const round5 = 5\n`)
    const r = await s.prepare({ cwd: root })
    expect(r).toMatchObject({ status: 'needs-human' })
    expect(r.reason).toMatch(/4 rounds on thread/)
  })

  test('a finding answered without a fix gets no verify round', async () => {
    const { s, root, third } = await stuck()
    await s.dispose({
      jobId: third.job.jobId,
      findingId: third.out.findings[0]!.id,
      disposition: 'wrong',
      reason: 'no',
    })
    write(root, 'src/a.ts', `${lines(2)}export const round4 = 4\n`)
    expect(await s.prepare({ cwd: root })).toMatchObject({ status: 'needs-human' })
  })
})

describe('convergence by disposition', () => {
  const round1 = async (s: ReturnType<typeof service>, root: string, message: string) => {
    write(root, 'src/a.ts', `${lines(2)}export const roundOne = 1\n`)
    const r1 = await ready(s.prepare({ cwd: root }))
    await s.submit({
      jobId: r1.jobId,
      attempt: 1,
      reply: fakeReviewer(r1.jobDir, [{ tag: 'important', file: 'src/a.ts', message }]),
    })
    return r1
  }
  const round2 = async (
    s: ReturnType<typeof service>,
    root: string,
    finding: { message: string; id?: string; stillOpen?: boolean },
  ) => {
    write(root, 'src/a.ts', `${lines(2)}export const roundOne = 1\nexport const roundTwo = 2\n`)
    const r2 = await ready(s.prepare({ cwd: root }))
    const out = await s.submit({
      jobId: r2.jobId,
      attempt: 1,
      reply: fakeReviewer(r2.jobDir, [{ tag: 'important', file: 'src/a.ts', ...finding }]),
    })
    return { r2, out }
  }

  test('a fixed finding that comes back is reopened under its id and keeps the outcome actionable', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const r1 = await round1(s, root, 'Leaks a handle.')
    const t = r1.thread
    await s.dispose({ jobId: r1.jobId, findingId: `${t}-1`, disposition: 'fixed' })
    const { r2, out } = await round2(s, root, { message: 'leaks a handle' })
    expect(out.findings.map((f) => [f.id, f.stillOpen ?? false])).toEqual([[`${t}-1`, true]])
    expect(out).toMatchObject({ outcome: 'actionable', dropped: { repeats: 0 } })
    const rows = await findingRows(t)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ disposition: 'open', last_job_id: r2.jobId, disposed_at: null })
  })

  test('a settled finding re-reported with stillOpen is dropped as a repeat', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const r1 = await round1(s, root, 'Leaks a handle.')
    const t = r1.thread
    await s.dispose({ jobId: r1.jobId, findingId: `${t}-1`, disposition: 'wrong', reason: 'unreachable' })
    const { out } = await round2(s, root, { message: 'It still leaks', id: `${t}-1`, stillOpen: true })
    expect(out.findings).toEqual([])
    expect(out).toMatchObject({ outcome: 'clean', dropped: { repeats: 1 } })
    expect((await findingRows(t))[0]).toMatchObject({ disposition: 'wrong' })
  })

  test('an open finding re-reported without stillOpen is kept under its id', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    const r1 = await round1(s, root, 'Leaks a handle.')
    const t = r1.thread
    const { r2, out } = await round2(s, root, { message: 'Leaks a handle' })
    expect(out.findings.map((f) => [f.id, f.stillOpen ?? false])).toEqual([[`${t}-1`, true]])
    expect(out.outcome).toBe('actionable')
    expect((await findingRows(t))[0]).toMatchObject({ disposition: 'open', last_job_id: r2.jobId })
  })

  test('routing reads REVIEW.md at the thread base, not at the previous head', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'REVIEW.md', "---\nnone: ['**']\n---\n")
    const r1 = await ready(s.prepare({ cwd: root }))
    expect(r1.tier).not.toBe('none')
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir, []) })
    write(root, 'src/a.ts', `${lines(2)}export const roundTwo = 2\n`)
    const r2 = await ready(s.prepare({ cwd: root }))
    expect(r2).toMatchObject({ round: 2, diffBase: r1.head })
    expect(r2.tier).not.toBe('none')
  })
})

describe("prior findings are this thread's only", () => {
  test("another thread's open finding on a touched file is neither prior nor this thread's finding", async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', `${lines(2)}export const other = 1\n`)
    const other = await ready(s.prepare({ cwd: root, thread: 'other-thread' }))
    const otherOut = await s.submit({
      jobId: other.jobId,
      attempt: 1,
      reply: fakeReviewer(other.jobDir, [
        { tag: 'important', file: 'src/a.ts', message: 'Other thread leaks a handle.' },
      ]),
    })
    const otherId = otherOut.findings[0]?.id
    write(root, 'src/a.ts', `${lines(2)}export const other = 1\nexport const mine = 2\n`)
    const mine = await ready(s.prepare({ cwd: root, thread: 'this-thread' }))
    expect(mine).toMatchObject({ round: 1 })
    expect(JSON.parse(readFileSync(join(mine.jobDir, 'prior.json'), 'utf8'))).toEqual([])
    const out = await s.submit({
      jobId: mine.jobId,
      attempt: 1,
      reply: fakeReviewer(mine.jobDir, [
        { tag: 'important', file: 'src/a.ts', message: 'Other thread leaks a handle.', id: otherId, stillOpen: true },
      ]),
    })
    expect(out.findings.map((f) => [f.id, f.stillOpen ?? false])).toEqual([[`${mine.thread}-1`, false]])
    expect((await findingRows(other.thread)).map((r) => r.id)).toEqual([otherId])
  })
})

describe('covered', () => {
  test('snapshot then same-tree commit is covered; later commits are not; none needs nothing; a range job covers its commits; light does not cover deep', async () => {
    const s = service()
    const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    write(root, 'src/a.ts', lines(3))
    const snap = await ready(s.prepare({ cwd: root }))
    await s.submit({ jobId: snap.jobId, attempt: 1, reply: fakeReviewer(snap.jobDir) })
    const c1 = commit(root, {}, 'commit the reviewed tree')
    expect((await s.covered({ cwd: root, range: `${start}..HEAD` })).covered).toBe(true)

    const c2 = commit(root, { 'src/b.ts': lines(2) }, 'unreviewed')
    const c3 = commit(root, { 'docs/x.md': '# plan\n' }, 'docs only')
    const after = await s.covered({ cwd: root, range: `${start}..HEAD` })
    expect(after).toMatchObject({ covered: false, uncovered: [c2] })
    expect(after.commits.map((c) => [c.sha, c.coveredBy])).toEqual([
      [c1, snap.jobId],
      [c2, null],
      [c3, null],
    ])
    expect(after.commits[2]).toMatchObject({ required: 'none', subject: 'docs only' })

    const d1 = commit(root, { 'src/c.ts': lines(2) })
    const d2 = commit(root, { 'src/d.ts': lines(2) })
    const range = await ready(s.prepare({ cwd: root, scope: `${c3}..${d2}`, min: 'deep' }))
    await s.submit({ jobId: range.jobId, attempt: 1, reply: fakeReviewer(range.jobDir) })
    const ranged = await s.covered({ cwd: root, range: `${c3}..${d2}` })
    expect(ranged.covered).toBe(true)
    expect(ranged.commits.map((c) => [c.sha, c.coveredBy])).toEqual([
      [d1, range.jobId],
      [d2, range.jobId],
    ])

    // e1 alone routes deep (> 800 lines), e2 takes them out again: a job on the net change is light
    const e1 = commit(root, { 'src/big.ts': lines(900) })
    git(root, 'rm', '-q', 'src/big.ts')
    const e2 = commit(root, { 'src/e.ts': lines(2) })
    const light = await ready(s.prepare({ cwd: root, scope: `${d2}..${e2}` }))
    expect(light.tier).toBe('light')
    await s.submit({ jobId: light.jobId, attempt: 1, reply: fakeReviewer(light.jobDir) })
    const deep = await s.covered({ cwd: root, range: `${d2}..${e2}` })
    expect(deep.commits.find((c) => c.sha === e1)).toMatchObject({ required: 'deep', coveredBy: null })
    expect(deep.covered).toBe(false)
  })

  test('a squash of a covered change plus tests-only commits is covered: the job head to the squash routes light', async () => {
    const s = service()
    const root = repo({ 'REVIEW.md': REVIEW_MD, 'src/a.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    write(root, 'src/a.ts', lines(3))
    const job = await ready(s.prepare({ cwd: root }))
    await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
    const squash = commit(root, { 'src/a.ts': lines(3), 'test/a.test.ts': lines(2) }, 'squash the branch')

    const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
    expect(out.commits[0]).toMatchObject({ sha: squash, required: 'light', coveredBy: job.jobId })
    expect(out.covered).toBe(true)
  })

  describe('open important findings', () => {
    const reviewed = async (findings: { tag: 'important' | 'nit'; file: string; message: string }[]) => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\nnits: 1\n---\n', 'src/a.ts': lines(2) })
      const start = git(root, 'rev-parse', 'HEAD')
      write(root, 'src/a.ts', lines(3))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir, findings) })
      const c1 = commit(root, {}, 'commit the reviewed tree')
      return { s, root, start, job, c1 }
    }

    test('an open important finding leaves the commit uncovered, naming the finding', async () => {
      const { s, root, start, job, c1 } = await reviewed([{ tag: 'important', file: 'src/a.ts', message: 'Leaks.' }])
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out).toMatchObject({ covered: false, uncovered: [c1] })
      expect(out.commits[0]).toMatchObject({
        coveredBy: null,
        reason: 'open-important',
        findings: [`${job.thread}-1`],
      })
    })

    test('a disposed important finding covers the commit again', async () => {
      const { s, root, start, job } = await reviewed([{ tag: 'important', file: 'src/a.ts', message: 'Leaks.' }])
      await s.dispose({ jobId: job.jobId, findingId: `${job.thread}-1`, disposition: 'wrong', reason: 'unreachable' })
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out.covered).toBe(true)
      expect(out.commits[0]).toMatchObject({ coveredBy: job.jobId })
      expect(out.commits[0]?.reason).toBeUndefined()
    })

    test('an open nit does not block coverage', async () => {
      const { s, root, start, job } = await reviewed([{ tag: 'nit', file: 'src/a.ts', message: 'Rename.' }])
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out.covered).toBe(true)
      expect(out.commits[0]).toMatchObject({ coveredBy: job.jobId })
    })
  })

  describe('a squash-merged, rebased change (patch-id)', () => {
    const body = lines(20)
    const edited = body.replace('line10 = 10', 'line10 = 100')
    // master moves under the reviewed change: a line added on top shifts every line number of a.ts
    const moved = (text: string) => `export const upstream = 1\n${text}`

    const reviewed = async (findings: { tag: 'important' | 'nit'; file: string; message: string }[] = []) => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': body })
      write(root, 'src/a.ts', edited)
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir, findings) })
      git(root, 'checkout', '-q', 'src/a.ts') // the work tree goes back; the change is replayed after master moved
      const upstream = commit(root, { 'src/a.ts': moved(body), 'src/other.ts': lines(2) }, 'unrelated')
      return { s, root, job, upstream }
    }

    test('the replayed change is covered by the job whose patch it equals', async () => {
      const { s, root, job, upstream } = await reviewed()
      const squash = commit(root, { 'src/a.ts': moved(edited) }, 'squash')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out.covered).toBe(true)
      expect(out.commits[0]).toMatchObject({ sha: squash, coveredBy: job.jobId })
    })

    test('a squash of a two-round thread of real commits is covered by the last round', async () => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': body })
      const start = git(root, 'rev-parse', 'HEAD')
      const roundTwo = edited.replace('line15 = 15', 'line15 = 150')
      git(root, 'checkout', '-q', '-b', 'feature')
      commit(root, { 'src/a.ts': edited }, 'round one')
      const r1 = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
      commit(root, { 'src/a.ts': roundTwo }, 'round two')
      const r2 = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      expect(r2).toMatchObject({ thread: r1.thread, round: 2, diffBase: r1.head })
      await s.submit({ jobId: r2.jobId, attempt: 1, reply: fakeReviewer(r2.jobDir) })
      git(root, 'checkout', '-q', '-b', 'landed', start)
      const upstream = commit(root, { 'src/a.ts': moved(body), 'src/other.ts': lines(2) }, 'unrelated')
      const squash = commit(root, { 'src/a.ts': moved(roundTwo) }, 'squash')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out.covered).toBe(true)
      expect(out.commits[0]).toMatchObject({ sha: squash, coveredBy: r2.jobId })
    })

    // master changes line8: two lines above the change, so inside its diff context, and git merges both without conflict
    const nearby = (text: string) => text.replace('line8 = 8', 'line8 = 80')

    test('a base that changes a context line of the change keeps a rebased commit and a squash covered', async () => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': body })
      const start = git(root, 'rev-parse', 'HEAD')
      git(root, 'checkout', '-q', '-b', 'feature')
      const original = commit(root, { 'src/a.ts': edited }, 'reviewed')
      const job = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', '-b', 'landed', start)
      const upstream = commit(root, { 'src/a.ts': nearby(body) }, 'context line moved')
      git(root, 'cherry-pick', original)
      const rebased = git(root, 'rev-parse', 'HEAD')
      const out = await s.covered({ cwd: root, range: `${upstream}..${rebased}` })
      expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual([[rebased, job.jobId]])
    })

    test('a squash of a two-round thread over a changed context line is covered', async () => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': body })
      const start = git(root, 'rev-parse', 'HEAD')
      const roundTwo = edited.replace('line15 = 15', 'line15 = 150')
      git(root, 'checkout', '-q', '-b', 'feature')
      commit(root, { 'src/a.ts': edited }, 'round one')
      const r1 = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
      commit(root, { 'src/a.ts': roundTwo }, 'round two')
      const r2 = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      await s.submit({ jobId: r2.jobId, attempt: 1, reply: fakeReviewer(r2.jobDir) })
      git(root, 'checkout', '-q', '-b', 'landed', start)
      const upstream = commit(root, { 'src/a.ts': nearby(body) }, 'context line moved')
      const squash = commit(root, { 'src/a.ts': nearby(roundTwo) }, 'squash')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual([[squash, r2.jobId]])
    })

    test('added lines moved or edited after the review stay uncovered over a changed context line', async () => {
      const added = 'export const added = 1\n'
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': body })
      const insert = (text: string, after: string, extra = added) => text.replace(after, `${after}${extra}`)
      write(root, 'src/a.ts', insert(body, 'line10 = 10\n'))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', 'src/a.ts')
      const upstream = commit(root, { 'src/a.ts': nearby(body) }, 'context line moved')
      for (const text of [
        insert(nearby(body), 'line17 = 17\n'), // the same added line, elsewhere
        insert(nearby(body), 'line10 = 10\n', 'export const added = 2\n'),
      ]) {
        git(root, 'checkout', '-q', '-B', 'landed', upstream)
        const sha = commit(root, { 'src/a.ts': text }, 'changed after review')
        const out = await s.covered({ cwd: root, range: `${upstream}..${sha}` })
        expect(out.commits[0]).toMatchObject({ sha, coveredBy: null, reason: 'stale' })
      }
    })

    test('an edit after the last submitted round leaves it uncovered', async () => {
      const { s, root, upstream } = await reviewed()
      const squash = commit(root, { 'src/a.ts': `${moved(edited)}export const afterReview = 1\n` }, 'squash plus fix')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out).toMatchObject({ covered: false, uncovered: [squash] })
      expect(out.commits[0]?.coveredBy).toBeNull()
    })

    test('a conflict resolution that rewrites a changed line leaves it uncovered', async () => {
      const { s, root, upstream } = await reviewed()
      const resolved = moved(body).replace('line10 = 10', 'line10 = 101')
      const squash = commit(root, { 'src/a.ts': resolved }, 'squash resolved')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out).toMatchObject({ covered: false, uncovered: [squash] })
    })

    test('an open important finding still wins over the match', async () => {
      const { s, root, job, upstream } = await reviewed([{ tag: 'important', file: 'src/a.ts', message: 'Leaks.' }])
      const squash = commit(root, { 'src/a.ts': moved(edited) }, 'squash')
      const out = await s.covered({ cwd: root, range: `${upstream}..${squash}` })
      expect(out.commits[0]).toMatchObject({
        coveredBy: null,
        reason: 'open-important',
        findings: [`${job.thread}-1`],
      })
    })
  })

  describe('a rebase-merged multi-commit change (per commit)', () => {
    const files = { 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': lines(20), 'src/b.ts': lines(20) }

    // a 3-commit job, reviewed as one range; master moves; then each commit is replayed with a new SHA
    const replayed = async () => {
      const s = service()
      const root = repo(files)
      const start = git(root, 'rev-parse', 'HEAD')
      git(root, 'checkout', '-q', '-b', 'feature')
      const originals = [
        commit(root, { 'src/a.ts': lines(20).replace('line10 = 10', 'line10 = 100') }, 'one'),
        commit(root, { 'src/b.ts': lines(20).replace('line5 = 5', 'line5 = 50') }, 'two'),
        commit(root, { 'src/c.ts': lines(3) }, 'three'),
      ]
      const job = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD`, min: 'deep' }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', '-b', 'landed', start)
      const upstream = commit(root, { 'src/a.ts': `export const upstream = 1\n${lines(20)}` }, 'unrelated')
      for (const sha of originals) git(root, 'cherry-pick', sha)
      const landed = git(root, 'rev-list', '--reverse', `${upstream}..HEAD`).split('\n')
      return { s, root, job, upstream, originals, landed }
    }

    test('every replayed commit is covered by the job whose commit it repeats', async () => {
      const { s, root, job, upstream, originals, landed } = await replayed()
      expect(landed).toHaveLength(3)
      expect(landed.some((sha) => originals.includes(sha))).toBe(false)
      const out = await s.covered({ cwd: root, range: `${upstream}..HEAD` })
      expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual(landed.map((sha) => [sha, job.jobId]))
      expect(out.covered).toBe(true)
    })

    test('a base that changes a context line of one commit keeps every replayed commit covered', async () => {
      const { s, root, job, originals } = await replayed()
      git(root, 'checkout', '-q', '-B', 'landed', `${originals[0]}^`)
      const upstream = commit(root, { 'src/a.ts': lines(20).replace('line8 = 8', 'line8 = 80') }, 'context line moved')
      for (const sha of originals) git(root, 'cherry-pick', sha)
      const out = await s.covered({ cwd: root, range: `${upstream}..HEAD` })
      expect(out.commits.map((c) => c.coveredBy)).toEqual([job.jobId, job.jobId, job.jobId])
    })

    test('a commit added after the reviewed ones stays uncovered', async () => {
      const { s, root, job, upstream, landed } = await replayed()
      const extra = commit(root, { 'src/b.ts': `${lines(20)}export const afterReview = 1\n` }, 'after review')
      const out = await s.covered({ cwd: root, range: `${upstream}..HEAD` })
      expect(out.uncovered).toEqual([extra])
      expect(out.commits.slice(0, 3).map((c) => [c.sha, c.coveredBy])).toEqual(landed.map((sha) => [sha, job.jobId]))
    })
  })

  describe('a merge remade by git rebase --rebase-merges', () => {
    // one reviewed range: a commit, a merge of an imported repository's unrelated history, a commit
    const rebased = async () => {
      const s = service()
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': lines(20) })
      const trunk = git(root, 'branch', '--show-current')
      const start = git(root, 'rev-parse', 'HEAD')
      git(root, 'checkout', '-q', '--orphan', 'imported')
      git(root, 'rm', '-rqf', '.')
      commit(root, { 'lib/x.ts': lines(3) }, 'imported history')
      git(root, 'checkout', '-q', '-b', 'feature', start)
      commit(root, { 'src/b.ts': lines(3) }, 'before')
      git(root, 'merge', '-q', '--no-ff', '--allow-unrelated-histories', '-m', 'import', 'imported')
      commit(root, { 'src/c.ts': lines(3) }, 'after')
      const job = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', trunk)
      const upstream = commit(root, { 'src/a.ts': `export const upstream = 1\n${lines(20)}` }, 'unrelated')
      git(root, 'checkout', '-q', 'feature')
      git(root, 'rebase', '-q', '--rebase-merges', upstream)
      const landed = git(root, 'rev-list', '--first-parent', '--reverse', `${upstream}..HEAD`).split('\n')
      return { s, root, job, upstream, landed }
    }

    test('every commit is covered, the remade merge included', async () => {
      const { s, root, job, upstream, landed } = await rebased()
      expect(landed).toHaveLength(3)
      const out = await s.covered({ cwd: root, range: `${upstream}..HEAD` })
      expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual(landed.map((sha) => [sha, job.jobId]))
      expect(out.covered).toBe(true)
    })

    test('a merge remade with different content stays uncovered', async () => {
      const { s, root, upstream, landed } = await rebased()
      const [before, merge] = landed as [string, string, string]
      git(root, 'checkout', '-q', '-B', 'remade', before)
      git(root, 'merge', '-q', '--no-commit', '--no-ff', '--allow-unrelated-histories', `${merge}^2`)
      const remade = commit(root, { 'lib/x.ts': `${lines(3)}export const unread = 1\n` }, 'import')
      const out = await s.covered({ cwd: root, range: `${upstream}..${remade}` })
      expect(out).toMatchObject({ covered: false, uncovered: [remade] })
    })

    // The review diffs from a base that already holds the base branch's commit: merging it brought nothing the review read
    test('a merge of the base branch is no reviewed change', async () => {
      const s = service()
      const body = lines(20)
      const theirs = body.replace('line18 = 18', 'line18 = 180')
      const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/m.ts': body })
      const trunk = git(root, 'branch', '--show-current')
      git(root, 'checkout', '-q', '-b', 'feature')
      commit(root, { 'src/m.ts': body.replace('line2 = 2', 'line2 = 20') }, 'reviewed')
      git(root, 'checkout', '-q', trunk)
      const upstream = commit(root, { 'src/m.ts': theirs }, 'on the base branch')
      git(root, 'checkout', '-q', 'feature')
      git(root, 'merge', '-q', '--no-ff', '-m', 'merge the base branch', trunk)
      const job = await ready(s.prepare({ cwd: root, scope: `${trunk}..HEAD` }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', '-b', 'other', upstream)
      const revert = commit(root, { 'src/m.ts': body }, 'revert')
      const again = commit(root, { 'src/m.ts': theirs }, "the base branch's change again")
      const out = await s.covered({ cwd: root, range: `${revert}..${again}` })
      expect(out).toMatchObject({ covered: false, uncovered: [again] })
    })
  })

  describe('why a commit is uncovered', () => {
    const base = { 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': lines(2), 'src/b.ts': lines(2) }

    test('no review recorded: state no-review, reason no-review', async () => {
      const s = service()
      const root = repo(base)
      const start = git(root, 'rev-parse', 'HEAD')
      const c1 = commit(root, { 'src/b.ts': lines(3) }, 'never reviewed')
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out).toMatchObject({ covered: false, state: 'no-review', uncovered: [c1] })
      expect(out.commits[0]).toMatchObject({ reason: 'no-review' })
      expect(out.commits[0]?.related).toBeUndefined()
    })

    test('a review of the same files that no longer matches: state uncovered, reason stale, naming the job', async () => {
      const s = service()
      const root = repo(base)
      const start = git(root, 'rev-parse', 'HEAD')
      write(root, 'src/a.ts', lines(3))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      const c1 = commit(root, { 'src/a.ts': `${lines(3)}export const afterReview = 1\n` }, 'edited after review')
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out).toMatchObject({ covered: false, state: 'uncovered', uncovered: [c1] })
      expect(out.commits[0]).toMatchObject({ reason: 'stale', related: [job.jobId] })
    })

    test('a review below the tier the commit needs: reason tier-too-low', async () => {
      const s = service()
      const root = repo(base)
      const start = git(root, 'rev-parse', 'HEAD')
      write(root, 'src/a.ts', lines(3))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      git(root, 'checkout', '-q', 'src/a.ts')
      const c1 = commit(root, { 'src/a.ts': lines(900) }, 'a deep change on the same file')
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out.commits[0]).toMatchObject({ sha: c1, required: 'deep', reason: 'tier-too-low', related: [job.jobId] })
    })

    test('a covered range says so', async () => {
      const s = service()
      const root = repo(base)
      const start = git(root, 'rev-parse', 'HEAD')
      write(root, 'src/a.ts', lines(3))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      commit(root, {}, 'commit the reviewed tree')
      expect((await s.covered({ cwd: root, range: `${start}..HEAD` })).state).toBe('covered')
    })
  })

  test('a 20-commit range with 15 reviews of the same files costs a bounded number of git processes', async () => {
    let spawned = 0
    const counting = createReviewService({
      pool,
      schema: db.schema,
      stateDir,
      git: (cwd, args, stdin) => {
        spawned++
        return gitRunner(cwd, args, stdin)
      },
      env: process.env,
    })
    const s = service()
    const root = repo({ 'REVIEW.md': '---\nnone: [docs/**]\n---\n', 'src/a.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    for (let i = 0; i < 15; i++) {
      write(root, 'src/a.ts', lines(3 + i))
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      commit(root, {}, `reviewed ${i}`)
    }
    for (let i = 0; i < 5; i++) commit(root, { 'src/a.ts': `${lines(18)}export const late${i} = ${i}\n` }, `late ${i}`)
    spawned = 0
    const out = await counting.covered({ cwd: root, range: `${start}..HEAD` })
    expect(out.commits).toHaveLength(20)
    expect(out.commits.slice(0, 15).every((c) => c.coveredBy !== null)).toBe(true)
    expect(out.commits.slice(15).every((c) => c.reason === 'stale')).toBe(true)
    // every job touches the file, the worst case. Before: ~4 processes per (commit, job) pair, 474 here; now the commit
    // facts and the graph once, the router per commit, and git per pair only for the commits no free test covers
    expect(spawned).toBeLessThan(300)
  }, 120_000)

  test('only the jobs that can cover the commit are diffed; the measures name the call, never the repo', async () => {
    const asked: string[] = []
    const listening = createReviewService({
      pool,
      schema: db.schema,
      stateDir,
      git: (cwd, args, stdin) => {
        if (args.includes('diff-tree')) asked.push(stdin ?? '')
        return gitRunner(cwd, args, stdin)
      },
      env: process.env,
    })
    const s = service()
    const root = repo({ 'src/a.ts': lines(20) })
    const headTrees = new Map<string, string>()
    const reviewed = async (path: string, content: string) => {
      write(root, path, content)
      const { jobId, jobDir } = await ready(s.prepare({ cwd: root, thread: path }))
      await s.submit({ jobId, attempt: 1, reply: fakeReviewer(jobDir) })
      headTrees.set(path, (await jobRow(jobId)).head_tree)
      git(root, 'clean', '-fdq')
      git(root, 'checkout', '-q', '.')
      return jobId
    }
    const edited = lines(20).replace('line10 = 10', 'line10 = 100')
    const job = await reviewed('src/a.ts', edited)
    for (const i of [1, 2, 3]) await reviewed(`src/other${i}.ts`, lines(i))

    const upstream = commit(root, { 'src/upstream.ts': lines(2) }, 'unrelated')
    const squash = commit(root, { 'src/a.ts': edited }, 'squash')
    const measured: Record<string, string | number | boolean>[] = []
    const out = await listening.covered({ cwd: root, range: `${upstream}..${squash}` }, (a) => void measured.push(a))
    expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual([[squash, job]])

    const trees = asked.join('')
    expect(trees).toContain(headTrees.get('src/a.ts')!)
    for (const i of [1, 2, 3]) expect(trees).not.toContain(headTrees.get(`src/other${i}.ts`)!)

    expect(measured).toEqual([
      {
        'agw.review.repo_hash': expect.stringMatching(/^[0-9a-f]{12}$/),
        'agw.review.commits': 1,
        'agw.review.candidate_jobs': 4,
        'agw.review.git_processes': expect.any(Number),
        'agw.review.ledger_ms': expect.any(Number),
        'agw.review.graph_ms': expect.any(Number),
        'agw.review.index_ms': expect.any(Number),
        'agw.review.examine_ms': expect.any(Number),
      },
    ])
    expect(measured[0]!['agw.review.git_processes']).toBeGreaterThan(0)
  })

  // `covered` asks for a patch-id only of a reviewed change naming exactly the commit's files
  test('git patch-id differs for the same hunk in another file', async () => {
    const root = repo({ 'src/a.ts': lines(5), 'src/b.ts': lines(5) })
    const base = git(root, 'rev-parse', 'HEAD')
    const idFor = async (path: string) => {
      git(root, 'checkout', '-q', '--detach', base)
      const sha = commit(root, { [path]: `${lines(5)}export const added = 1\n` })
      return [await patchId(gitRunner, root, base, sha), await patchId(gitRunner, root, base, sha, { context: 0 })]
    }
    const [a, a0] = await idFor('src/a.ts')
    const [b, b0] = await idFor('src/b.ts')
    expect(a).toBeString()
    expect(b).not.toBe(a)
    expect(b0).not.toBe(a0)
  })

  describe('the reviewed head plus changes that route none', () => {
    const files = {
      'REVIEW.md': '---\nnone: [gen/**]\n---\n',
      'src/a.ts': lines(20),
      'src/[id].ts': lines(2),
      'gen/out.ts': lines(2),
    }
    const edited = lines(20).replace('line10 = 10', 'line10 = 100')
    const reviewed = async (changes: Record<string, string>) => {
      const s = service()
      const root = repo(files)
      const start = git(root, 'rev-parse', 'HEAD')
      for (const [path, content] of Object.entries(changes)) write(root, path, content)
      const job = await ready(s.prepare({ cwd: root }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
      return { s, root, start, job }
    }

    // one squash commit with the reviewed change and something more: no patch or replay can match it
    test('a doc, a REVIEW.md-none file or whitespace on top of the reviewed change keeps it covered', async () => {
      const extras: Record<string, string>[] = [
        { 'docs/x.md': '# plan\n' },
        { 'gen/out.ts': lines(5) },
        { 'src/a.ts': `${edited}\n\n` },
      ]
      for (const extra of extras) {
        const { s, root, start, job } = await reviewed({ 'src/a.ts': edited, 'src/[id].ts': lines(3) })
        const sha = commit(root, extra, 'squash')
        const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
        expect(out.commits.map((c) => [c.sha, c.coveredBy])).toEqual([[sha, job.jobId]])
      }
    })

    test('an added file the review read, plus a doc, stays covered', async () => {
      const { s, root, start, job } = await reviewed({ 'src/new.ts': lines(3) })
      commit(root, { 'docs/x.md': '# plan\n' }, 'squash')
      const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
      expect(out.commits[0]).toMatchObject({ coveredBy: job.jobId })
    })

    test('a code change on top of the reviewed change does not', async () => {
      const extras: Record<string, string>[] = [{ 'src/[id].ts': lines(4) }, { 'src/other.ts': lines(2) }]
      for (const extra of extras) {
        const { s, root, start } = await reviewed({ 'src/a.ts': edited })
        commit(root, extra, 'squash')
        const out = await s.covered({ cwd: root, range: `${start}..HEAD` })
        expect(out.commits[0]).toMatchObject({ coveredBy: null, reason: 'stale' })
      }
    })
  })

  // a busy repo holds more than a thousand jobs: a stale commit must not pay several git processes for each of them
  test('a stale commit of files no review names together costs at most one more git process per extra review', async () => {
    let spawned = 0
    const counting = createReviewService({
      pool,
      schema: db.schema,
      stateDir,
      git: (cwd, args, stdin) => {
        spawned++
        return gitRunner(cwd, args, stdin)
      },
      env: process.env,
    })
    const cost = async (reviews: number) => {
      const s = service()
      const root = repo({ 'src/a.ts': lines(2) })
      for (let i = 0; i < reviews; i++) {
        write(root, 'src/a.ts', lines(3 + i))
        const job = await ready(s.prepare({ cwd: root }))
        await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
        commit(root, {}, `reviewed ${i}`)
      }
      const files = { 'src/a.ts': `${lines(30)}export const late = 1\n`, 'src/b.ts': lines(2) }
      const late = commit(root, files, 'late')
      spawned = 0
      const out = await counting.covered({ cwd: root, range: 'HEAD~1..HEAD' })
      expect(out.commits[0]).toMatchObject({ sha: late, reason: 'stale' })
      return spawned
    }
    // the disproving file is one process per distinct pair of blobs, so each older head adds at most that one
    expect((await cost(12)) - (await cost(2))).toBeLessThanOrEqual(10)
  }, 120_000)

  test('route answers the decision alone', async () => {
    const root = repo({ 'src/a.ts': lines(2) })
    commit(root, { 'src/a.ts': lines(3) })
    expect(await service().route({ cwd: root, base: 'HEAD~1', head: 'HEAD' })).toMatchObject({ tier: 'light' })
    await rejects(service().route({ cwd: root, base: '--output=x', head: 'HEAD' }), /must not start/)
  })
})

describe('cancel, thread keys and the submit account', () => {
  const small = () => {
    const root = repo({ 'src/a.ts': lines(2) })
    commit(root, { 'src/a.ts': lines(3) })
    return root
  }

  const jobState = async (jobId: string) =>
    (await pool.query(`select state from "${db.schema}".review_jobs where id = $1`, [jobId])).rows[0]?.state

  test('cancel refuses a job that is not prepared, naming the state', async () => {
    const s = service()
    const job = await ready(s.prepare({ cwd: small(), scope: 'head', account: 'work' }))
    await s.cancel({ jobId: job.jobId })
    await rejects(s.cancel({ jobId: job.jobId }), /abandoned/)
    await rejects(s.cancel({ jobId: 'nope' }), /unknown job/)
  })

  test('cancel abandons a prepared job and removes its tree', async () => {
    const s = service()
    const job = await ready(s.prepare({ cwd: small(), scope: 'head', account: 'work' }))
    expect(await s.cancel({ jobId: job.jobId })).toEqual({ status: 'cancelled', jobId: job.jobId })
    expect(await jobState(job.jobId)).toBe('abandoned')
    expect(existsSync(job.worktree)).toBe(false)
  })

  test('status prints the thread key; --thread takes the key or the id of an existing thread', async () => {
    const s = service()
    const root = small()
    const first = await ready(s.prepare({ cwd: root, scope: 'head', thread: 'my-key' }))
    expect((await s.status({ jobId: first.jobId })).job?.threadKey).toBe('my-key')
    await s.cancel({ jobId: first.jobId })
    // the id from status continues the thread (here: an abandoned round 1 is still round 1), with the same key
    const byId = await ready(s.prepare({ cwd: root, scope: 'head', thread: first.thread }))
    expect(byId.thread).toBe(first.thread)
    expect((await s.status({ jobId: byId.jobId })).job?.threadKey).toBe('my-key')
    const byKey = await ready(s.prepare({ cwd: root, scope: 'head', thread: 'my-key' }))
    expect(byKey.thread).toBe(first.thread)
    // a 12-hex value the ledger does not hold is a key
    const unknown = await ready(s.prepare({ cwd: root, scope: 'head', thread: 'abcdef012345' }))
    expect(unknown.thread).not.toBe('abcdef012345')
    expect((await s.status({ jobId: unknown.jobId })).job?.threadKey).toBe('abcdef012345')
    // without --thread the resolved key is stored
    const dflt = await ready(s.prepare({ cwd: root, scope: 'head' }))
    expect((await s.status({ jobId: dflt.jobId })).job?.threadKey).toBeTruthy()
    expect((await s.status({ cwd: root })).jobs?.[0]?.threadKey).toBeTruthy()
  })

  test('the default thread key names the branch: two branches cut from one base are two threads', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    git(root, 'checkout', '-q', '-b', 'feature-a')
    commit(root, { 'src/a.ts': lines(3) })
    const a1 = await ready(s.prepare({ cwd: root, scope: 'master' }))
    await s.cancel({ jobId: a1.jobId })
    const a2 = await ready(s.prepare({ cwd: root, scope: 'master' }))
    expect(a2.thread).toBe(a1.thread)
    await s.cancel({ jobId: a2.jobId })

    git(root, 'checkout', '-q', 'master')
    git(root, 'checkout', '-q', '-b', 'feature-b')
    commit(root, { 'src/a.ts': lines(4) })
    const b = await ready(s.prepare({ cwd: root, scope: 'master' }))
    expect(b.thread).not.toBe(a1.thread)
    expect((await s.status({ jobId: b.jobId })).job?.threadKey).toMatch(/^base:[0-9a-f]{40}@feature-b$/)
  })

  test('submit --account fills a job without one and leaves a set account alone', async () => {
    const s = service()
    const bare = await ready(s.prepare({ cwd: small(), scope: 'head' }))
    const out = await s.submit({ jobId: bare.jobId, attempt: 1, account: 'work', reply: fakeReviewer(bare.jobDir) })
    expect(out.account).toBe('work')
    expect((await jobRow(bare.jobId)).account).toBe('work')

    const own = await ready(s.prepare({ cwd: small(), scope: 'head', account: 'private' }))
    const done = await s.submit({ jobId: own.jobId, attempt: 1, account: 'work', reply: fakeReviewer(own.jobDir) })
    expect(done.account).toBe('private')
    expect((await jobRow(own.jobId)).account).toBe('private')
  })
})

describe('who ran the review', () => {
  const small = () => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    return root
  }

  test('--reviewer is printed in REVIEW_OUTPUT, stored on the job and shown by status', async () => {
    const s = service()
    const job = await ready(s.prepare({ cwd: small(), min: 'standard' }))
    const out = await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reviewer: 'iu-responses/gpt-6.2-sol',
      reply: fakeReviewer(job.jobDir),
    })
    expect(out.reviewer).toEqual({ model: 'iu-responses/gpt-6.2-sol' })
    expect((await jobRow(job.jobId)).reviewer).toBe('iu-responses/gpt-6.2-sol')
    expect((await s.status({ jobId: job.jobId })).job).toMatchObject({ reviewer: 'iu-responses/gpt-6.2-sol' })
  })

  test('no --reviewer is unknown; the author session without one is self; a named model wins over the session', async () => {
    const s = createReviewService({ pool, schema: db.schema, stateDir, git: gitRunner, env: { ...process.env } })
    const reviewerOfJob = async (prepare: { session?: string }, submit: { reviewer?: string; session?: string }) => {
      const job = await ready(s.prepare({ cwd: small(), min: 'standard', ...prepare }))
      return (await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir), ...submit })).reviewer
    }
    expect(await reviewerOfJob({}, {})).toEqual({ model: 'unknown' })
    expect(await reviewerOfJob({ session: 'lead-1' }, {})).toEqual({ model: 'unknown' })
    expect(await reviewerOfJob({ session: 'lead-1' }, { session: 'other' })).toEqual({ model: 'unknown' })
    expect(await reviewerOfJob({}, { session: 'lead-1' })).toEqual({ model: 'unknown' }) // no author recorded
    expect(await reviewerOfJob({ session: 'lead-1' }, { session: 'lead-1' })).toEqual({ model: 'self' })
    expect(await reviewerOfJob({ session: 'lead-1' }, { session: 'lead-1', reviewer: REVIEWER })).toEqual({
      model: REVIEWER,
    })
  })

  test('covered does not count an unknown or self review, and counts a named one', async () => {
    const s = createReviewService({ pool, schema: db.schema, stateDir, git: gitRunner, env: { ...process.env } })
    const covered = async (submit: { reviewer?: string; session?: string }) => {
      const root = small()
      const start = git(root, 'rev-parse', 'HEAD')
      const job = await ready(s.prepare({ cwd: root, min: 'standard', session: 'lead-1' }))
      await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir), ...submit })
      commit(root, {}, 'the reviewed change')
      return s.covered({ cwd: root, range: `${start}..HEAD` })
    }
    expect(await covered({ reviewer: REVIEWER })).toMatchObject({ covered: true })
    expect(await covered({})).toMatchObject({ covered: false, state: 'no-review' })
    expect(await covered({ session: 'lead-1' })).toMatchObject({ covered: false, state: 'no-review' })
  })

  test('an uncounted self review is not a diff base: a repeat prepare of the same range reads it in full', async () => {
    const s = createReviewService({ pool, schema: db.schema, stateDir, git: gitRunner, env: { ...process.env } })
    const root = small()
    const first = await ready(s.prepare({ cwd: root, min: 'standard', session: 'lead-1' }))
    const submitted = await s.submit({
      jobId: first.jobId,
      attempt: 1,
      reply: fakeReviewer(first.jobDir),
      session: 'lead-1',
    })
    expect(submitted.reviewer).toEqual({ model: 'self' })
    const again = await ready(s.prepare({ cwd: root, min: 'standard', session: 'lead-1' }))
    expect(again).toMatchObject({ round: 2, diffBase: first.diffBase, files: first.files })
    expect(again.diffBase).toBe(first.base)
  })

  test('a job submitted before migration 0023 (no reviewer) still counts', async () => {
    const s = service()
    const root = small()
    const start = git(root, 'rev-parse', 'HEAD')
    const job = await ready(s.prepare({ cwd: root, min: 'standard' }))
    await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir) })
    await pool.query(`update "${db.schema}".review_jobs set reviewer = null where id = $1`, [job.jobId])
    commit(root, {}, 'the reviewed change')
    expect(await s.covered({ cwd: root, range: `${start}..HEAD` })).toMatchObject({ covered: true })
  })

  test('stats --by reviewer groups by the recorded model', async () => {
    const s = service()
    for (const reviewer of ['claude-sonnet-5-5', 'iu-responses/gpt-6.2-sol']) {
      const job = await ready(s.prepare({ cwd: small(), min: 'standard' }))
      await s.submit({ jobId: job.jobId, attempt: 1, reviewer, reply: fakeReviewer(job.jobDir) })
    }
    const keys = (await s.stats({ by: 'reviewer' })).groups.map((g) => g.key)
    expect(keys).toEqual(expect.arrayContaining(['claude-sonnet-5-5', 'iu-responses/gpt-6.2-sol']))
  })
})

describe('fix-round routing', () => {
  const sensitive = () => repo({ 'REVIEW.md': REVIEW_MD, 'core/x.ts': lines(2), 'src/a.ts': lines(2) })

  test('a sensitive-only fix round after a deep round routes standard; covered holds; the deep cap counts one', async () => {
    const s = service()
    const root = sensitive()
    const start = git(root, 'rev-parse', 'HEAD')
    write(root, 'core/x.ts', lines(3))
    const r1 = await ready(s.prepare({ cwd: root, account: 'fixround' }))
    expect(r1).toMatchObject({ tier: 'deep', rule: 'sensitive path: core/x.ts' })
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })

    write(root, 'core/x.ts', lines(4))
    const r2 = await ready(s.prepare({ cwd: root, account: 'fixround' }))
    expect(r2).toMatchObject({
      round: 2,
      tier: 'standard',
      rule: 'sensitive path: core/x.ts (fix round, thread already deep)',
      decidedBy: 'rule',
    })
    await s.submit({ jobId: r2.jobId, attempt: 1, reply: fakeReviewer(r2.jobDir) })

    commit(root, {}, 'both rounds')
    const cover = await s.covered({ cwd: root, range: `${start}..HEAD` })
    expect(cover.commits[0]).toMatchObject({ required: 'deep', coveredBy: r2.jobId })
    expect(cover.covered).toBe(true)

    const deepToday = await reviewLedger(pool, db.schema).deepCount('fixround', new Date(0), 'none')
    expect(deepToday).toBe(1)
  })

  test('--min deep raises the fix round again', async () => {
    const s = service()
    const root = sensitive()
    write(root, 'core/x.ts', lines(3))
    const r1 = await ready(s.prepare({ cwd: root }))
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
    write(root, 'core/x.ts', lines(4))
    expect(await s.prepare({ cwd: root, min: 'deep' })).toMatchObject({ tier: 'deep', decidedBy: 'caller' })
  })

  test('a thread whose first round was not deep goes deep on a new sensitive path', async () => {
    const s = service()
    const root = sensitive()
    write(root, 'src/a.ts', lines(60))
    const r1 = await ready(s.prepare({ cwd: root }))
    expect(r1.tier).toBe('standard')
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
    write(root, 'core/x.ts', lines(3))
    expect(await s.prepare({ cwd: root })).toMatchObject({ tier: 'deep', rule: 'sensitive path: core/x.ts' })
  })

  test('a round that does not follow the last head is no fix round: a sensitive-only diff stays deep', async () => {
    const s = service()
    const root = sensitive()
    write(root, 'core/x.ts', lines(3))
    const r1 = await ready(s.prepare({ cwd: root, thread: 'rewritten' }))
    expect(r1.tier).toBe('deep')
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
    git(root, 'commit', '-q', '--amend', '--allow-empty', '-m', 'rewritten base') // a new base, r1.head is not its descendant
    write(root, 'core/x.ts', lines(4))
    const r2 = await ready(s.prepare({ cwd: root, thread: 'rewritten' }))
    expect(r2).toMatchObject({ round: 2, tier: 'deep', rule: 'sensitive path: core/x.ts' })
    expect(r2.diffBase).toBe(r2.base)
    expect(r2.base).not.toBe(r1.base)
  })

  test('a deep-by-size fix round stays deep', async () => {
    const s = service()
    const root = sensitive()
    write(root, 'core/x.ts', lines(3))
    const r1 = await ready(s.prepare({ cwd: root }))
    await s.submit({ jobId: r1.jobId, attempt: 1, reply: fakeReviewer(r1.jobDir) })
    write(root, 'src/big.ts', lines(900))
    expect(await s.prepare({ cwd: root })).toMatchObject({
      tier: 'deep',
      rule: '900 changed non-test code lines > 800',
    })
  })
})

describe('prompt fingerprint', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12)
  const small = () => {
    const root = repo({ 'src/a.ts': lines(2) })
    commit(root, { 'src/a.ts': lines(3) })
    return root
  }
  const agents = (files: Record<string, string>) => {
    const dir = realpathSync(tempDir('agw-rv4-agents-'))
    repos.push(dir)
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
    return dir
  }
  const fingerprints = async (dir: string) => {
    const s = service({ env: { AGW_REVIEWER_AGENT_DIR: dir } })
    const job = await ready(s.prepare({ cwd: small(), scope: 'head' }))
    const { job: shown } = await s.status({ jobId: job.jobId })
    const row = await jobRow(job.jobId)
    expect([row.reviewer_prompt, row.verifier_prompt]).toEqual([shown?.reviewerPrompt, shown?.verifierPrompt])
    return [shown?.reviewerPrompt, shown?.verifierPrompt]
  }

  test('both files present: the first 12 hex of their sha256', async () => {
    const dir = agents({ 'reviewer.md': 'reviewer v1', 'review-verifier.md': 'verifier v1' })
    expect(await fingerprints(dir)).toEqual([sha('reviewer v1'), sha('verifier v1')])
  })
  test('one missing is null, both missing are null', async () => {
    expect(await fingerprints(agents({ 'reviewer.md': 'reviewer v1' }))).toEqual([sha('reviewer v1'), null])
    expect(await fingerprints(agents({}))).toEqual([null, null])
  })
})

describe('anchoring at submit', () => {
  test('lineValid and anchored are computed and stored; no finding is dropped for them', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(60) })
    write(root, 'src/a.ts', lines(62))
    const job = await ready(s.prepare({ cwd: root }))
    const out = await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reply: fakeReviewer(job.jobDir, [
        { tag: 'important', file: 'src/a.ts', line: 61, message: 'at the change' },
        { tag: 'important', file: 'src/a.ts', line: 1, message: 'far from the change' },
        { tag: 'important', file: 'src/a.ts', line: 999, message: 'beyond the end' },
        { tag: 'important', file: 'src/ghost.ts', line: 1, message: 'no such file' },
        { tag: 'nit', class: 'domain', file: 'src/a.ts', line: null, message: 'no line' },
      ]),
    })
    expect(out.findings.map((f) => [f.message, f.lineValid, f.anchored])).toEqual([
      ['at the change', true, true],
      ['far from the change', true, false],
      ['beyond the end', false, false],
      ['no such file', false, false],
      ['no line', undefined, undefined],
    ])
    const rows = await findingRows(job.thread)
    expect(rows.map((r) => [r.line_valid, r.anchored])).toEqual([
      [true, true],
      [true, false],
      [false, false],
      [false, false],
      [null, null],
    ])
  })
})

describe('acceptance criteria', () => {
  const small = async (s: ReturnType<typeof service>) => {
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(3))
    return ready(s.prepare({ cwd: root }))
  }

  test('criteria are stored and returned; a not-met item alone leaves the outcome clean', async () => {
    const s = service()
    const job = await small(s)
    const criteria = [
      { item: 'adds the line', status: 'met', evidence: 'src/a.ts:3' },
      { item: 'documents it', status: 'not-met', evidence: '' },
      { item: 'ships a flag', status: 'unclear' },
    ]
    const out = await s.submit({ jobId: job.jobId, attempt: 1, reply: fakeReviewer(job.jobDir, [], { criteria }) })
    expect(out.outcome).toBe('clean')
    expect(out.criteria).toEqual([
      { item: 'adds the line', status: 'met', evidence: 'src/a.ts:3' },
      { item: 'documents it', status: 'not-met', evidence: '' },
      { item: 'ships a flag', status: 'unclear', evidence: '' },
    ])
    expect((await s.status({ jobId: job.jobId })).job?.output?.criteria).toEqual(out.criteria)
  })

  test('a reply without criteria, or with an empty list, has none in the output', async () => {
    const s = service()
    const without = await small(s)
    expect(
      'criteria' in (await s.submit({ jobId: without.jobId, attempt: 1, reply: fakeReviewer(without.jobDir) })),
    ).toBe(false)
    const empty = await small(s)
    const out = await s.submit({
      jobId: empty.jobId,
      attempt: 1,
      reply: fakeReviewer(empty.jobDir, [], { criteria: [] }),
    })
    expect('criteria' in out).toBe(false)
  })

  test('an unknown criterion status is refused', async () => {
    const s = service()
    const job = await small(s)
    const reply = fakeReviewer(job.jobDir, [], { criteria: [{ item: 'x', status: 'maybe' }] })
    await rejects(s.submit({ jobId: job.jobId, attempt: 1, reply }), /reviewer schema/)
  })
})

describe('files the reviewer left out', () => {
  test('covered counts them as unreviewed; the next prepare on the thread reads them again', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2), 'src/b.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    write(root, 'src/a.ts', lines(3))
    write(root, 'src/b.ts', lines(3))
    const first = await ready(s.prepare({ cwd: root }))
    const out = await s.submit({
      jobId: first.jobId,
      attempt: 1,
      reply: fakeReviewer(first.jobDir, [], { files: ['src/a.ts'] }),
    })
    expect(out.unreviewed).toEqual(['src/b.ts'])
    const c1 = commit(root, {}, 'commit the reviewed tree')

    const before = await s.covered({ cwd: root, range: `${start}..HEAD` })
    expect(before).toMatchObject({ covered: false, state: 'uncovered', uncovered: [c1] })
    expect(before.commits[0]).toMatchObject({ coveredBy: null, reason: 'unreviewed', unreviewed: ['src/b.ts'] })

    // the head did not move, but the round read the diff without b: round 2 diffs from the same base again
    const again = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
    expect(again).toMatchObject({ round: 2, diffBase: start, thread: first.thread })
    expect([...(again.files ?? [])].sort()).toEqual(['src/a.ts', 'src/b.ts'])
    const second = await s.submit({ jobId: again.jobId, attempt: 1, reply: fakeReviewer(again.jobDir) })
    expect(second.unreviewed).toBeUndefined()
    expect(await s.covered({ cwd: root, range: `${start}..HEAD` })).toMatchObject({ covered: true })
  })

  test('a commit that does not touch the unreviewed file is still covered', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2), 'src/b.ts': lines(2) })
    const start = git(root, 'rev-parse', 'HEAD')
    commit(root, { 'src/a.ts': lines(3) }, 'reviewed')
    const c2 = commit(root, { 'src/b.ts': lines(3) }, 'left out')
    const job = await ready(s.prepare({ cwd: root, scope: `${start}..HEAD` }))
    const out = await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reply: fakeReviewer(job.jobDir, [], { files: ['src/a.ts'] }),
    })
    expect(out.unreviewed).toEqual(['src/b.ts'])

    const cover = await s.covered({ cwd: root, range: `${start}..HEAD` })
    expect(cover.uncovered).toEqual([c2])
    expect(cover.commits[0]).toMatchObject({ coveredBy: job.jobId })
    expect(cover.commits[1]).toMatchObject({ coveredBy: null, reason: 'unreviewed', unreviewed: ['src/b.ts'] })
  })
})

describe('dispose several findings', () => {
  const plant = async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(4))
    const job = await ready(s.prepare({ cwd: root, min: 'standard' }))
    await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reply: fakeReviewer(job.jobDir, [
        { tag: 'important', file: 'src/a.ts', message: 'one' },
        { tag: 'important', file: 'src/a.ts', message: 'two' },
        { tag: 'nit', class: 'domain', file: 'src/a.ts', message: 'three' },
      ]),
    })
    return { s, job }
  }
  const states = async (thread: string) => (await findingRows(thread)).map((r) => r.disposition)

  test('a comma-separated list disposes all of them; one id answers as before', async () => {
    const { s, job } = await plant()
    const many = await s.dispose({
      jobId: job.jobId,
      findingId: `${job.thread}-1,${job.thread}-2`,
      disposition: 'fixed',
    })
    expect(many).toMatchObject({ disposed: [{ id: `${job.thread}-1` }, { id: `${job.thread}-2` }] })
    expect(await states(job.thread)).toEqual(['fixed', 'fixed', 'open'])
    const one = await s.dispose({
      jobId: job.jobId,
      findingId: `${job.thread}-3`,
      disposition: 'irrelevant',
      reason: 'dead',
    })
    expect(one).toMatchObject({ id: `${job.thread}-3`, disposition: 'irrelevant', reason: 'dead' })
  })

  test('an id outside the thread refuses the whole call: nothing is disposed', async () => {
    const { s, job } = await plant()
    await rejects(
      s.dispose({ jobId: job.jobId, findingId: `${job.thread}-1,${job.thread}-9`, disposition: 'fixed' }),
      /not in the thread/,
    )
    expect(await states(job.thread)).toEqual(['open', 'open', 'open'])
  })

  test('--all-open disposes every open finding of the thread, and only those', async () => {
    const { s, job } = await plant()
    await s.dispose({ jobId: job.jobId, findingId: `${job.thread}-1`, disposition: 'wrong' })
    const all = await s.dispose({ jobId: job.jobId, allOpen: 'fixed' })
    expect(all).toMatchObject({ disposed: [{ id: `${job.thread}-2` }, { id: `${job.thread}-3` }] })
    expect(await states(job.thread)).toEqual(['wrong', 'fixed', 'fixed'])
    expect(await s.dispose({ jobId: job.jobId, allOpen: 'fixed' })).toEqual({ disposed: [] })
  })

  test('ids with --all-open, no disposition and --all-open open are refused', async () => {
    const { s, job } = await plant()
    await rejects(s.dispose({ jobId: job.jobId, findingId: `${job.thread}-1`, allOpen: 'fixed' }), /not both/)
    await rejects(s.dispose({ jobId: job.jobId, findingId: `${job.thread}-1` }), /--all-open <disposition>/)
    await rejects(s.dispose({ jobId: job.jobId, allOpen: 'open' }), /changes nothing/)
  })
})

describe('a fix loop that stopped', () => {
  test('status --cwd names a thread whose actionable round no round followed; stats counts it', async () => {
    const s = service()
    const root = repo({ 'src/a.ts': lines(2) })
    write(root, 'src/a.ts', lines(4))
    const job = await ready(s.prepare({ cwd: root, min: 'standard', thread: 'stalled-one' }))
    await s.submit({
      jobId: job.jobId,
      attempt: 1,
      reply: fakeReviewer(job.jobDir, [{ tag: 'important', file: 'src/a.ts', message: 'broken' }]),
    })
    const listed = await s.status({ cwd: root })
    expect(listed.stalled).toMatchObject([
      { thread: job.thread, threadKey: 'stalled-one', jobId: job.jobId, round: 1, openImportant: 1 },
    ])
    const repoId = (await s.status({ jobId: job.jobId })).job?.repo as string
    expect((await s.stats({ repo: repoId })).total.stalled).toBe(1)

    // a re-review in flight is not stalled
    write(root, 'src/a.ts', lines(5))
    const next = await ready(s.prepare({ cwd: root, min: 'standard', thread: 'stalled-one' }))
    expect((await s.status({ cwd: root })).stalled).toEqual([])
    expect((await s.stats({ repo: repoId })).total.stalled).toBe(0)
    await s.cancel({ jobId: next.jobId })
    expect((await s.status({ cwd: root })).stalled).toHaveLength(1)
  })
})
