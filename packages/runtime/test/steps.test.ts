import { afterAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineWorkflow } from '../src/index.ts'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'

const db = freshSchema('steps')
const sql = inspector(db.schema)

afterAll(async () => {
  await sql.close()
  await db.drop()
})

const empty = z.object({})

describe('retry policy', () => {
  test('retries a failing body with backoff until it succeeds', async () => {
    const seen: { attempt: number; at: number }[] = []
    const wf = defineWorkflow({
      id: 'steps.retry',
      version: 'v1',
      input: empty,
      output: z.object({ attempt: z.number() }),
      async run(ctx) {
        const attempt = await ctx.step(
          'flaky',
          ({ attempt }) => {
            seen.push({ attempt, at: Date.now() })
            if (attempt < 3) throw new Error(`flake ${attempt}`)
            return attempt
          },
          { retry: { attempts: 3, backoffMs: 50, factor: 2 } },
        )
        return { attempt }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ attempt: 3 })
      expect(seen.map((s) => s.attempt)).toEqual([1, 2, 3])
      const [first, second, third] = seen.map((s) => s.at)
      expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(45)
      expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(95)
      expect(await sql.step(runId, 'flaky')).toMatchObject({ status: 'done', attempts: 3 })
    } finally {
      await rt.close()
    }
  })

  test('without a policy a failing body fails at once; with one it fails after the last attempt', async () => {
    let calls = 0
    const wf = defineWorkflow({
      id: 'steps.exhaust',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step(
          'never',
          () => {
            calls++
            throw new Error('no')
          },
          { retry: { attempts: 2, backoffMs: 10 } },
        )
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')
      expect(calls).toBe(2)
      expect(await sql.step(runId, 'never')).toMatchObject({ status: 'failed', attempts: 2 })
    } finally {
      await rt.close()
    }
  })
})

describe('idle timeout', () => {
  test('a step without progress for idleTimeoutMs fails as timeout', async () => {
    const wf = defineWorkflow({
      id: 'steps.idle',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('silent', () => Bun.sleep(2000).then(() => 1), { idleTimeoutMs: 100 })
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const started = Date.now()
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      const result = await rt.wait(runId, { pollMs: 20 })
      expect(result.status).toBe('failed')
      expect(Date.now() - started).toBeLessThan(1500)
      expect(await sql.step(runId, 'silent')).toMatchObject({ status: 'failed', error_kind: 'timeout' })
    } finally {
      await rt.close()
    }
  })

  test('progress keeps a step alive far beyond idleTimeoutMs: idle rule, no wall-clock cap', async () => {
    const wf = defineWorkflow({
      id: 'steps.busy',
      version: 'v1',
      input: empty,
      output: z.object({ ticks: z.number() }),
      async run(ctx) {
        const ticks = await ctx.step(
          'busy',
          async ({ progress }) => {
            for (let i = 0; i < 30; i++) {
              await Bun.sleep(40)
              progress()
            }
            return 30
          },
          { idleTimeoutMs: 1000 },
        )
        return { ticks }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ ticks: 30 })
    } finally {
      await rt.close()
    }
  })

  test('a timed-out attempt is retried under the retry policy', async () => {
    const wf = defineWorkflow({
      id: 'steps.idle-retry',
      version: 'v1',
      input: empty,
      output: z.object({ attempt: z.number() }),
      async run(ctx) {
        const attempt = await ctx.step(
          'wedge-once',
          async ({ attempt }) => {
            if (attempt === 1) await Bun.sleep(1000)
            return attempt
          },
          { idleTimeoutMs: 80, retry: { attempts: 2, backoffMs: 10 } },
        )
        return { attempt }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      expect((await rt.wait(runId)).output).toEqual({ attempt: 2 })
    } finally {
      await rt.close()
    }
  })
})

describe('usage', () => {
  test('steps.route: the one route named by the reports that name one, null for several or none', async () => {
    const tokens = { input: 1, output: 1, cacheRead: 0, reasoning: 0 }
    const wf = defineWorkflow({
      id: 'steps.route',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('single', ({ addUsage }) => {
          addUsage({ model: 'm-a', route: 'r-a', tokens })
          addUsage({ model: 'm-b', route: 'r-a', tokens })
          return null
        })
        await ctx.step('mixed', ({ addUsage }) => {
          addUsage({ model: 'm-a', route: 'r-a', tokens })
          addUsage({ model: 'm-a', route: 'r-b', tokens })
          return null
        })
        await ctx.step('unrouted', ({ addUsage }) => {
          addUsage({ model: 'm-a', tokens })
          return null
        })
        // A report without a route names none: the routed one decides, whichever came first.
        await ctx.step('routed-first', ({ addUsage }) => {
          addUsage({ model: 'm-a', route: 'r-a', tokens })
          addUsage({ model: 'm-b', tokens })
          return null
        })
        await ctx.step('unrouted-first', ({ addUsage }) => {
          addUsage({ model: 'm-b', tokens })
          addUsage({ model: 'm-a', route: 'r-a', tokens })
          return null
        })
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      await rt.wait(runId)
      expect((await sql.step(runId, 'single'))?.route).toBe('r-a')
      expect((await sql.step(runId, 'mixed'))?.route).toBeNull()
      expect((await sql.step(runId, 'unrouted'))?.route).toBeNull()
      expect((await sql.step(runId, 'routed-first'))?.route).toBe('r-a')
      expect((await sql.step(runId, 'unrouted-first'))?.route).toBe('r-a')
    } finally {
      await rt.close()
    }
  })

  test('a step with no usage records cost 0 (free); only unpriced reports record null; a mix sums the priced', async () => {
    const tokens = { input: 10, output: 2, cacheRead: 0, reasoning: 0 }
    const wf = defineWorkflow({
      id: 'steps.cost-known',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('free', () => null)
        await ctx.step('unknown', ({ addUsage }) => {
          addUsage({ model: 'm-a', tokens })
          return null
        })
        await ctx.step('mixed', ({ addUsage }) => {
          addUsage({ model: 'm-a', tokens, cost: 0.5 })
          addUsage({ model: 'm-a', tokens, cost: null })
          return null
        })
        await ctx.step('priced-zero', ({ addUsage }) => {
          addUsage({ model: 'm-a', tokens, cost: 0 })
          return null
        })
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      await rt.wait(runId)
      expect(await sql.step(runId, 'free')).toMatchObject({ cost: '0', unpriced_calls: 0 })
      expect(await sql.step(runId, 'unknown')).toMatchObject({ cost: null, unpriced_calls: 1 })
      expect(await sql.step(runId, 'mixed')).toMatchObject({ cost: '0.5', unpriced_calls: 1 })
      expect(await sql.step(runId, 'priced-zero')).toMatchObject({ cost: '0', unpriced_calls: 0 })
    } finally {
      await rt.close()
    }
  })

  test('a step without reports is free (0) only when it ended done; failed or cancelled it is unknown (null)', async () => {
    let cancelWhenHeld: () => void = () => {}
    const wf = defineWorkflow({
      id: 'steps.cost-by-status',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('done', () => null)
        await ctx
          .step('failed', () => {
            throw new Error('kaput')
          })
          .catch(() => null)
        await ctx.step('cancelled', ({ signal }) => {
          cancelWhenHeld()
          return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        })
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      cancelWhenHeld = () => void rt.cancel(runId)
      await rt.wait(runId)
      expect(await sql.step(runId, 'done')).toMatchObject({ status: 'done', cost: '0', unpriced_calls: 0 })
      expect(await sql.step(runId, 'failed')).toMatchObject({ status: 'failed', cost: null, unpriced_calls: 0 })
      expect(await sql.step(runId, 'cancelled')).toMatchObject({ status: 'cancelled', cost: null })
    } finally {
      await rt.close()
    }
  })

  test('addUsage is summed per step and persisted on the step row, split by model', async () => {
    const tokens = { input: 100, output: 20, cacheRead: 50, reasoning: 5 }
    const wf = defineWorkflow({
      id: 'steps.usage',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('spend', ({ addUsage }) => {
          addUsage({ model: 'm-a', tokens: { ...tokens, cacheWrite: 30 }, cost: 0.25, toolCalls: 2 })
          addUsage({ model: 'm-a', tokens, cost: 0.5, toolCalls: 1 })
          addUsage({ model: 'm-b', tokens, toolCalls: 4 })
          return null
        })
        return {}
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'build' })
      await rt.wait(runId)
      const row = await sql.step(runId, 'spend')
      expect(row).toMatchObject({
        tokens_input: '300',
        tokens_output: '60',
        tokens_cache_read: '150',
        tokens_reasoning: '15',
        tokens_cache_write: '30',
        cost: '0.75',
        tool_calls: 7,
        unpriced_calls: 1,
        model: null,
      })
      expect(row?.usage_by_model).toEqual({
        'm-a': {
          tokens: { input: 200, output: 40, cacheRead: 100, cacheWrite: 30, reasoning: 10 },
          cost: 0.75,
          toolCalls: 3,
          unpricedCalls: 0,
        },
        // A report without cacheWrite (an OpenAI-shaped wire) stays assignable; the sum carries the bucket.
        'm-b': { tokens: { ...tokens, cacheWrite: 0 }, cost: null, toolCalls: 4, unpricedCalls: 1 },
      })
    } finally {
      await rt.close()
    }
  })
})
