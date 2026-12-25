import { afterAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  type AgentWaitOptions,
  Cancelled,
  defineWorkflow,
  InfraError,
  type Json,
  type Middleware,
  raceAbort,
  type ToolEvent,
  WorkflowError,
} from '../src/index.ts'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { freshSchema, inspector, testRuntime, until } from '@agent-workflows/testing/pg'

const db = freshSchema('agent')
const sql = inspector(db.schema)

afterAll(async () => {
  await sql.close()
  await db.drop()
})

const empty = z.object({})
const answer = z.object({ answer: z.string() })
const usage = {
  model: 'fake-1',
  tokens: { input: 10, output: 5, cacheRead: 2, reasoning: 1 },
  cost: 0.01,
  toolCalls: 1,
}

function agentWorkflow(id: string, spec: { idleTimeoutMs?: number | null } = {}) {
  return defineWorkflow({
    id,
    version: 'v1',
    input: empty,
    output: answer,
    run: (ctx) => ctx.agent('ask', { agent: 'helper', prompt: 'what?', output: answer, ...spec }),
  })
}

describe('agent steps', () => {
  test('open → journal handle → prompt → wait; output validated, usage and tool hooks recorded', async () => {
    const tools: { phase: string; event: ToolEvent }[] = []
    const mw: Middleware = {
      name: 'tools',
      toolPre: (event) => void tools.push({ phase: 'pre', event }),
      toolPost: (event) => void tools.push({ phase: 'post', event }),
    }
    const host = new FakeAgentHost(async (s) => {
      await s.attached // the session starts at the prompt; hooks fire only once the step has attached its waiter
      await s.tool('read', { path: 'a' }, 'content')
      return { output: { answer: 'forty-two' }, usage }
    })
    const wf = agentWorkflow('agent.happy')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host, middleware: [mw] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'forty-two' })
      expect(host.events.map((e) => e.op)).toEqual(['open', 'prompt'])
      expect(await sql.step(runId, 'ask')).toMatchObject({
        kind: 'agent',
        status: 'done',
        handle: { handle: { sessionId: 'ses_1' }, prompted: true },
        model: 'fake-1',
        tokens_input: '10',
        tool_calls: 1,
      })
      expect(tools.map((t) => `${t.phase}:${t.event.tool}:${t.event.stepId}`)).toEqual([
        'pre:read:ask',
        'post:read:ask',
      ])
    } finally {
      await rt.close()
    }
  })

  test('a wait that fails keeps the usage it carries: the step row, and so the run roll-up, include it', async () => {
    const host = new FakeAgentHost(async () => {
      const failed = new WorkflowError('error', 'opencode session ses_1 failed: context overflow')
      failed.carryUsage(usage)
      throw failed
    })
    const wf = agentWorkflow('agent.failed-usage')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      // The failure itself is unchanged: same kind, same message.
      expect(await sql.step(runId, 'ask')).toMatchObject({
        status: 'failed',
        error_kind: 'error',
        error: 'opencode session ses_1 failed: context overflow',
        model: 'fake-1',
        tokens_input: '10',
        tokens_output: '5',
        tool_calls: 1,
        cost: '0.01',
      })
      // The run record (`middleware/record.ts`) sums the step rows whatever their status.
    } finally {
      await rt.close()
    }
  })

  test('a result or a failure may report several sessions: each is added, the model split and a priced half survive', async () => {
    const fallback = { ...usage, model: 'fake-2', cost: null }
    const ok = new FakeAgentHost(async () => ({ output: { answer: 'moved' }, usage: [usage, fallback] }))
    const bad = new FakeAgentHost(async () => {
      const failed = new WorkflowError('error', 'overflow')
      failed.carryUsage([usage, fallback])
      throw failed
    })
    for (const [id, host, status] of [
      ['agent.multi-ok', ok, 'done'],
      ['agent.multi-failed', bad, 'failed'],
    ] as const) {
      const wf = agentWorkflow(id)
      const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
      await rt.open()
      try {
        const { runId } = await rt.start(wf, {}, { purpose: 'build' })
        expect((await rt.wait(runId)).status).toBe(status)
        const step = await sql.step(runId, 'ask')
        expect(step).toMatchObject({ tokens_input: '20', cost: '0.01', unpriced_calls: 1 })
        expect(Object.keys(step?.usage_by_model as object).sort()).toEqual(['fake-1', 'fake-2'])
      } finally {
        await rt.close()
      }
    }
  })

  test('a retry after a failed wait counts each session’s spend once', async () => {
    let n = 0
    const host = new FakeAgentHost(async () => {
      if (++n === 1) {
        const failed = new WorkflowError('error', 'overflow')
        failed.carryUsage(usage)
        throw failed
      }
      return { output: { answer: 'second' }, usage: { ...usage, tokens: { ...usage.tokens, input: 7 }, cost: 0.02 } }
    })
    const wf = defineWorkflow({
      id: 'agent.failed-usage-retry',
      version: 'v1',
      input: empty,
      output: answer,
      run: (ctx) =>
        ctx.agent('ask', { agent: 'helper', prompt: 'q', output: answer, retry: { attempts: 2, backoffMs: 10 } }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'second' })
      expect(host.count('open')).toBe(2) // the failed session is forgotten: the retry never re-reads it
      expect(await sql.step(runId, 'ask')).toMatchObject({
        status: 'done',
        tokens_input: '17',
        cost: '0.03',
        unpriced_calls: 0,
      })
    } finally {
      await rt.close()
    }
  })

  test('a cancel that ends a step a shutdown had booked leaves its cost a lower bound', async () => {
    let attempts = 0
    const host = new FakeAgentHost(async (s) => {
      if (++attempts === 1) {
        const failed = new WorkflowError('error', 'overflow')
        failed.carryUsage(usage)
        throw failed
      }
      await raceAbort(new Promise<never>(() => {}), s.signal)
      throw new Error('unreachable')
    })
    const wf = defineWorkflow({
      id: 'agent.booked-cancel',
      version: 'v1',
      input: z.object({}),
      output: z.object({}),
      async run(ctx) {
        await ctx.agent('ask', { agent: 'helper', prompt: 'q', retry: { attempts: 2, backoffMs: 10 } })
        return {}
      },
    })
    const first = testRuntime({ schema: db.schema, workflows: [wf], host })
    await first.open()
    const { runId } = await first.start(wf, {}, { purpose: 'test' })
    await until(async () => {
      const handle = (await sql.step(runId, 'ask'))?.handle as { prompted?: boolean } | null | undefined
      return attempts === 2 && handle?.prompted === true
    }, 'the second session prompted')
    await first.close()
    expect((await sql.step(runId, 'ask'))?.unpriced_calls).toBe(0)
    const second = testRuntime({ schema: db.schema, workflows: [], host })
    await second.cancel(runId)
    await second.close()
    const third = testRuntime({ schema: db.schema, workflows: [wf], host })
    await third.open()
    try {
      await third.wait(runId, { pollMs: 20 })
      const row = await sql.step(runId, 'ask')
      expect(row).toMatchObject({ status: 'cancelled', unpriced_calls: 1 })
      expect(Number(row?.cost)).toBeCloseTo(usage.cost as number, 9)
    } finally {
      await third.close()
    }
  })

  test('a prompted wait that fails with no usage to report is unknown, not free', async () => {
    const host = new FakeAgentHost(async () => {
      throw new WorkflowError('error', 'opencode session ses_1 is gone')
    })
    const wf = agentWorkflow('agent.failed-unknown')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      expect(await sql.step(runId, 'ask')).toMatchObject({
        status: 'failed',
        error_kind: 'error',
        cost: null,
        unpriced_calls: 1,
        tokens_input: '0',
      })
    } finally {
      await rt.close()
    }
  })

  test('an infra error mid-wait is not the attempt’s end: the re-attach counts the session once, nothing unknown', async () => {
    class DownOnce extends FakeAgentHost {
      waits = 0
      override async wait(handle: Json, options: AgentWaitOptions) {
        if (++this.waits === 1) throw new InfraError('journal down')
        return super.wait(handle, options)
      }
    }
    const host = new DownOnce(async () => ({ output: { answer: 'back' }, usage }))
    const wf = agentWorkflow('agent.infra-mid-wait')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'back' })
      expect(host.waits).toBe(2)
      expect(host.count('open')).toBe(1) // the same session, re-attached
      expect(host.count('prompt', 'sent')).toBe(1)
      expect(await sql.step(runId, 'ask')).toMatchObject({
        status: 'done',
        tokens_input: '10',
        cost: '0.01',
        unpriced_calls: 0,
      })
    } finally {
      await rt.close()
    }
  })

  test('a failure before the prompt was sent spent nothing: no report at all', async () => {
    class NoSessions extends FakeAgentHost {
      override async open(): Promise<Json> {
        throw new WorkflowError('error', 'no session could be opened')
      }
    }
    const wf = agentWorkflow('agent.failed-unprompted')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host: new NoSessions() })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      expect(await sql.step(runId, 'ask')).toMatchObject({ status: 'failed', unpriced_calls: 0, tokens_input: '0' })
    } finally {
      await rt.close()
    }
  })

  test('a Cancelled is shared by every waiting step: it never carries one step’s usage', () => {
    const cancelled = new Cancelled('run-1')
    cancelled.carryUsage(usage)
    expect(cancelled.usage).toBeUndefined()
    const failed = new WorkflowError('error', 'x')
    failed.carryUsage(usage)
    expect(failed.usage).toBe(usage)
  })

  test('output that fails the agent schema fails the step as invalid_output', async () => {
    const host = new FakeAgentHost(async () => ({ output: { nope: 1 } }))
    const wf = agentWorkflow('agent.invalid')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      expect(await sql.step(runId, 'ask')).toMatchObject({ status: 'failed', error_kind: 'invalid_output' })
    } finally {
      await rt.close()
    }
  })

  test("open hands the host the JSON Schema of the step's output: its input side, unrepresentable parts open", async () => {
    const schemas = new Map<string, Json | undefined>()
    const host = new FakeAgentHost(async (s) => {
      schemas.set(s.spec.stepId, s.spec.schema)
      return { output: s.spec.stepId === 'plain' ? 'text' : { answer: 'a', count: '2', at: 'now' } }
    })
    const shaped = z.object({
      answer: z.string(),
      count: z.string().transform(Number), // the agent produces the string; the step returns the number
      at: z.custom<string>((v) => typeof v === 'string'), // JSON Schema cannot say this: left open
      note: z.string().optional(),
    })
    const wf = defineWorkflow({
      id: 'agent.schema',
      version: 'v1',
      input: empty,
      output: z.object({ count: z.number() }),
      async run(ctx) {
        await ctx.agent('plain', { agent: 'helper', prompt: 'no output schema' })
        const { count } = await ctx.agent('shaped', { agent: 'helper', prompt: 'shaped', output: shaped })
        return { count }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ count: 2 })
      expect(schemas.get('plain')).toBeUndefined()
      expect(schemas.get('shaped')).toEqual({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { answer: { type: 'string' }, count: { type: 'string' }, at: {}, note: { type: 'string' } },
        required: ['answer', 'count', 'at'],
      })
    } finally {
      await rt.close()
    }
  })

  test("a schema zod cannot convert reaches the host as the conversion's reason; a continue hands over its own", async () => {
    const specs = new Map<string, { schema?: Json; schemaError?: string }>()
    const host = new FakeAgentHost(async (s) => {
      specs.set(s.spec.stepId, { schema: s.spec.schema, schemaError: s.spec.schemaError })
      return { output: { a: 'x', b: 1, more: 'y' } }
    })
    const clash = z.object({ a: z.string().meta({ id: 'X' }), b: z.number().meta({ id: 'X' }) })
    const wf = defineWorkflow({
      id: 'agent.schema-error',
      version: 'v1',
      input: empty,
      output: z.object({ more: z.string() }),
      async run(ctx) {
        await ctx.agent('clash', { agent: 'helper', prompt: 'p', output: clash })
        const more = z.object({ more: z.string() })
        return ctx.continue('more', 'clash', 'and more', { output: more })
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ more: 'y' })
      expect(specs.get('clash')?.schema).toBeUndefined()
      expect(specs.get('clash')?.schemaError).toContain('Duplicate schema id "X"')
      expect(specs.get('more')?.schema).toEqual({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { more: { type: 'string' } },
        required: ['more'],
      })
    } finally {
      await rt.close()
    }
  })

  test('resume with a prompted handle re-attaches: one session, one prompt', async () => {
    const host = new FakeAgentHost(async (s) => {
      await s.sleep(400)
      return { output: { answer: 'late' } }
    })
    const wf = agentWorkflow('agent.reattach')
    const first = testRuntime({ schema: db.schema, workflows: [wf], host })
    await first.open()
    const { runId } = await first.start(wf, {}, { purpose: 'build' })
    await until(() => host.count('prompt', 'sent') === 1, 'prompt')
    await until(async () => (await sql.step(runId, 'ask'))?.handle, 'handle journaled')
    await first.close()

    const second = testRuntime({ schema: db.schema, workflows: [wf], host })
    await second.open()
    try {
      expect((await second.wait(runId)).output).toEqual({ answer: 'late' })
      expect(host.count('open')).toBe(1)
      expect(host.count('prompt')).toBe(1)
      expect(await sql.step(runId, 'ask')).toMatchObject({ attempts: 2, status: 'done' })
    } finally {
      await second.close()
    }
  })

  test('resume with a handle but no journaled prompt prompts the same session once', async () => {
    let hang = true
    class HangingHost extends FakeAgentHost {
      override async prompt(handle: Json): Promise<void> {
        if (hang) return new Promise(() => {}) // the first process dies inside the send
        return super.prompt(handle)
      }
    }
    const host = new HangingHost(async () => ({ output: { answer: 'prompted once' } }))
    const wf = agentWorkflow('agent.prompt-on-resume')
    const first = testRuntime({ schema: db.schema, workflows: [wf], host })
    await first.open()
    const { runId } = await first.start(wf, {}, { purpose: 'build' })
    await until(async () => (await sql.step(runId, 'ask'))?.handle, 'handle journaled')
    await first.close()
    hang = false

    const second = testRuntime({ schema: db.schema, workflows: [wf], host })
    await second.open()
    try {
      expect((await second.wait(runId)).output).toEqual({ answer: 'prompted once' })
      expect(host.count('open')).toBe(1)
      expect(host.count('prompt', 'sent')).toBe(1)
    } finally {
      await second.close()
    }
  })

  test('an agent without host progress for idleTimeoutMs fails as timeout and the session is aborted', async () => {
    const host = new FakeAgentHost(async (s) => {
      await s.sleep(5000)
      return { output: { answer: 'never' } }
    })
    const wf = agentWorkflow('agent.idle', { idleTimeoutMs: 100 })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      expect(await sql.step(runId, 'ask')).toMatchObject({ status: 'failed', error_kind: 'timeout' })
      await until(() => host.count('abort') === 1, 'host.abort')
    } finally {
      await rt.close()
    }
  })

  test('host progress keeps a long agent alive', async () => {
    const host = new FakeAgentHost(async (s) => {
      await s.sleep(1500, 40)
      return { output: { answer: 'slow but alive' } }
    })
    // The window also covers open, prompt and their journal writes, which report no progress: wide enough for a loaded runner.
    const wf = agentWorkflow('agent.alive', { idleTimeoutMs: 1000 })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'slow but alive' })
    } finally {
      await rt.close()
    }
  })
})

describe('agent edge cases', () => {
  test('open gets the step signal: a cancel aborts it while the host waits on something, as a server coming back', async () => {
    let seen: AbortSignal | undefined
    class WaitingOpenHost extends FakeAgentHost {
      override async open(spec: Parameters<FakeAgentHost['open']>[0]): Promise<Json> {
        seen = spec.signal
        await new Promise<void>((_, reject) =>
          spec.signal?.addEventListener('abort', () => reject(spec.signal?.reason)),
        )
        return super.open(spec)
      }
    }
    const host = new WaitingOpenHost()
    const wf = agentWorkflow('agent.open-signal')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      await until(() => seen !== undefined, 'open in flight')
      expect(seen?.aborted).toBe(false)
      await rt.cancel(runId)
      expect((await rt.wait(runId)).status).toBe('cancelled')
      expect(seen?.aborted).toBe(true)
      expect(host.count('prompt')).toBe(0)
    } finally {
      await rt.close()
    }
  })

  test('a cancel that lands while the session opens aborts it and never prompts', async () => {
    let releaseOpen: () => void = () => {}
    const opened = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    let opening = false
    class SlowOpenHost extends FakeAgentHost {
      override async open(spec: Parameters<FakeAgentHost['open']>[0]): Promise<Json> {
        opening = true
        await opened
        return super.open(spec)
      }
    }
    const host = new SlowOpenHost()
    const wf = agentWorkflow('agent.cancel-open')
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      await until(() => opening, 'open in flight')
      await rt.cancel(runId)
      releaseOpen()
      expect((await rt.wait(runId)).status).toBe('cancelled')
      await until(() => host.count('abort') === 1, 'host.abort')
      expect(host.count('prompt')).toBe(0)
    } finally {
      await rt.close()
    }
  })

  test('a timeout during the prompt send never lets the superseded attempt overwrite the new handle', async () => {
    let prompts = 0
    class SlowPromptHost extends FakeAgentHost {
      override async prompt(handle: Json): Promise<void> {
        prompts++
        if (prompts === 1) await Bun.sleep(1500) // outlives the idle timeout, resolves during the retry
        return super.prompt(handle)
      }
    }
    const host = new SlowPromptHost(async (s) => {
      await s.sleep(1000, 20)
      return { output: { answer: s.id } }
    })
    const wf = defineWorkflow({
      id: 'agent.stale-attempt',
      version: 'v1',
      input: empty,
      output: answer,
      run: (ctx) =>
        ctx.agent('ask', {
          agent: 'helper',
          prompt: 'q',
          output: answer,
          idleTimeoutMs: 1000, // the second attempt's open, prompt and journal writes must fit in it on a loaded runner
          retry: { attempts: 2, backoffMs: 10 },
        }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'ses_2' })
      await Bun.sleep(100)
      expect(await sql.step(runId, 'ask')).toMatchObject({ handle: { handle: { sessionId: 'ses_2' }, prompted: true } })
    } finally {
      await rt.close()
    }
  })

  test('a retry after invalid output opens a fresh session instead of re-reading the old one', async () => {
    let n = 0
    const host = new FakeAgentHost(async () => {
      n++
      const output: Json = n === 1 ? { wrong: true } : { answer: `try ${n}` }
      return { output }
    })
    const wf = defineWorkflow({
      id: 'agent.retry-fresh',
      version: 'v1',
      input: empty,
      output: answer,
      run: (ctx) =>
        ctx.agent('ask', { agent: 'helper', prompt: 'q', output: answer, retry: { attempts: 2, backoffMs: 10 } }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf], host })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ answer: 'try 2' })
      expect(host.count('open')).toBe(2)
      expect(host.count('prompt', 'sent')).toBe(2)
    } finally {
      await rt.close()
    }
  })
})

describe('fan-out', () => {
  test('ctx.workflow runs children under the parent; a failing child yields null', async () => {
    const child = defineWorkflow({
      id: 'fan.child',
      version: 'v1',
      input: z.object({ i: z.number() }),
      output: z.object({ v: z.number() }),
      async run(ctx, { i }) {
        const v = await ctx.step('work', () => {
          if (i === 1) throw new Error('child 1 fails by design')
          return i * 10
        })
        return { v }
      },
    })
    const parent = defineWorkflow({
      id: 'fan.parent',
      version: 'v1',
      input: empty,
      output: z.object({ results: z.array(z.object({ v: z.number() }).nullable()) }),
      async run(ctx) {
        const results = await ctx.workflow('kids', child, [{ i: 0 }, { i: 1 }, { i: 2 }, { i: 'bad' as never }])
        return { results }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [parent] })
    await rt.open()
    try {
      const { runId } = await rt.start(parent, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ results: [{ v: 0 }, null, { v: 20 }, null] })
      const kid = await sql.run(`${runId}/kids/1`)
      expect(kid).toMatchObject({ parent_id: runId, root_id: runId, status: 'failed', purpose: 'build' })
      expect(await sql.run(`${runId}/kids/3`)).toMatchObject({ status: 'failed', error_kind: 'invalid_input' })
      expect(await sql.step(runId, 'kids')).toMatchObject({ kind: 'workflow', status: 'done' })
    } finally {
      await rt.close()
    }
  })
})
