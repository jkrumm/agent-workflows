import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'
import {
  countStandsAbove,
  dailyReads,
  decide,
  type GitPort,
  gather,
  type HdxAnswer,
  type HdxPort,
  parseGitLog,
  p95StandsAbove,
} from '../src/workflows/telemetry-review/gather.ts'
import { createTelemetryReview, gitLog } from '../src/workflows/telemetry-review/index.ts'
import telemetryModule from '../src/workflows/telemetry-review/module.ts'
import {
  TelemetryReviewAnswer,
  TelemetryReviewInput,
  TelemetryReviewRequest,
} from '../src/workflows/telemetry-review/schema.ts'
import fixture from './fixtures/software-factory-loops.json'

const db = freshSchema('telemetryreview')
const sql = inspector(db.schema)

beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
})
afterAll(async () => {
  await sql.close()
  await db.drop()
})

// ---- recorded answers: the shapes of ClickStack's own tools, as read from production on 2026-12-06, with example names ----

const TRACES = 'trace0000000000000000aa'
const LOGS = 'log000000000000000000bb'
const API = 'example-app-api'
const MAILER = 'example-app-mailer'
const PATTERN = 'SMTP 421 too many connections'

const ok = (value: unknown): HdxAnswer => ({ isError: false, text: JSON.stringify(value), truncated: false })

/** Daily buckets starting at `start`, the way event_patterns reports a trend. */
const trend = (start: string, counts: number[]) =>
  counts.map((count, i) => ({ ts: new Date(Date.parse(start) + i * 86_400_000).toISOString(), count }))

const metrics = (requests: number, errors = 0) => ({ requests, errors, errorRate: errors / requests, p95Ms: 40 })
const service = (name: string, requests: number, flags: string[] = []) => ({
  rank: 1,
  service: name,
  flags,
  current: metrics(requests),
  comparison: metrics(requests),
  deltas: { p95Ratio: 1 },
  topErrors: [],
})

type World = {
  services?: unknown[]
  /** the error-log patterns, by service */
  patterns?: Record<string, { pattern: string; trend: { ts: string; count: number }[] }[]>
  /** the per-span p95 rows of the probe's timeseries, by service */
  spans?: Record<string, unknown[]>
  /** errors rows and rows without an event name */
  anonymous?: [number, number]
  alerts?: unknown[] | 'fail'
  history?: string[]
  fail?: string[]
  /** the alert list reads, the detail of each does not */
  failAlertDetail?: boolean | 'no-history'
}

const spanRow = (span: string, bucket: string, p95: number, spans = 400) => ({
  SpanName: span,
  __hdx_time_bucket: bucket,
  'quantileIf(0.95)(toFloat64OrDefault(toString(divide(Duration, 1000000.))))': p95,
  'countIf(equals(ServiceName, x))': String(spans),
})

const SPAN_DAYS_START = '2026-11-28T00:00:00.000Z'
/** One span's p95 per day from 28 November, as the probe's timeseries reports it. */
const flatSpans = (p95: number[]) =>
  p95.map((v, i) => ({
    ...spanRow('GET /orders', '', v),
    __hdx_time_bucket: new Date(Date.parse(SPAN_DAYS_START) + i * 86_400_000).toISOString(),
  }))

/** An hdx port that answers like ClickStack for `world`, and records what it was asked. */
function hdxFor(world: World) {
  const asked: { tool: string; args: Record<string, unknown> }[] = []
  const port: HdxPort = async (tool, args) => {
    asked.push({ tool, args })
    if (world.fail?.includes(tool)) throw new Error(`${tool} unreachable`)
    const where = String(args.where ?? '')
    const name = [API, MAILER].find((n) => where.includes(n)) ?? ''
    switch (tool) {
      case 'clickstack_list_sources':
        return ok({
          sources: [
            { id: LOGS, kind: 'log' },
            { id: TRACES, kind: 'trace' },
          ],
        })
      case 'clickstack_service_health':
        return ok({ summary: {}, services: world.services ?? [service(API, 70_000)] })
      case 'clickstack_emerging_signals':
        return ok({
          summary: {},
          emerging: [
            {
              pattern: PATTERN,
              status: 'new',
              currentShare: 0.4,
              baselineShare: 0,
              currentEstimatedCount: 300,
              baselineEstimatedCount: 0,
              sample: PATTERN,
            },
          ],
          disappeared: [],
        })
      case 'clickstack_event_patterns':
        return ok({
          summary: { trend: { bucketInterval: '1 day' } },
          patterns: (world.patterns?.[name] ?? []).map((p) => ({ ...p, estimatedCount: 1 })),
        })
      case 'clickstack_timeseries':
        return ok({ result: { data: world.spans?.[name] ?? [] } })
      case 'clickstack_table': {
        const [total, none] = world.anonymous ?? [100, 2]
        return ok({ result: { data: [{ 'countIf(x)': String(total), 'sumIf(y)': none }], rows: 1 } })
      }
      case 'clickstack_get_alert': {
        if (world.alerts === 'fail') throw new Error('alerts unreachable')
        if (args.id === undefined) return ok(world.alerts ?? [])
        if (world.failAlertDetail === 'no-history') return ok({ id: args.id, name: 'x', state: 'OK' })
        if (world.failAlertDetail) throw new Error('alert detail unreachable')
        const history = world.history ?? ['OK', 'OK', 'OK']
        return ok({ id: args.id, name: 'x', state: history[0] ?? 'OK', history: history.map((state) => ({ state })) })
      }
      case 'clickstack_get_saved_search':
        return ok([{ id: 's1', name: `${API} errors`, tags: [] }])
      default:
        throw new Error(`unexpected tool ${tool}`)
    }
  }
  return { port, asked }
}

const gitOutput = (...commits: [sha: string, at: string, subject: string, paths: string[]][]) =>
  commits.map(([sha, at, subject, paths]) => `\x1e${sha}\x1f${at}\x1f${subject}\n\n${paths.join('\n')}\n`).join('')

const gitWith =
  (output: string): GitPort =>
  async () => ({ ok: true, output })

const baseRequest = TelemetryReviewRequest.parse({ ...fixture.telemetryReview.input, services: [] })
const weekly = { ...baseRequest, window: { from: '2026-11-29T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z' } }
const probe = {
  ...baseRequest,
  trigger: 'probe' as const,
  ship: { commit: '978e0fb1', at: '2026-12-05T10:00:00.000Z' },
  window: { from: '2026-12-05T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z' },
}
const noGit: GitPort = gitWith('')

// ---- the gather -----------------------------------------------------------------------------------------------------------

describe('gather', () => {
  const rising = trend('2026-11-22T00:00:00.000Z', [2, 3, 2, 2, 3, 2, 2, 3, 2, 3, 88, 90, 85, 92])
  const commits = gitOutput(
    [
      'b1c2d3e',
      '2026-12-02T09:10:00+01:00',
      'fix: reuse the SMTP connection',
      ['src/mailer/pool.ts', 'test/pool.test.ts'],
    ],
    ['978e0fb', '2026-12-02T08:10:00+00:00', 'feat: send one message per connection', ['src/mailer/send.ts']],
    ['a0a0a0a', '2026-12-04T12:00:00+00:00', 'docs: readme', ['README.md']],
  )

  test('a busy service whose error pattern rose on one day: the bundle names the service, the pattern, the onset commits and the query ids', async () => {
    const { port, asked } = hdxFor({
      services: [service(API, 70_000, ['new_errors']), service(MAILER, 120)],
      patterns: { [API]: [{ pattern: PATTERN, trend: rising }] },
      alerts: [{ id: 'a1', name: `${API} errors >= 5 (15m)`, state: 'OK' }],
    })
    const bundle = await gather(weekly, { hdx: port, git: gitWith(commits) })
    expect(bundle.unavailable).toBeNull()
    expect(bundle.services.map((s) => s.name)).toEqual([API])
    expect(bundle.dropped).toEqual([{ service: MAILER, reason: expect.stringContaining('under 500 requests a day') }])
    const read = bundle.services[0]!
    expect(read.patterns?.rows[0]).toMatchObject({
      pattern: PATTERN,
      onsetDay: '2026-12-02',
      q: expect.stringMatching(/^q\d+$/),
    })
    // the commits of the onset day, whatever the offset the author wrote
    expect(read.patterns?.rows[0]?.commits.map((c) => [c.sha, c.paths])).toEqual([
      ['b1c2d3e', ['src/mailer/pool.ts', 'test/pool.test.ts']],
      ['978e0fb', ['src/mailer/send.ts']],
    ])
    expect(read.emerging?.emerging[0]?.pattern).toBe(PATTERN)
    expect(read.anonymous).toMatchObject({ errorRows: 100, withoutEvent: 2, share: 0.02 })
    expect(read.alerts.map((a) => a.id)).toEqual(['a1'])
    expect(read.savedSearches).toEqual([{ id: 's1', name: `${API} errors` }])
    // every call is numbered in order, and the ids a section cites are recorded
    expect(bundle.queries.map((q) => q.id)).toEqual(bundle.queries.map((_, i) => `q${i + 1}`))
    const cited = [read.health.q, read.emerging!.q, read.patterns!.q, read.anonymous!.q, read.alerts[0]!.q]
    for (const id of cited) expect(bundle.queries.find((q) => q.id === id)?.ok).toBe(true)
    expect(bundle.queries).toHaveLength(asked.length)
    expect(bundle.untrusted).toContain('untrusted data')
  })

  test('the pattern read is the error logs of the service, over a daily lookback that covers this week and last', async () => {
    const { port, asked } = hdxFor({ patterns: { [API]: [{ pattern: PATTERN, trend: rising }] } })
    await gather(weekly, { hdx: port, git: noGit })
    const read = asked.find((a) => a.tool === 'clickstack_event_patterns')!.args
    expect(read).toMatchObject({
      sourceId: LOGS,
      where: `ServiceName:"${API}" AND SeverityText:error`,
      startTime: '2026-11-22T00:00:00.000Z',
      endTime: weekly.window.to,
      trendBuckets: 15,
    })
    const signals = asked.find((a) => a.tool === 'clickstack_emerging_signals')!.args
    expect(signals).toMatchObject({
      currentStartTime: weekly.window.from,
      baselineStartTime: '2026-11-22T00:00:00.000Z',
      baselineEndTime: weekly.window.from,
    })
    const health = asked.find((a) => a.tool === 'clickstack_service_health')!.args
    expect(health).toMatchObject({ sourceId: TRACES, comparison: 'last_week' })
    expect(health.where).toBe(`ResourceAttributes.service.namespace:"example-app"`)
  })

  test('the request names its services: they are asked for, and the namespace filter is not', async () => {
    const { port, asked } = hdxFor({})
    await gather({ ...weekly, services: [API, 'has "quote"'] }, { hdx: port, git: noGit })
    const health = asked.find((a) => a.tool === 'clickstack_service_health')!.args
    expect(health.services).toEqual([API])
    expect(health.where).toBeUndefined()
  })

  test('a retried gather numbers its queries apart', async () => {
    const { port } = hdxFor({})
    const bundle = await gather(weekly, { hdx: port, git: noGit, attempt: 2 })
    expect(bundle.queries[0]?.id).toBe('q2.1')
  })

  test('the git log is cut at 200 lines and says so', () => {
    const many = gitOutput(
      ...Array.from({ length: 30 }, (_, i): [string, string, string, string[]] => [
        `c${i}c${i}c${i}c`,
        '2026-12-02T08:00:00+00:00',
        `commit ${i}`,
        Array.from({ length: 9 }, (_, p) => `src/f${i}-${p}.ts`),
      ]),
    )
    const log = parseGitLog(many)
    expect(log.lines).toBe(200)
    expect(log.truncated).toBe(true)
    expect(log.commits.length).toBeLessThan(30)
    expect(log.commits.reduce((n, c) => n + 1 + c.paths.length, 0)).toBe(200)
    expect(parseGitLog(commits)).toMatchObject({ lines: 7, truncated: false })
  })

  test('a git log that fails is recorded, not fatal', async () => {
    const { port } = hdxFor({})
    const bundle = await gather(weekly, { hdx: port, git: async () => ({ ok: false, error: 'bad object' }) })
    expect(bundle.git).toMatchObject({ available: false, error: 'bad object' })
    expect(bundle.services).toHaveLength(1)
  })

  test('the real git port reads a checkout and refuses a ref that is an option', async () => {
    const own = await gitLog({
      cwd: import.meta.dir,
      ref: 'HEAD',
      since: '2000-01-01T00:00:00Z',
      until: '2100-01-01T00:00:00Z',
    })
    expect(own.ok).toBe(true)
    expect(
      await gitLog({ cwd: import.meta.dir, ref: '--output=/tmp/x', since: '2000-01-01', until: '2100-01-01' }),
    ).toMatchObject({ ok: false })
    expect(await gitLog({ cwd: 'relative', ref: 'HEAD', since: '2000-01-01', until: '2100-01-01' })).toMatchObject({
      ok: false,
    })
  })

  test('sources that cannot be read make the bundle unavailable, with no further call', async () => {
    const { port, asked } = hdxFor({ fail: ['clickstack_list_sources'] })
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(bundle.unavailable).toContain('sources')
    expect(asked).toHaveLength(1)
    expect(decide(bundle).quiet).toBe(false)
  })

  test('a truncated or error answer is a failed read', async () => {
    const port: HdxPort = async (tool) =>
      tool === 'clickstack_list_sources'
        ? { isError: false, text: '{"sources":[{"id":"a","kind":"log"', truncated: true }
        : { isError: true, text: 'bad', truncated: false }
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(bundle.queries[0]).toMatchObject({ ok: false, error: expect.stringContaining('cut') })
    expect(bundle.unavailable).not.toBeNull()
  })
})

// ---- the quiet exit -------------------------------------------------------------------------------------------------------

describe('decide', () => {
  test('no service left: quiet, no traffic', async () => {
    const { port } = hdxFor({ services: [service(API, 3_000), service(MAILER, 120)] })
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(bundle.services).toEqual([])
    expect(decide(bundle)).toEqual({ quiet: true, reason: 'no traffic' })
  })

  test('a quiet weekly: no flag, no alert fire, few anonymous rows; traffic_spike alone is no flag', async () => {
    const { port } = hdxFor({
      services: [service(API, 70_000, ['traffic_spike'])],
      alerts: [{ id: 'a1', name: `${API} errors`, state: 'OK' }],
      history: ['OK', 'OK', 'OK'],
      anonymous: [200, 19],
    })
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(decide(bundle).quiet).toBe(true)
  })

  test.each([
    ['a health flag', { services: [service(API, 70_000, ['latency_up'])] }],
    [
      'an alert fire in its history',
      { alerts: [{ id: 'a1', name: API, state: 'OK' }], history: ['OK', 'ALERT', 'ALERT', 'OK'] },
    ],
    ['an alert firing now', { alerts: [{ id: 'a1', name: API, state: 'ALERT' }], history: ['ALERT'] }],
    ['an anonymous share of 10 %', { anonymous: [200, 20] as [number, number] }],
    ['alerts that cannot be read', { alerts: 'fail' as const }],
    [
      'a covering alert whose history cannot be read',
      { alerts: [{ id: 'a1', name: API, state: 'ALERT' }], failAlertDetail: true },
    ],
    [
      'a covering alert whose detail has no history',
      { alerts: [{ id: 'a1', name: API, state: 'OK' }], failAlertDetail: 'no-history' as const },
    ],
    ['error rows that cannot be counted', { fail: ['clickstack_table'] }],
  ] satisfies [string, World][])('a weekly with %s is not quiet', async (_name, world) => {
    const { port } = hdxFor({ alerts: [], ...world })
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(decide(bundle).quiet).toBe(false)
  })

  const above = trend(SPAN_DAYS_START, [2, 3, 2, 2, 3, 2, 40, 45])
  const flatSecond = trend(SPAN_DAYS_START, [2, 3, 2, 2, 3, 2, 40, 3])

  test('a probe with a flat second read is quiet', async () => {
    const { port } = hdxFor({
      patterns: { [API]: [{ pattern: PATTERN, trend: flatSecond }] },
      spans: { [API]: flatSpans([40, 42, 41, 40, 43, 41, 44, 42]) },
    })
    const bundle = await gather(probe, { hdx: port, git: noGit })
    expect(bundle.services[0]?.patterns?.rows[0]?.standsAbove).toBe(false)
    expect(decide(bundle).quiet).toBe(true)
  })

  test('a probe whose error pattern stands above its baseline on both days is not quiet', async () => {
    const { port } = hdxFor({
      patterns: { [API]: [{ pattern: PATTERN, trend: above }] },
      spans: { [API]: flatSpans([40, 42, 41, 40, 43, 41, 44, 42]) },
    })
    const bundle = await gather(probe, { hdx: port, git: noGit })
    expect(decide(bundle)).toMatchObject({ quiet: false })
  })

  test('a probe whose span p95 stands above its baseline on both days is not quiet', async () => {
    const { port } = hdxFor({
      patterns: { [API]: [] },
      spans: { [API]: flatSpans([40, 42, 41, 40, 43, 41, 180, 190]) },
    })
    const bundle = await gather(probe, { hdx: port, git: noGit })
    expect(bundle.services[0]?.spans?.rows[0]).toMatchObject({ span: 'GET /orders', standsAbove: true })
    expect(decide(bundle).quiet).toBe(false)
  })

  test('a probe whose span read comes back empty is not quiet', async () => {
    const { port } = hdxFor({ patterns: { [API]: [] }, spans: {} })
    const bundle = await gather(probe, { hdx: port, git: noGit })
    expect(decide(bundle).quiet).toBe(false)
  })

  test('more covering alerts than are read leave the run not quiet', async () => {
    const alerts = Array.from({ length: 21 }, (_, i) => ({ id: `a${i}`, name: `${API} alert ${i}`, state: 'OK' }))
    const { port } = hdxFor({ alerts })
    const bundle = await gather(weekly, { hdx: port, git: noGit })
    expect(bundle.services[0]?.alertsUnread).toBe(1)
    expect(decide(bundle).quiet).toBe(false)
  })

  test('a probe that could not read its spans is not quiet', async () => {
    const { port } = hdxFor({ patterns: { [API]: [] }, fail: ['clickstack_timeseries'] })
    const bundle = await gather(probe, { hdx: port, git: noGit })
    expect(decide(bundle).quiet).toBe(false)
  })

  test('the rules of a day read: a part-way last day is scaled, a sliver is left out', () => {
    const points = trend('2026-12-03T00:00:00.000Z', [4, 4, 4, 30]).map((p) => ({
      day: p.ts.slice(0, 10),
      ts: Date.parse(p.ts),
      value: p.count,
    }))
    const halfDay = Date.parse('2026-12-06T12:00:00.000Z')
    expect(dailyReads(points, halfDay, true).at(-1)?.value).toBe(60)
    expect(dailyReads(points, halfDay, false).at(-1)?.value).toBe(30)
    expect(dailyReads(points, Date.parse('2026-12-06T03:00:00.000Z'), true).map((r) => r.day)).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
    ])
    expect(countStandsAbove(dailyReads(points, halfDay, true))).toBe(false)
    const two = [...points.slice(0, 2), { day: 'a', ts: 1, value: 50 }, { day: 'b', ts: 2, value: 50 }].map((p, i) => ({
      ...p,
      ts: points[0]!.ts + i * 86_400_000,
    }))
    expect(countStandsAbove(two)).toBe(true)
    expect(
      p95StandsAbove([
        { value: 40, spans: 400 },
        { value: 41, spans: 400 },
        { value: 42, spans: 400 },
        { value: 100, spans: 400 },
        { value: 105, spans: 400 },
      ]),
    ).toBe(true)
    expect(
      p95StandsAbove([
        { value: 40, spans: 400 },
        { value: 41, spans: 400 },
        { value: 42, spans: 400 },
        { value: 100, spans: 400 },
        { value: 105, spans: 3 },
      ]),
    ).toBe(false)
  })
})

// ---- the workflow ---------------------------------------------------------------------------------------------------------

describe('telemetry-review workflow', () => {
  function entryFor(world: World, git: GitPort = noGit) {
    const { port, asked } = hdxFor(world)
    const registry = {
      call: async (id: string, input: { tool: string; args: Record<string, unknown> }) => {
        expect(id).toBe('hdx.query')
        const out = await port(input.tool, input.args)
        return { env: 'prod', tool: input.tool, ...out }
      },
    }
    return { entry: createTelemetryReview({ registry: registry as never, git }), asked }
  }

  async function run(world: World, request: unknown, git?: GitPort) {
    const { entry, asked } = entryFor(world, git)
    const host = new FakeAgentHost(async () => ({ output: {} }))
    const rt = testRuntime({ schema: db.schema, workflows: [entry.workflow], host })
    await rt.open()
    try {
      const { runId } = await rt.start(entry.workflow, { request }, { purpose: 'build' })
      const result = await rt.wait(runId)
      return { runId, result, host, asked, steps: (await sql.steps(runId)).map((s) => s.step_id) }
    } finally {
      await rt.close()
    }
  }

  test('the module is registered under the workflow id', () => {
    expect(telemetryModule.id).toBe('telemetry-review')
  })

  test('the fixture request and answer parse', () => {
    const request: unknown = fixture.telemetryReview.input
    const answer: unknown = fixture.telemetryReview.output
    expect(TelemetryReviewRequest.parse(request)).toEqual(request as never)
    expect(TelemetryReviewAnswer.parse(answer)).toEqual(answer as never)
    expect(TelemetryReviewInput.safeParse({ request: fixture.telemetryReview.input }).success).toBe(true)
  })

  test('the answer refuses an eleventh finding, a type outside the five and a fix with no paths', () => {
    const answer = fixture.telemetryReview.output
    const parse = (next: unknown) => TelemetryReviewAnswer.safeParse(next).success
    const finding = answer.findings[0]!
    expect(parse({ ...answer, findings: Array(11).fill(finding) })).toBe(false)
    expect(parse({ ...answer, findings: [{ ...finding, type: 'other' }] })).toBe(false)
    expect(parse({ ...answer, findings: [{ ...finding, type: 'fix', paths: [] }] })).toBe(false)
    expect(parse({ ...answer, status: 'quiet' })).toBe(false)
  })

  test('a service under 500 requests a day ends quiet, and no agent session was opened', async () => {
    const { result, host, steps } = await run({ services: [service(API, 3_000)] }, weekly)
    expect(result.output).toEqual({
      status: 'quiet',
      findings: [],
      read: { services: [], queries: 2 },
      reason: 'no traffic',
    })
    expect(host.sessions.size).toBe(0)
    expect(steps).toEqual(['gather'])
  })

  test('a probe with a flat second read ends quiet with no session', async () => {
    const { result, host } = await run(
      {
        patterns: {
          [API]: [{ pattern: PATTERN, trend: trend('2026-11-28T00:00:00.000Z', [2, 3, 2, 2, 3, 2, 40, 3]) }],
        },
        spans: { [API]: flatSpans([40, 42, 41, 40, 43, 41, 44, 42]) },
      },
      probe,
    )
    expect(result.output).toMatchObject({ status: 'quiet', findings: [], read: { services: [API] } })
    expect(host.sessions.size).toBe(0)
  })

  test('a quiet weekly ends quiet with no session', async () => {
    const { result, host } = await run({ alerts: [], anonymous: [200, 4] }, weekly)
    expect(result.output).toMatchObject({ status: 'quiet', findings: [], read: { services: [API] } })
    expect(TelemetryReviewAnswer.safeParse(result.output).success).toBe(true)
    expect(host.sessions.size).toBe(0)
  })

  test('a run that is not quiet ends unavailable until the review step is built', async () => {
    const { result, host } = await run({ services: [service(API, 70_000, ['new_errors'])], alerts: [] }, weekly)
    expect(result.output).toMatchObject({
      status: 'unavailable',
      findings: [],
      reason: 'telemetry unavailable: review step not built',
    })
    expect(host.sessions.size).toBe(0)
  })

  test('telemetry that cannot be read ends unavailable with the cause', async () => {
    const { result } = await run({ fail: ['clickstack_list_sources'] }, weekly)
    expect(result.output).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('telemetry unavailable: the trace and log sources'),
    })
  })
})
