import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'
import { defineWorkflow } from '../src/index.ts'

// `Runtime.retry`: a new run that starts with the failed run's finished steps.

const db = freshSchema('retry')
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

const input = z.object({ n: z.number() })
const output = z.object({ children: z.array(z.number()) })

describe('retry', () => {
  test('finished steps replay, a fan-out that lost a child runs again, and a run is continued once', async () => {
    let paid = 0
    let broken = true
    const child = defineWorkflow({
      id: 'retry.child',
      version: 'v1',
      input,
      output: z.number(),
      async run(_ctx, { n }) {
        if (broken && n === 2) throw new Error('child broke')
        return n
      },
    })
    const wf = defineWorkflow({
      id: 'retry.parent',
      version: 'v1',
      input,
      output,
      retryable: true,
      async run(ctx) {
        await ctx.step('paid', () => ++paid)
        const children = await ctx.workflow('fan', child, [{ n: 1 }, { n: 2 }])
        const done = children.filter((c) => c !== null)
        await ctx.step('check', () => {
          if (done.length < 2) throw new Error('a child is missing')
          return null
        })
        return { children: done }
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf, child] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, { n: 0 }, { purpose: 'build' })
      expect((await rt.wait(runId)).status).toBe('failed')

      broken = false
      const next = await rt.retry(runId, { caller: 'test' })
      const result = await rt.wait(next.runId)
      expect(result).toMatchObject({ status: 'done', output: { children: [1, 2] } })
      expect(paid).toBe(1)
      expect(await sql.step(next.runId, 'paid')).toMatchObject({ status: 'done', cost: null })
      expect((await sql.run(next.runId))?.purpose).toBe('build')
      expect(await rt.retry(runId)).toEqual(next)

      await expect(rt.retry(next.runId)).rejects.toThrow('is done')
      await expect(rt.retry('no-such-run')).rejects.toThrow('not found')
    } finally {
      await rt.close()
    }
  })

  test('only a retryable workflow is continued', async () => {
    const wf = defineWorkflow({
      id: 'retry.plain',
      version: 'v1',
      input,
      output,
      async run() {
        throw new Error('broke')
      },
    })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, { n: 0 }, { purpose: 'build' })
      await rt.wait(runId)
      await expect(rt.retry(runId)).rejects.toThrow('cannot be continued')
    } finally {
      await rt.close()
    }
  })
})
