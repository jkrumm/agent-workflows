import { afterAll, afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { defineWorkflow, type Middleware, type Runtime } from '@agent-workflows/runtime'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { z } from 'zod'
import {
  type CapDecision,
  DEFAULT_CEILING,
  type LimitDecision,
  type Metrics,
  RunawayCapExceeded,
  type RunawayCapOptions,
  runawayCap,
} from '../src/index.ts'
import {
  captureLogger,
  costUsage,
  freshSchema,
  inspector,
  p95,
  PG_URL,
  seedRuns,
  testRuntime,
  until,
} from './support.ts'

const db = freshSchema('lim_cap')
const sql = inspector(db.schema)
const open: { close(): Promise<void> }[] = []
const runtimes: Runtime[] = []

// One runtime at a time on the schema: an open one would claim the next test's runs without its middleware.
// The rules close here too: each holds a pool of its own, and left open to the end of the file they were 20 idle
// connections at once, of the 100 CI's server allows the whole suite.
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.close()
  for (const o of open.splice(0).reverse()) await o.close()
})

afterAll(async () => {
  await sql.close()
  await db.drop()
})

/** The rule plus a spy that keeps what its `stepPre` threw (the runtime wraps it into the step's error). */
function capWithSpy(options: Partial<RunawayCapOptions> = {}) {
  const decisions: LimitDecision[] = []
  const thrown: unknown[] = []
  const logger = captureLogger()
  const cap = runawayCap({
    connectionString: PG_URL,
    schema: db.schema,
    logger,
    onDecision: (d) => decisions.push(d),
    ...options,
  })
  open.push(cap)
  const spied: Middleware = {
    ...cap,
    stepPre: async (args) => {
      try {
        await cap.stepPre?.(args)
      } catch (err) {
        thrown.push(err)
        throw err
      }
    },
  }
  return { cap, spied, decisions, thrown, logger }
}

async function started(rt: Runtime) {
  await rt.open()
  runtimes.push(rt)
  return rt
}

const costInput = z.object({ cost: z.number() })
const empty = z.object({})

const threeSteps = (id: string) =>
  defineWorkflow({
    id,
    version: 'v1',
    input: costInput,
    output: empty,
    async run(ctx, { cost }) {
      await ctx.step('a', (s) => {
        s.addUsage(costUsage(cost, 1000))
        return 1
      })
      await ctx.step('b', () => 2)
      await ctx.step('c', () => 3)
      return {}
    },
  })

describe('runaway cap', () => {
  const learned = threeSteps('cap.learned')
  const history: Metrics[] = Array.from({ length: 30 }, (_, i) => ({
    cost: 0.01 * (i + 1),
    tokens: 1000 * (i + 1),
    wallMs: 1000 * (i + 1),
    steps: (i % 5) + 1,
  }))

  test('the cap is factor × p95 of the workflow own done runs', async () => {
    await started(testRuntime({ schema: db.schema, workflows: [learned] }))
    await seedRuns(sql.pool, db.schema, 'cap.learned', history)
    // Ignored: failed runs and other workflows.
    const huge = { cost: 1000, tokens: 1e9, wallMs: 1e8, steps: 400 }
    await seedRuns(sql.pool, db.schema, 'cap.learned', [huge, huge], { status: 'failed' })
    await seedRuns(
      sql.pool,
      db.schema,
      'cap.other',
      Array.from({ length: 25 }, () => huge),
    )

    const { cap } = capWithSpy()
    const caps = await cap.caps('cap.learned')
    expect(caps.basis.tree).toEqual({ kind: 'learned', sample: 30, factor: 10 })
    expect(caps.basis.steps).toEqual({ kind: 'learned', sample: 30, factor: 10 })
    expect(caps.p95.cost).toBeCloseTo(p95(history.map((h) => h.cost)), 6)
    expect(caps.values.cost).toBeCloseTo(10 * p95(history.map((h) => h.cost)), 6)
    expect(caps.values.tokens).toBeCloseTo(10 * p95(history.map((h) => h.tokens)), 3)
    expect(caps.values.wallMs).toBeCloseTo(10 * p95(history.map((h) => h.wallMs)), 0)
    expect(caps.values.steps).toBeCloseTo(10 * p95(history.map((h) => h.steps)), 6)

    const cheaper = runawayCap({ connectionString: PG_URL, schema: db.schema, factor: 3, logger: captureLogger() })
    open.push(cheaper)
    expect((await cheaper.caps('cap.learned')).values.cost).toBeCloseTo(3 * p95(history.map((h) => h.cost)), 6)
  })

  test('minSamples raises the sample minimum of one workflow: below it the static ceiling holds', async () => {
    await started(testRuntime({ schema: db.schema, workflows: [learned] }))
    await seedRuns(sql.pool, db.schema, 'cap.learned', history)
    const override = runawayCap({
      connectionString: PG_URL,
      schema: db.schema,
      minSamples: { 'cap.learned': 100 },
      logger: captureLogger(),
    })
    open.push(override)
    expect((await override.caps('cap.learned')).basis.tree).toMatchObject({
      kind: 'static',
      reason: 'below_sample_minimum',
    })
    // another workflow keeps the default minimum of 20
    await seedRuns(sql.pool, db.schema, 'cap.other', history)
    expect((await override.caps('cap.other')).basis.tree).toMatchObject({ kind: 'learned' })
  })

  test('a run past the cap stops at the next step with RunawayCapExceeded; a normal run passes', async () => {
    const { cap, spied, decisions, thrown, logger } = capWithSpy()
    const rt = await started(testRuntime({ schema: db.schema, workflows: [learned], middleware: [spied] }))
    const costCap = (await cap.caps('cap.learned')).values.cost

    const normal = await rt.wait((await rt.start(learned, { cost: 0.2 }, { purpose: 'test' })).runId)
    expect(normal.status).toBe('done')

    const runaway = await rt.wait((await rt.start(learned, { cost: costCap + 1 }, { purpose: 'test' })).runId)
    expect(runaway.status).toBe('failed')
    expect(runaway.error?.kind).toBe('step_failed')
    const b = await sql.step(runaway.runId, 'b')
    expect(b?.status).toBe('failed')
    expect(b?.error_kind).toBe('middleware')
    expect(String(b?.error)).toContain('runaway cap: cost')
    expect(await sql.step(runaway.runId, 'c')).toBeUndefined()

    expect(thrown).toHaveLength(1)
    const err = thrown[0] as RunawayCapExceeded
    expect(err).toBeInstanceOf(RunawayCapExceeded)
    expect(err.metric).toBe('cost')
    expect(err.observed).toBeCloseTo(costCap + 1, 6)
    expect(err.cap).toBeCloseTo(costCap, 6)

    const refused = decisions.filter((d): d is CapDecision => d.rule === 'runaway-cap' && !d.allowed)
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ runId: runaway.runId, stepId: 'b', exceeded: 'cost', hook: 'stepPre' })
    expect(logger.lines.some((l) => l.message === 'runaway cap exceeded')).toBe(true)
  })

  test('below the sample minimum the static ceiling applies', async () => {
    const fiveSteps = defineWorkflow({
      id: 'cap.static',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('s1', () => 1)
        await ctx.step('s2', () => 2)
        await ctx.step('s3', () => 3)
        await ctx.step('s4', () => 4)
        await ctx.step('s5', () => 5)
        return {}
      },
    })
    await seedRuns(
      sql.pool,
      db.schema,
      'cap.static',
      Array.from({ length: 5 }, () => ({ cost: 0, tokens: 0, wallMs: 10, steps: 1 })),
    )
    const { cap, spied, thrown } = capWithSpy({ ceilings: { 'cap.static': { steps: 3 } } })
    const caps = await cap.caps('cap.static')
    const below = { kind: 'static', sample: 5, reason: 'below_sample_minimum' } as const
    expect(caps.basis).toEqual({ tree: below, steps: below })
    expect(caps.values).toEqual({ ...DEFAULT_CEILING, steps: 3 })
    expect((await cap.caps('cap.unknown')).values).toEqual(DEFAULT_CEILING)

    const rt = await started(testRuntime({ schema: db.schema, workflows: [fiveSteps], middleware: [spied] }))
    const result = await rt.wait((await rt.start(fiveSteps, {}, { purpose: 'test' })).runId)
    expect(result.status).toBe('failed')
    expect(thrown[0]).toMatchObject({ metric: 'steps', observed: 4, cap: 3 })
    expect((await sql.step(result.runId, 's4'))?.status).toBe('failed')
  })

  test('below the sample minimum the default ceiling stops no run for its cost', async () => {
    const wf = threeSteps('cap.no-cost-ceiling')
    await seedRuns(sql.pool, db.schema, wf.id, history.slice(0, 19))
    const { cap, spied, decisions, thrown } = capWithSpy()
    expect((await cap.caps(wf.id)).basis.tree).toMatchObject({ kind: 'static', sample: 19 })
    const rt = await started(testRuntime({ schema: db.schema, workflows: [wf], middleware: [spied] }))
    const result = await rt.wait((await rt.start(wf, { cost: 100 }, { purpose: 'test' })).runId)
    expect(result.status).toBe('done')
    expect(thrown).toHaveLength(0)
    const last = decisions.findLast((d): d is CapDecision => d.rule === 'runaway-cap')
    expect(last).toMatchObject({ allowed: true, observed: { cost: 100 }, basis: { tree: { kind: 'static' } } })
  })

  test('the default ceiling still stops a run past 500 steps or 3 hours', async () => {
    const cap = runawayCap({ connectionString: PG_URL, schema: db.schema, logger: captureLogger() })
    open.push(cap)
    const info = (runId: string) => ({
      runId,
      workflowId: 'cap.defaults',
      version: 'v1',
      purpose: 'test',
      parentId: null,
      rootId: runId,
      input: {},
      traceparent: null,
      resume: false,
    })
    const step = (runId: string, stepId: string) => ({
      runId,
      workflowId: 'cap.defaults',
      version: 'v1',
      stepId,
      kind: 'code' as const,
      attempt: 1,
      startedAt: new Date(),
      status: 'running' as const,
      replay: false,
    })
    await cap.runPre?.(info('defaults-steps'))
    for (let i = 1; i <= 500; i++) await cap.stepPre?.(step('defaults-steps', `s${i}`))
    expect(() => cap.stepPre?.(step('defaults-steps', 's501'))).toThrow(
      expect.objectContaining({ name: 'RunawayCapExceeded', metric: 'steps', cap: 500 }),
    )
    const start = Date.now()
    try {
      setSystemTime(new Date(start))
      await cap.runPre?.(info('defaults-wall'))
      setSystemTime(new Date(start + 3 * 60 * 60 * 1000 + 1000))
      expect(() => cap.stepPre?.(step('defaults-wall', 'a'))).toThrow(
        expect.objectContaining({ name: 'RunawayCapExceeded', metric: 'wallMs', cap: 3 * 60 * 60 * 1000 }),
      )
    } finally {
      setSystemTime()
    }
  })

  test('a resumed run counts what it already spent', async () => {
    let block = true
    const resumable = defineWorkflow({
      id: 'cap.resume',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('a', (s) => {
          s.addUsage(costUsage(0.6))
          return 1
        })
        await ctx.step('b', async (s) => {
          // Cut off by the shutdown before it spent anything.
          if (block)
            await new Promise((_, reject) => s.signal.addEventListener('abort', () => reject(s.signal.reason)))
          s.addUsage(costUsage(0.6))
          return 2
        })
        await ctx.step('c', () => 3)
        return {}
      },
    })
    const ceilings = { 'cap.resume': { cost: 1 } }
    const first = capWithSpy({ ceilings })
    const rt1 = testRuntime({ schema: db.schema, workflows: [resumable], middleware: [first.spied] })
    await rt1.open()
    const { runId } = await rt1.start(resumable, {}, { purpose: 'test' })
    await until(async () => (await sql.step(runId, 'b'))?.status === 'running', 'step b running')
    await rt1.close()
    // Downtime before the resume is not wall time of the run.
    await Bun.sleep(300)

    block = false
    const second = capWithSpy({ ceilings })
    const rt2 = await started(testRuntime({ schema: db.schema, workflows: [resumable], middleware: [second.spied] }))
    const result = await rt2.wait(runId)
    expect(result.status).toBe('failed')

    const seen = second.decisions.filter((d): d is CapDecision => d.rule === 'runaway-cap')
    expect(seen.map((d) => d.stepId)).toEqual(['b', 'c'])
    // The re-run of b already sees a's 0.6 and both journal rows.
    expect(seen[0]?.observed).toMatchObject({ cost: 0.6, steps: 2 })
    expect(seen[0]?.allowed).toBe(true)
    expect(seen[0]?.observed.wallMs).toBeLessThan(300)
    expect(second.thrown[0]).toMatchObject({ metric: 'cost', cap: 1 })
    expect((second.thrown[0] as RunawayCapExceeded).observed).toBeCloseTo(1.2, 6)
    expect((await sql.step(runId, 'c'))?.error).toContain('runaway cap: cost')
  })

  test('a resumed step counts what a shutdown booked once', async () => {
    let entered = 0
    let resumed = false
    const wf = defineWorkflow({
      id: 'cap.booked',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('a', async (s) => {
          entered++
          if (resumed) return 1
          s.addUsage(costUsage(0.6))
          await new Promise((_, reject) => s.signal.addEventListener('abort', () => reject(s.signal.reason)))
          return 1
        })
        return {}
      },
    })
    const options = { ceilings: { 'cap.booked': { cost: 1 } } }
    const rt1 = testRuntime({ schema: db.schema, workflows: [wf], middleware: [capWithSpy(options).spied] })
    await rt1.open()
    const { runId } = await rt1.start(wf, {}, { purpose: 'test' })
    await until(() => entered === 1, 'in the step')
    await rt1.close()
    resumed = true
    const rt2 = await started(
      testRuntime({ schema: db.schema, workflows: [wf], middleware: [capWithSpy(options).spied] }),
    )
    // 0.6 booked, under a cap of 1: counted twice it would be 1.2 and refused.
    expect((await rt2.wait(runId, { pollMs: 20 })).status).toBe('done')
    expect(Number((await sql.step(runId, 'a'))?.cost)).toBeCloseTo(0.6, 9)
  })

  test('wall time is watched in toolPre: RunawayCapExceeded fails the agent step and aborts its session', async () => {
    const host = new FakeAgentHost(async (session) => {
      await session.sleep(400, 50)
      await session.tool('read', { path: 'x' }, { ok: true })
      return { output: { done: true } }
    })
    const agentic = defineWorkflow({
      id: 'cap.tool',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.agent('think', { agent: 'worker', prompt: 'go' })
        await ctx.step('after', () => 1)
        return {}
      },
    })
    const { spied, decisions, logger } = capWithSpy({ ceilings: { 'cap.tool': { wallMs: 300 } } })
    const rtLogger = captureLogger()
    const rt = await started(
      testRuntime({ schema: db.schema, workflows: [agentic], host, middleware: [spied], logger: rtLogger }),
    )
    const result = await rt.wait((await rt.start(agentic, {}, { purpose: 'test' })).runId)
    const fromTool = decisions.find((d): d is CapDecision => d.rule === 'runaway-cap' && d.hook === 'toolPre')
    expect(fromTool).toMatchObject({ allowed: false, exceeded: 'wallMs', stepId: 'think' })
    expect(logger.lines.filter((l) => l.message === 'runaway cap exceeded').length).toBeGreaterThanOrEqual(1)
    // A throwing toolPre fails the step it runs in (runtime ToolRefused): the agent step itself stops, with the
    // cap's kind, without a retry, and its session is aborted; the step after it never runs.
    expect(rtLogger.lines.some((l) => l.message === 'toolPre threw')).toBe(false)
    expect(result).toMatchObject({ status: 'failed', error: { kind: 'step_failed' } })
    const think = await sql.step(result.runId, 'think')
    expect(think).toMatchObject({ status: 'failed', error_kind: 'middleware', attempts: 1 })
    expect(String(think?.error)).toContain('runaway cap: wallMs')
    expect(host.count('abort')).toBe(1)
    expect(await sql.step(result.runId, 'after')).toBeUndefined()
  })

  test('an agent step is stopped mid-step at 10 × the p95 wall time of the workflow own done runs', async () => {
    const history: Metrics[] = Array.from({ length: 25 }, (_, i) => ({
      cost: 0.01,
      tokens: 1000,
      wallMs: 10 + i,
      steps: 1,
    }))
    const agentic = (id: string) =>
      defineWorkflow({
        id,
        version: 'v1',
        input: empty,
        output: empty,
        async run(ctx) {
          await ctx.agent('think', { agent: 'worker', prompt: 'go' })
          return {}
        },
      })
    const wf = agentic('cap.agent-learned')
    await seedRuns(sql.pool, db.schema, wf.id, history)
    const { cap, spied, decisions } = capWithSpy({ floor: { wallMs: 1 } })
    const wallCap = (await cap.caps(wf.id)).values.wallMs
    expect(wallCap).toBeCloseTo(10 * p95(history.map((h) => h.wallMs)), 0)
    // Under the cap the agent step finishes; past it the first tool event stops the step (the session is aborted).
    const run = async (sleepMs: number) => {
      const host = new FakeAgentHost(async (session) => {
        await session.sleep(sleepMs, 25)
        await session.tool('read', { path: 'x' }, { ok: true })
        return { output: { done: true } }
      })
      const rt = await started(testRuntime({ schema: db.schema, workflows: [wf], host, middleware: [spied] }))
      const result = await rt.wait((await rt.start(wf, {}, { purpose: 'test' })).runId)
      await rt.close()
      runtimes.splice(runtimes.indexOf(rt), 1)
      return { result, host }
    }
    const normal = await run(0)
    expect(normal.result.status).toBe('done')
    const runaway = await run(Math.ceil(wallCap) + 300)
    expect(runaway.result).toMatchObject({ status: 'failed', error: { kind: 'step_failed' } })
    expect(runaway.host.count('abort')).toBe(1)
    expect(await sql.step(runaway.result.runId, 'think')).toMatchObject({ status: 'failed', error_kind: 'middleware' })
    expect(decisions.find((d): d is CapDecision => d.rule === 'runaway-cap' && d.hook === 'toolPre')).toMatchObject({
      allowed: false,
      exceeded: 'wallMs',
      stepId: 'think',
      basis: { tree: { kind: 'learned', sample: 25, factor: 10 } },
    })
  })

  test('a history read failure falls back to the static ceiling without failing the run', async () => {
    const logger = captureLogger()
    const cap = runawayCap({ connectionString: PG_URL, schema: 'agw_t_lim_missing_schema', logger })
    open.push(cap)
    const caps = await cap.caps('cap.anything')
    const unavailable = { kind: 'static', sample: 0, reason: 'history_unavailable' } as const
    expect(caps.basis).toEqual({ tree: unavailable, steps: unavailable })
    expect(caps.values).toEqual(DEFAULT_CEILING)
    expect(logger.lines[0]?.message).toContain('history read failed')
  })
})

describe('runaway cap, history, hot path and trees', () => {
  const runArgs = (runId: string, workflowId: string, resume: boolean) => ({
    runId,
    workflowId,
    version: 'v1',
    purpose: 'test',
    parentId: null,
    rootId: runId,
    input: {},
    traceparent: null,
    resume,
  })
  const stepArgs = (runId: string, stepId: string, workflowId: string) => ({
    runId,
    workflowId,
    version: 'v1',
    stepId,
    kind: 'code' as const,
    attempt: 1,
    startedAt: new Date(),
    status: 'running' as const,
    replay: false,
  })
  const quiet = (options: Partial<RunawayCapOptions> = {}) => {
    const decisions: CapDecision[] = []
    const logger = captureLogger()
    const cap = runawayCap({
      connectionString: PG_URL,
      schema: db.schema,
      logger,
      onDecision: (d) => {
        if (d.rule === 'runaway-cap') decisions.push(d)
      },
      ...options,
    })
    open.push(cap)
    return { cap, decisions, logger }
  }

  test('the p95 is taken over the latest window of done runs only', async () => {
    const old = { cost: 9, tokens: 9e6, wallMs: 9e6, steps: 9 }
    const recent = { cost: 0.1, tokens: 1000, wallMs: 1000, steps: 2 }
    await seedRuns(sql.pool, db.schema, 'cap.window', Array(30).fill(old), { ageDays: 10 })
    await seedRuns(sql.pool, db.schema, 'cap.window', Array(25).fill(recent), { ageDays: 1 })
    const { cap } = quiet({ window: 25 })
    const caps = await cap.caps('cap.window')
    expect(caps.basis.tree).toEqual({ kind: 'learned', sample: 25, factor: 10 })
    expect(caps.p95).toEqual({ cost: 0.1, tokens: 1000, wallMs: 1000, steps: 2 })
  })

  test('a slow or unreachable journal never stalls the step hooks', async () => {
    const { cap, decisions } = quiet({
      connectionString: 'postgres://nobody:nothing@10.255.255.1:5432/none',
      queryTimeoutMs: 300,
    })
    await cap.runPre?.(runArgs('slow-1', 'cap.slow', false))
    const started = performance.now()
    await cap.stepPre?.(stepArgs('slow-1', 'a', 'cap.slow'))
    await cap.toolPre?.({ runId: 'slow-1', stepId: 'a', callId: 'c1', tool: 'read' })
    expect(performance.now() - started).toBeLessThan(50)
    expect(decisions[0]?.basis.tree).toEqual({ kind: 'static', sample: 0, reason: 'history_pending' })
    expect(decisions[0]?.caps).toEqual(DEFAULT_CEILING)
    expect((await cap.caps('cap.slow')).basis.tree).toMatchObject({ reason: 'history_unavailable' })
  })

  test('stale caps are served at once while a refresh runs in the background', async () => {
    const base = { cost: 0.1, tokens: 1000, wallMs: 1000, steps: 2 }
    await seedRuns(sql.pool, db.schema, 'cap.swr', Array(20).fill(base), { ageDays: 2 })
    const { cap, decisions } = quiet({ ttlMs: 1 })
    expect((await cap.caps('cap.swr')).values.cost).toBeCloseTo(1, 6)
    await seedRuns(sql.pool, db.schema, 'cap.swr', Array(20).fill({ ...base, cost: 1 }), { ageDays: 1 })
    await Bun.sleep(5)
    const before = cap.queries
    await cap.runPre?.(runArgs('swr-1', 'cap.swr', false))
    await cap.stepPre?.(stepArgs('swr-1', 'a', 'cap.swr'))
    expect(decisions[0]?.caps.cost).toBeCloseTo(1, 6)
    expect(cap.queries).toBe(before + 1)
    expect((await cap.caps('cap.swr')).values.cost).toBeCloseTo(10, 6)
  })

  test('a failed load is never cached; concurrent loads of a run share one read', async () => {
    const broken = quiet({ schema: 'agw_t_lim_missing_schema' })
    await broken.cap.runPre?.(runArgs('gone-1', 'cap.load', true))
    const after = broken.cap.queries
    await broken.cap.stepPre?.(stepArgs('gone-1', 'a', 'cap.load'))
    expect(broken.cap.queries).toBe(after + 1)
    expect(broken.decisions).toEqual([])

    await seedRuns(sql.pool, db.schema, 'cap.load', [{ cost: 0.3, tokens: 10, wallMs: 100, steps: 2 }])
    const { rows } = await sql.pool.query<{ id: string }>(
      `select id from "${db.schema}".runs where workflow = 'cap.load'`,
    )
    const runId = rows[0]?.id ?? ''
    const { cap, decisions } = quiet()
    await cap.caps('cap.load')
    const before = cap.queries
    await Promise.all([cap.runPre?.(runArgs(runId, 'cap.load', true)), cap.runPre?.(runArgs(runId, 'cap.load', true))])
    expect(cap.queries).toBe(before + 1)
    await cap.stepPre?.(stepArgs(runId, 'x', 'cap.load'))
    expect(decisions[0]?.observed).toMatchObject({ cost: 0.3, steps: 3 })
  })

  test('fan-out: cost, tokens and wall time are capped per root tree, steps per run', async () => {
    const child = defineWorkflow({
      id: 'cap.child',
      version: 'v1',
      input: z.object({ i: z.number() }),
      output: empty,
      async run(ctx) {
        await ctx.step('spend', (s) => {
          s.addUsage(costUsage(0.3, 100))
          return 1
        })
        await ctx.step('tail', () => 2)
        return {}
      },
    })
    const parent = defineWorkflow({
      id: 'cap.parent',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.workflow('fan', child, [{ i: 0 }, { i: 1 }, { i: 2 }])
        await ctx.step('spend', (s) => {
          s.addUsage(costUsage(0.3, 100))
          return 1
        })
        await ctx.step('after', () => 2)
        return {}
      },
    })
    const { spied, decisions, thrown } = capWithSpy({ ceilings: { 'cap.parent': { cost: 1, steps: 3 } } })
    const rt = await started(testRuntime({ schema: db.schema, workflows: [parent, child], middleware: [spied] }))
    const result = await rt.wait((await rt.start(parent, {}, { purpose: 'test' })).runId)
    expect(result.status).toBe('failed')
    expect((await sql.step(result.runId, 'after'))?.error).toContain('runaway cap: cost')
    expect(thrown).toHaveLength(1)
    expect(thrown[0]).toMatchObject({ metric: 'cost', cap: 1 })
    expect((thrown[0] as RunawayCapExceeded).observed).toBeCloseTo(1.2, 6)

    const seen = decisions.filter((d): d is CapDecision => d.rule === 'runaway-cap')
    const childDecisions = seen.filter((d) => d.workflowId === 'cap.child')
    expect(childDecisions).toHaveLength(6)
    expect(childDecisions.every((d) => d.rootId === result.runId && d.observed.steps <= 2)).toBe(true)
    // Children are capped by the root's tree caps; their own step counts by their own workflow.
    expect(childDecisions.every((d) => d.caps.cost === 1 && d.caps.steps === DEFAULT_CEILING.steps)).toBe(true)
    const after = seen.find((d) => d.stepId === 'after')
    expect(after?.observed.steps).toBe(3)
    expect(after?.observed.tokens).toBe(400)
  })

  test('tree spend is summed from the steps: rolled-up run costs never count a grandchild twice', async () => {
    const leaf = defineWorkflow({
      id: 'cap.gc.leaf',
      version: 'v1',
      input: z.object({ i: z.number() }),
      output: empty,
      async run(ctx) {
        await ctx.step('spend', (s) => {
          s.addUsage(costUsage(0.001, 1))
          return 1
        })
        return {}
      },
    })
    const mid = defineWorkflow({
      id: 'cap.gc.mid',
      version: 'v1',
      input: z.object({ i: z.number() }),
      output: empty,
      async run(ctx) {
        await ctx.step('spend', (s) => {
          s.addUsage(costUsage(0.01, 10))
          return 1
        })
        await ctx.workflow('leaves', leaf, [{ i: 0 }, { i: 1 }])
        return {}
      },
    })
    const top = defineWorkflow({
      id: 'cap.gc.top',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('spend', (s) => {
          s.addUsage(costUsage(0.1, 100))
          return 1
        })
        await ctx.workflow('mids', mid, [{ i: 0 }, { i: 1 }])
        return {}
      },
    })
    const rt = await started(testRuntime({ schema: db.schema, workflows: [top, mid, leaf] }))
    const { runId } = await rt.start(top, {}, { purpose: 'test' })
    expect((await rt.wait(runId)).status).toBe('done')
    // What the run record writes (each run: its own steps plus its direct children's records), bottom up.
    for (const depth of [2, 1, 0]) {
      await sql.pool.query(
        `update "${db.schema}".runs r set cost = coalesce((select sum(cost) from "${db.schema}".steps where run_id = r.id), 0)
           + coalesce((select sum(cost) from "${db.schema}".runs c where c.parent_id = r.id), 0)
         where r.root_id = $1 and array_length(string_to_array(r.id, '/'), 1) = $2`,
        [runId, 1 + 2 * depth],
      )
    }
    const total = 0.1 + 2 * (0.01 + 2 * 0.001)
    expect(Number((await sql.run(runId))?.cost)).toBeCloseTo(total, 12)

    const { cap, decisions } = quiet({ minSample: 1 })
    expect((await cap.caps('cap.gc.top')).p95).toMatchObject({ cost: total, tokens: 100 + 2 * (10 + 2 * 1) })
    // A grandchild resumed: it and its tree, read from the journal, once each.
    const grandchildId = `${runId}/mids/1/leaves/0`
    await cap.runPre?.({ ...runArgs(grandchildId, 'cap.gc.leaf', true), parentId: `${runId}/mids/1`, rootId: runId })
    await cap.stepPre?.(stepArgs(grandchildId, 'again', 'cap.gc.leaf'))
    expect(decisions[0]?.rootId).toBe(runId)
    expect(decisions[0]?.observed.cost).toBeCloseTo(total, 12)
    expect(decisions[0]?.observed.steps).toBe(2)
  })

  test('a parented start (an eval case run) is a tree of its own', async () => {
    const { cap, decisions } = quiet()
    await cap.runPre?.({ ...runArgs('case-1', 'cap.case', false), parentId: 'eval-1' })
    await cap.stepPre?.(stepArgs('case-1', 'a', 'cap.case'))
    expect(decisions[0]).toMatchObject({ rootId: 'case-1', observed: { cost: 0, steps: 1 } })
  })

  test('unpriced usage is surfaced in the decision', async () => {
    const unpriced = defineWorkflow({
      id: 'cap.unpriced',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('a', (s) => {
          s.addUsage({ tokens: { input: 500, output: 0, cacheRead: 0, reasoning: 0 } })
          return 1
        })
        await ctx.step('b', () => 2)
        return {}
      },
    })
    const { spied, decisions } = capWithSpy()
    const rt = await started(testRuntime({ schema: db.schema, workflows: [unpriced], middleware: [spied] }))
    expect((await rt.wait((await rt.start(unpriced, {}, { purpose: 'test' })).runId)).status).toBe('done')
    const b = decisions.find((d): d is CapDecision => d.rule === 'runaway-cap' && d.stepId === 'b')
    expect(b).toMatchObject({ unpricedCalls: 1, observed: { cost: 0, tokens: 500 } })
  })

  test('a throwing onDecision sink never fails a run', async () => {
    const wf = threeSteps('cap.sink')
    const logger = captureLogger()
    const cap = runawayCap({
      connectionString: PG_URL,
      schema: db.schema,
      logger,
      onDecision: () => {
        throw new Error('sink down')
      },
    })
    open.push(cap)
    const rt = await started(testRuntime({ schema: db.schema, workflows: [wf], middleware: [cap] }))
    expect((await rt.wait((await rt.start(wf, { cost: 0.01 }, { purpose: 'test' })).runId)).status).toBe('done')
    expect(logger.lines.filter((l) => l.message === 'onDecision threw; ignored')).toHaveLength(3)
  })
})

describe('runaway cap, runPost interleaving', () => {
  test('after runPost a step or tool hook neither throws nor re-flags the ended run', async () => {
    const decisions: LimitDecision[] = []
    const cap = runawayCap({
      connectionString: PG_URL,
      schema: db.schema,
      logger: captureLogger(),
      ceilings: { 'cap.ended': { wallMs: 0, steps: 0 } },
      onDecision: (d) => decisions.push(d),
    })
    open.push(cap)
    const info = {
      runId: 'ended-1',
      workflowId: 'cap.ended',
      version: 'v1',
      purpose: 'test',
      parentId: null,
      rootId: 'ended-1',
      input: {},
      traceparent: null,
    }
    await cap.runPre?.({ ...info, resume: false })
    await Bun.sleep(5)
    const tool = { runId: 'ended-1', stepId: 'a', callId: 'c1', tool: 'read' }
    // Over the cap while live: the first toolPre throws and flags the run.
    expect(() => cap.toolPre?.(tool)).toThrow(RunawayCapExceeded)
    await cap.runPost?.({
      ...info,
      status: 'failed',
      output: null,
      error: null,
      startedAt: null,
      finishedAt: new Date(),
    })
    const count = decisions.length
    expect(cap.toolPre?.(tool)).toBeUndefined()
    const step = {
      runId: 'ended-1',
      workflowId: 'cap.ended',
      version: 'v1',
      stepId: 'b',
      kind: 'code' as const,
      attempt: 1,
      startedAt: new Date(),
      status: 'running' as const,
      replay: false,
    }
    // Unknown after runPost: passes (a background load finds the run row gone and caches nothing).
    expect(cap.stepPre?.(step)).toBeUndefined()
    await Bun.sleep(50)
    expect(cap.toolPre?.(tool)).toBeUndefined()
    expect(decisions).toHaveLength(count)
  })
})

describe('runaway cap, while an agent step runs', () => {
  const agentic = (id: string) =>
    defineWorkflow({
      id,
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.agent('think', { agent: 'worker', prompt: 'go' })
        await ctx.step('after', () => 1)
        return {}
      },
    })

  test('a step that calls no tool is aborted at the wall ceiling by the runtime timer', async () => {
    const wf = agentic('cap.live-wall')
    // Quiet for far longer than the ceiling; only the timer can reach it (no tool event, no usage report).
    const host = new FakeAgentHost(async (session) => {
      await session.sleep(5000, 25)
      return { output: { done: true } }
    })
    const { spied, decisions } = capWithSpy({ ceilings: { [wf.id]: { wallMs: 300 } } })
    const rt = await started(
      testRuntime({ schema: db.schema, workflows: [wf], host, middleware: [spied], liveCheckMs: 25 }),
    )
    const t0 = Date.now()
    const result = await rt.wait((await rt.start(wf, {}, { purpose: 'test' })).runId)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(result).toMatchObject({ status: 'failed', error: { kind: 'step_failed' } })
    const think = await sql.step(result.runId, 'think')
    expect(think).toMatchObject({ status: 'failed', error_kind: 'middleware', attempts: 1 })
    expect(String(think?.error)).toContain('stepLive refused')
    expect(String(think?.error)).toContain('runaway cap: wallMs')
    expect(host.count('abort')).toBe(1)
    expect(await sql.step(result.runId, 'after')).toBeUndefined()
    expect(decisions.find((d): d is CapDecision => d.rule === 'runaway-cap' && d.hook === 'stepLive')).toMatchObject({
      allowed: false,
      exceeded: 'wallMs',
      stepId: 'think',
    })
  })

  test('a usage report over the cost cap aborts the step, with the timer off', async () => {
    const wf = agentic('cap.live-cost')
    const host = new FakeAgentHost(async (session) => {
      await session.attached
      session.usage(costUsage(0.2, 100))
      await session.sleep(50)
      session.usage(costUsage(0.9, 900)) // cumulative: the session now holds 0.9
      await session.sleep(5000, 25)
      return { output: { done: true } }
    })
    const { spied, decisions } = capWithSpy({ ceilings: { [wf.id]: { cost: 0.5 } } })
    const rt = await started(
      testRuntime({ schema: db.schema, workflows: [wf], host, middleware: [spied], liveCheckMs: null }),
    )
    const result = await rt.wait((await rt.start(wf, {}, { purpose: 'test' })).runId)
    expect(result).toMatchObject({ status: 'failed', error: { kind: 'step_failed' } })
    expect(String((await sql.step(result.runId, 'think'))?.error)).toContain('runaway cap: cost')
    expect(host.count('abort')).toBe(1)
    const live = decisions.filter((d): d is CapDecision => d.rule === 'runaway-cap' && d.hook === 'stepLive')
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ allowed: false, exceeded: 'cost', caps: { cost: 0.5 } })
    expect(live[0]?.observed.cost).toBeCloseTo(0.9, 6)
  })

  test('with a fake clock: wall ceiling and live spend stop a step, and stepPost does not count its spend twice', async () => {
    const cap = runawayCap({
      connectionString: PG_URL,
      schema: db.schema,
      logger: captureLogger(),
      ceilings: { 'cap.clock': { cost: 1, wallMs: 60_000 } },
    })
    open.push(cap)
    const info = {
      runId: 'clock-1',
      workflowId: 'cap.clock',
      version: 'v1',
      purpose: 'test',
      parentId: null,
      rootId: 'clock-1',
      input: {},
      traceparent: null,
    }
    const step = (stepId: string) => ({
      runId: 'clock-1',
      workflowId: 'cap.clock',
      version: 'v1',
      stepId,
      kind: 'agent' as const,
      attempt: 1,
      startedAt: new Date(),
      status: 'running' as const,
    })
    const live = (stepId: string, cost: number, tokens = 0) => ({ ...step(stepId), spent: { cost, tokens } })
    const start = Date.now()
    try {
      setSystemTime(new Date(start))
      await cap.runPre?.({ ...info, resume: false })

      setSystemTime(new Date(start + 59_000))
      expect(cap.stepLive?.(live('a', 0.4))).toBeUndefined()
      // Two running steps add up: 0.4 + 0.7 is over the 1.0 cap.
      expect(() => cap.stepLive?.(live('b', 0.7))).toThrow(
        expect.objectContaining({ name: 'RunawayCapExceeded', metric: 'cost' }),
      )
      // A snapshot replaces the step's earlier one instead of adding to it.
      expect(cap.stepLive?.(live('b', 0.5))).toBeUndefined()

      // The finished step moves from live into the root: still 0.4 + 0.5, not 0.4 + 0.4 + 0.5.
      await cap.stepPost?.({
        ...step('a'),
        status: 'done',
        finishedAt: new Date(),
        usage: {
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 0.4,
          toolCalls: 0,
          unpricedCalls: 0,
          byModel: {},
        },
        handle: null,
        output: null,
        error: null,
      })
      expect(cap.stepLive?.(live('b', 0.5))).toBeUndefined()

      // The 60 s ceiling passes while step b runs and calls no tool.
      setSystemTime(new Date(start + 61_000))
      expect(() => cap.stepLive?.(live('b', 0.5))).toThrow(
        expect.objectContaining({ name: 'RunawayCapExceeded', metric: 'wallMs' }),
      )
    } finally {
      setSystemTime()
    }
  })
})

describe("runaway cap, the run input's own cost bound", () => {
  const asking = (id: string) =>
    defineWorkflow({
      id,
      version: 'v1',
      input: z.object({ cost: z.number(), maxCostUsd: z.unknown().optional() }),
      output: empty,
      async run(ctx, { cost }) {
        await ctx.step('a', (s) => {
          s.addUsage(costUsage(cost, 1000))
          return 1
        })
        await ctx.step('b', () => 2)
        return {}
      },
    })

  async function runWith(
    id: string,
    input: { cost: number; maxCostUsd?: unknown },
    options: Partial<RunawayCapOptions> = {},
  ) {
    const wf = asking(id)
    const spy = capWithSpy(options)
    const rt = await started(testRuntime({ schema: db.schema, workflows: [wf], middleware: [spy.spied] }))
    const result = await rt.wait((await rt.start(wf, input, { purpose: 'test' })).runId)
    return { ...spy, result }
  }

  test('a request below the cap stops the run, and the record says whose limit it was', async () => {
    const { result, thrown, decisions } = await runWith('cap.ask-low', { cost: 0.6, maxCostUsd: 0.5 })
    expect(result.status).toBe('failed')
    expect(thrown[0]).toMatchObject({
      metric: 'cost',
      cap: 0.5,
      basis: { kind: 'request', maxCostUsd: 0.5 },
    })
    expect((thrown[0] as RunawayCapExceeded).message).toContain('requested by the run')
    const refused = decisions.filter((d): d is CapDecision => d.rule === 'runaway-cap' && !d.allowed)
    expect(refused[0]).toMatchObject({ caps: { cost: 0.5 }, basis: { tree: { kind: 'request', maxCostUsd: 0.5 } } })
  })

  test('a request never raises the cap: 9 under a 2 dollar ceiling stops at 2', async () => {
    const { result, thrown } = await runWith(
      'cap.ask-high',
      { cost: 2.5, maxCostUsd: 9 },
      { ceilings: { 'cap.ask-high': { cost: 2 } } },
    )
    expect(result.status).toBe('failed')
    expect(thrown[0]).toMatchObject({ metric: 'cost', cap: 2 })
    expect((thrown[0] as RunawayCapExceeded).basis.kind).toBe('static')
  })

  test('a run under its request passes', async () => {
    const { result, thrown } = await runWith('cap.ask-ok', { cost: 0.4, maxCostUsd: 0.5 })
    expect(result.status).toBe('done')
    expect(thrown).toHaveLength(0)
  })

  test('no field, "x", -1, 0 and null behave as before; a bad value is logged once', async () => {
    const ceilings = { ceilings: { 'cap.ask-none': { cost: 0.5 } } }
    const none = await runWith('cap.ask-none', { cost: 0.6 }, ceilings)
    expect(none.thrown[0]).toMatchObject({ metric: 'cost', cap: 0.5 })
    expect((none.thrown[0] as RunawayCapExceeded).basis.kind).toBe('static')
    expect(none.logger.lines.filter((l) => l.message.includes('maxCostUsd'))).toHaveLength(0)

    for (const [i, bad] of ['x', -1, 0, null].entries()) {
      const id = `cap.ask-bad${i}`
      const ran = await runWith(id, { cost: 0.6, maxCostUsd: bad }, { ceilings: { [id]: { cost: 0.5 } } })
      expect(ran.thrown[0]).toMatchObject({ metric: 'cost', cap: 0.5 })
      expect((ran.thrown[0] as RunawayCapExceeded).basis.kind).toBe('static')
      expect(ran.logger.lines.filter((l) => l.message.includes('maxCostUsd'))).toHaveLength(1)
    }
    // Ignored, not a limit: 0.6 dollars passes under the default ceiling.
    const passes = await runWith('cap.ask-pass', { cost: 0.6, maxCostUsd: 'x' })
    expect(passes.result.status).toBe('done')
  })

  test('a bad value is not warned about again when the run resumes', async () => {
    const { cap, logger } = capWithSpy()
    const info = {
      runId: 'resume-run',
      rootId: 'resume-run',
      workflowId: 'cap.ask-resume',
      version: 'v1',
      purpose: 'test',
      parentId: null,
      input: { maxCostUsd: 'x' },
      traceparent: null,
    }
    await cap.runPre?.({ ...info, resume: false })
    await cap.runPre?.({ ...info, resume: true })
    expect(logger.lines.filter((l) => l.message.includes('maxCostUsd'))).toHaveLength(1)
  })

  test('a workflow held at a 2 dollar floor keeps a cap of 2 after 20 quiet done runs', async () => {
    await seedRuns(
      sql.pool,
      db.schema,
      'telemetry-review',
      Array.from({ length: 20 }, () => ({ cost: 0, tokens: 0, wallMs: 50, steps: 1 })),
    )
    const held = { ceilings: { 'telemetry-review': { cost: 2 } }, floors: { 'telemetry-review': { cost: 2 } } }
    const caps = await capWithSpy(held).cap.caps('telemetry-review')
    expect(caps.values.cost).toBe(2)
    expect(caps.basis.tree).toMatchObject({ kind: 'learned', sample: 20 })
    // Without the floor the same history would cap at the default floor.
    expect((await capWithSpy({ ceilings: held.ceilings }).cap.caps('telemetry-review')).values.cost).toBe(0.05)
  })
})
