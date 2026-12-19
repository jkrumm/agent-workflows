import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCapability, fail } from '@agent-workflows/capabilities'
import { casesPath } from '@agent-workflows/eval'
import { defineWorkflow, type Json, type Runtime } from '@agent-workflows/runtime'
import { z } from 'zod'
import { createCapabilityWorkflows } from '../src/capability-runs.ts'
import { answerOf, judgeAllowed, scorerJudge } from '../src/judge.ts'
import type { HostWorkflow } from '../src/operations.ts'
import { createEvalWorkflows, wireEval } from '../src/workflows/eval/index.ts'
import { readSuite } from '../src/workflows/eval/suites.ts'
import { hostModules, suitesOf } from '../src/workflows/index.ts'
import { rejection, until } from './support.ts'
import { testPlatform } from '@agent-workflows/testing/platform'
import { freshSchema, inspector, testRuntime, silentLogger } from '@agent-workflows/testing/pg'

const HOST_SUITES = suitesOf(await hostModules())

// A suite without a tree (`PlainCase`): the case input runs as recorded, `--args` win, nothing is materialized.
const db = freshSchema('evalplain')
const sql = inspector(db.schema)
const root = mkdtempSync(join(tmpdir(), 'agw-evalplain-'))
const tmpRoot = join(root, 'tmp')
const env = { AGW_EVAL_DIR: join(root, 'eval'), AGW_EVAL_HOME: join(root, 'home'), AGW_DRIFT_RATE: '0' }

const seen: Json[] = []
const target: HostWorkflow = {
  workflow: defineWorkflow({
    id: 'research',
    version: 't1',
    input: z.object({ query: z.string(), depth: z.string(), context: z.string().optional() }),
    output: z.object({ answer: z.string() }),
    scorer: {
      version: 's1',
      reference: z.object({ want: z.string() }),
      score: (_input, output, ctx) => {
        const pass = (output as { answer?: string } | null)?.answer === ctx.reference?.want
        return { scores: { golden: pass ? 1 : 0 }, pass }
      },
    },
    async run(_ctx, input) {
      seen.push(input as Json)
      return { answer: input.query.includes('5432') ? '5432' : 'no' }
    },
  }),
  summary: 'fake research',
}

let rt: Runtime
let platform: ReturnType<typeof testPlatform>
let wiring: ReturnType<typeof wireEval>
const evals = createEvalWorkflows(HOST_SUITES, { logger: silentLogger(), env, tmpRoot })
const evalRun = evals[0]?.workflow as NonNullable<(typeof evals)[0]>['workflow']

beforeAll(async () => {
  mkdirSync(tmpRoot)
  const path = casesPath('research', env)
  mkdirSync(join(env.AGW_EVAL_DIR, 'research'), { recursive: true })
  writeFileSync(
    path,
    [
      { id: 'port', input: { query: 'port 5432?', depth: 'quick' }, reference: { want: '5432' } },
      { id: 'miss', input: { query: 'other', depth: 'standard' }, reference: { want: '5432' } },
    ]
      .map((c) => JSON.stringify(c))
      .join('\n'),
  )
  platform = testPlatform(db.schema)
  rt = testRuntime({
    schema: db.schema,
    workflows: [target, ...evals].map((e) => e.workflow),
    middleware: platform.middleware,
  })
  wiring = wireEval({ logger: silentLogger(), runtime: rt, workflows: [target, ...evals], env })
  await rt.open()
  wiring.start()
})

afterAll(async () => {
  await wiring.close()
  await rt.close()
  await platform.close()
  await sql.close()
  await db.drop()
  rmSync(root, { recursive: true, force: true })
})

test('readSuite: a plain case carries no tree; its input runs as recorded and the arm args win', () => {
  const [first] = readSuite(HOST_SUITES, 'research', env)
  expect(first?.tree).toBeNull()
  expect(first?.input('/ignored', { depth: 'deep', context: 'known' })).toEqual({
    query: 'port 5432?',
    depth: 'deep',
    context: 'known',
  })
})

test('agw eval run on a tree-less suite: every case runs with the arm args and is scored', async () => {
  const { runId } = await rt.start(
    evalRun,
    { workflow: 'research', yes: true, args: { context: 'known' } },
    { purpose: 'prod' },
  )
  const end = await rt.wait(runId)
  expect(end.status).toBe('done')
  const out = end.output as { cases: { caseId: string; status: string; pass?: boolean }[] }
  expect(out.cases.map((c) => [c.caseId, c.status, c.pass])).toEqual([
    ['port', 'scored', true],
    ['miss', 'scored', false],
  ])
  expect(seen).toContainEqual({ query: 'port 5432?', depth: 'quick', context: 'known' })
})

describe("the scorers' judge", () => {
  const pageCap = defineCapability({
    id: 'web.fetch',
    summary: 'fake page fetch',
    input: z.object({ url: z.string() }),
    output: z.object({ url: z.string(), text: z.string() }),
    async handler({ url }, ctx) {
      ctx.addUsage({
        model: 'tavily',
        tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
        cost: 0.002,
        costSource: 'rate',
      })
      if (url.includes('gone')) throw fail('UPSTREAM_ERROR', 'the page is gone', { status: 404 })
      if (url.includes('down')) throw fail('UPSTREAM_ERROR', 'the site answered 503', { status: 503 })
      if (url.includes('refused')) throw fail('URL_REFUSED', 'a private address')
      if (url.includes('crash')) throw new Error('the fetcher crashed')
      if (url.includes('slow'))
        await new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)))
      return { url, text: 'page text' }
    },
  })
  const capWorkflows = createCapabilityWorkflows({ served: [pageCap] })
  let jrt: Runtime
  let jplatform: ReturnType<typeof testPlatform>
  const jdb = freshSchema('judge')
  const jsql = inspector(jdb.schema)
  const registry = { call: (_id: string, input: Json) => Promise.resolve({ inline: input }) }
  const judge = () => scorerJudge({ registry, workflows: capWorkflows, runtime: () => jrt })
  const scope = (
    source: 'regression' | 'drift' | 'inline',
    runId = 'scored-1',
    signal = new AbortController().signal,
  ) => ({
    addUsage: () => {},
    signal,
    source,
    runId,
    scorer: 's1',
  })
  const capRuns = async (url: string) =>
    (
      await jsql.pool.query(
        `select status from "${jdb.schema}".runs where workflow = 'cap.web.fetch' and input->>'url' = $1 order by started_at`,
        [url],
      )
    ).rows.map((r) => r.status as string)

  beforeAll(async () => {
    jplatform = testPlatform(jdb.schema)
    jrt = testRuntime({ schema: jdb.schema, workflows: [...capWorkflows.values()], middleware: jplatform.middleware })
    await jrt.open()
  })
  afterAll(async () => {
    await jrt.close()
    await jplatform.close()
    await jsql.close()
    await jdb.drop()
  })

  test('regression and drift: each call is a cap run, priced, with purpose eval or drift', async () => {
    expect(await judge()('web.fetch', { url: 'https://example.com/a' }, scope('regression'))).toEqual({
      url: 'https://example.com/a',
      text: 'page text',
    })
    await judge()('web.fetch', { url: 'https://example.com/b' }, scope('drift'))
    // A run's cost is rolled up after the call returns: wait for it rather than read the row at that instant.
    const read = async () =>
      (
        await jsql.pool.query(
          `select purpose, status, cost from "${jdb.schema}".runs where workflow = 'cap.web.fetch' order by started_at`,
        )
      ).rows.map((r) => [r.purpose, r.status, Number(r.cost)])
    await until(async () => {
      const rows = await read()
      return rows.length === 2 && rows.every((r) => r[2] === 0.002)
    }, 'both runs priced')
    expect(await read()).toEqual([
      ['eval', 'done', 0.002],
      ['drift', 'done', 0.002],
    ])
  })

  test("a capability's gone answer is an answer; a call outside the allowlist is refused", async () => {
    expect(await judge()('web.fetch', { url: 'https://example.com/gone' }, scope('regression'))).toEqual({
      error: { code: 'UPSTREAM_ERROR', message: 'the page is gone' },
    })
    await expect(rejection(judge()('eval.run', {}, scope('regression')))).resolves.toContain(
      'is not a judge capability',
    )
    expect(judgeAllowed('llm.title')).toBe(true)
    expect(judgeAllowed('prose.write')).toBe(false)
  })

  test('a retried scoring adopts the finished call; another scored run or scorer version runs it fresh', async () => {
    const url = 'https://example.com/keyed'
    await judge()('web.fetch', { url }, scope('regression', 'scored-7'))
    await judge()('web.fetch', { url }, scope('regression', 'scored-7'))
    expect(await capRuns(url)).toEqual(['done'])
    await judge()('web.fetch', { url }, scope('regression', 'scored-8'))
    expect(await capRuns(url)).toEqual(['done', 'done'])
    await judge()('web.fetch', { url }, { ...scope('drift', 'scored-8'), scorer: 's2' })
    expect(await capRuns(url)).toEqual(['done', 'done', 'done'])
  })

  test('a key whose call failed is stepped past: the retried scoring runs the call again', async () => {
    const url = 'https://example.com/gone-twice'
    const typed = { error: { code: 'UPSTREAM_ERROR', message: 'the page is gone' } }
    expect(await judge()('web.fetch', { url }, scope('regression', 'scored-10'))).toEqual(typed)
    // A gone page is a final answer: the retried scoring adopts it.
    expect(await judge()('web.fetch', { url }, scope('regression', 'scored-10'))).toEqual(typed)
    expect(await capRuns(url)).toEqual(['failed'])
  })

  test('an outage (a defined code, but no answer) throws and is stepped past; a refused URL is an answer', async () => {
    const url = 'https://example.com/down'
    expect(await rejection(judge()('web.fetch', { url }, scope('regression', 'scored-14')))).toContain('503')
    expect(await rejection(judge()('web.fetch', { url }, scope('regression', 'scored-14')))).toContain('503')
    expect(await capRuns(url)).toEqual(['failed', 'failed'])
    const refused = 'https://example.com/refused'
    const answer = { error: { code: 'URL_REFUSED', message: 'a private address' } }
    expect(await judge()('web.fetch', { url: refused }, scope('regression', 'scored-14'))).toEqual(answer)
    expect(await judge()('web.fetch', { url: refused }, scope('regression', 'scored-14'))).toEqual(answer)
    expect(await capRuns(refused)).toEqual(['failed'])
  })

  test('answerOf: a client error from the source (4xx), a package that does not exist and a refused URL are answers; the rest are outages', () => {
    const of = (code: string, data?: unknown) => answerOf({ code, message: 'm', data }) !== null
    for (const status of [401, 403, 404, 410, 429]) expect(of('UPSTREAM_ERROR', { status })).toBe(true)
    expect(of('UPSTREAM_ERROR', { status: 500 })).toBe(false)
    expect(of('URL_REFUSED')).toBe(true)
    expect(of('NOT_FOUND')).toBe(true)
    expect(of('UPSTREAM_ERROR', { status: 503 })).toBe(false)
    expect(of('UPSTREAM_ERROR', {})).toBe(false)
    expect(of('NOT_CONFIGURED')).toBe(false)
    expect(of('CANCELLED')).toBe(false)
    expect(of('INTERNAL_SERVER_ERROR')).toBe(false)
    expect(answerOf(null)).toBeNull()
  })

  test('an untyped failure is stepped past: the retried scoring runs the call again', async () => {
    const url = 'https://example.com/crash'
    expect(await rejection(judge()('web.fetch', { url }, scope('regression', 'scored-12')))).toContain(
      'INTERNAL_SERVER_ERROR',
    )
    expect(await rejection(judge()('web.fetch', { url }, scope('regression', 'scored-12')))).toContain(
      'INTERNAL_SERVER_ERROR',
    )
    expect(await capRuns(url)).toEqual(['failed', 'failed'])
  })

  test('each drift pass (UTC day) fetches fresh; a regression retry adopts', async () => {
    const url = 'https://example.com/drift'
    const at = (day: string) =>
      scorerJudge({ registry, workflows: capWorkflows, runtime: () => jrt, now: () => new Date(`${day}T12:00:00Z`) })
    await at('2026-10-29')('web.fetch', { url }, scope('drift', 'scored-13'))
    await at('2026-10-29')('web.fetch', { url }, scope('drift', 'scored-13'))
    await at('2026-10-30')('web.fetch', { url }, scope('drift', 'scored-13'))
    expect(await capRuns(url)).toEqual(['done', 'done'])
  })

  test('an abort that came before the start still cancels the call it started', async () => {
    const url = 'https://example.com/slow-late'
    const controller = new AbortController()
    const realStart = jrt.start.bind(jrt)
    const racing = scorerJudge({
      registry,
      workflows: capWorkflows,
      runtime: () => ({
        start: async (...args: Parameters<typeof realStart>) => {
          const started = await realStart(...args)
          controller.abort(new Error('aborted during start'))
          return started
        },
        wait: jrt.wait.bind(jrt),
        cancel: jrt.cancel.bind(jrt),
        runByKey: jrt.runByKey.bind(jrt),
      }),
    })
    expect(
      await rejection(racing('web.fetch', { url }, scope('regression', 'scored-11', controller.signal))),
    ).toContain('aborted during start')
    await until(async () => (await capRuns(url))[0] === 'cancelled', 'the call cancelled')
  })

  test('an aborted scoring cancels the call it started; the next scoring runs it again', async () => {
    const url = 'https://example.com/slow'
    const controller = new AbortController()
    const pending = judge()('web.fetch', { url }, scope('regression', 'scored-9', controller.signal))
    await until(async () => (await capRuns(url)).length === 1, 'the call started')
    controller.abort(new Error('scoring shut down'))
    expect(await rejection(pending)).toContain('scoring shut down')
    await until(async () => (await capRuns(url))[0] === 'cancelled', 'the call cancelled')
  })

  test('a regression call inside an eval run is its child; a drift call never is', async () => {
    const fetch = capWorkflows.get('web.fetch')
    if (!fetch) throw new Error('no cap.web.fetch')
    const { runId: parent } = await jrt.start(fetch, { url: 'https://example.com/parent' }, { purpose: 'prod' })
    await jrt.wait(parent)
    await judge()(
      'web.fetch',
      { url: 'https://example.com/p1' },
      { ...scope('regression', 'scored-30'), evalRunId: parent },
    )
    await judge()('web.fetch', { url: 'https://example.com/p2' }, { ...scope('drift', 'scored-30'), evalRunId: parent })
    const { rows } = await jsql.pool.query(
      `select input->>'url' as url, parent_id, root_id = id as own_root from "${jdb.schema}".runs
        where workflow = 'cap.web.fetch' and input->>'url' in ('https://example.com/p1', 'https://example.com/p2')
        order by url`,
    )
    expect(rows).toEqual([
      { url: 'https://example.com/p1', parent_id: parent, own_root: true },
      { url: 'https://example.com/p2', parent_id: null, own_root: true },
    ])
  })

  test("an eval run's cost covers its case runs and its regression judging", async () => {
    const edb = freshSchema('evaljudge')
    const esql = inspector(edb.schema)
    const judged: HostWorkflow = {
      workflow: defineWorkflow({
        id: 'research',
        version: 't1',
        input: z.object({ query: z.string(), depth: z.string() }),
        output: z.object({ answer: z.string() }),
        scorer: {
          version: 'sj1',
          reference: z.object({ want: z.string() }),
          score: async (input, _output, ctx) => {
            await ctx.judge?.('web.fetch', { url: `https://example.com/judge/${input.query}` })
            return { scores: { golden: 1 }, pass: true }
          },
        },
        async run(ctx, input) {
          await ctx.step('answer', ({ addUsage }) => {
            addUsage({ model: 'm', tokens: { input: 1, output: 1, cacheRead: 0, reasoning: 0 }, cost: 0.01 })
            return 1
          })
          return { answer: input.query }
        },
      }),
      summary: 'fake research that judges',
    }
    const ownEvals = createEvalWorkflows(HOST_SUITES, { logger: silentLogger(), env, tmpRoot })
    const eplatform = testPlatform(edb.schema)
    const ert: Runtime = testRuntime({
      schema: edb.schema,
      workflows: [judged, ...ownEvals].map((e) => e.workflow).concat([...capWorkflows.values()]),
      middleware: eplatform.middleware,
      judge: scorerJudge({ registry, workflows: capWorkflows, runtime: () => ert }),
    })
    const ewiring = wireEval({ logger: silentLogger(), runtime: ert, workflows: [judged, ...ownEvals], env })
    await ert.open()
    try {
      const run = ownEvals[0]?.workflow as NonNullable<(typeof ownEvals)[0]>['workflow']
      const { runId } = await ert.start(run, { workflow: 'research', yes: true }, { purpose: 'prod' })
      const end = await ert.wait(runId)
      expect(end.status).toBe('done')
      const out = end.output as { summary: { costUsd: number } }
      expect(out.summary.costUsd).toBeCloseTo(0.02, 12) // the two case runs
      const { rows } = await esql.pool.query(
        `select workflow, count(*)::int as n from "${edb.schema}".runs where parent_id = $1 group by workflow order by workflow`,
        [runId],
      )
      expect(rows).toEqual([
        { workflow: 'cap.web.fetch', n: 2 },
        { workflow: 'research', n: 2 },
      ])
      const row = await until(async () => {
        const r = await esql.run(runId)
        return r?.post_hooks_at ? r : null
      }, 'the eval run record')
      expect(Number(row.cost)).toBeCloseTo(2 * 0.01 + 2 * 0.002, 12)
    } finally {
      await ewiring.close()
      await ert.close()
      await eplatform.close()
      await esql.close()
      await edb.drop()
    }
  })

  test('the inline gate calls in process, on its own step', async () => {
    expect(await judge()('decide', { state: 's' }, scope('inline'))).toEqual({ inline: { state: 's' } })
  })
})
