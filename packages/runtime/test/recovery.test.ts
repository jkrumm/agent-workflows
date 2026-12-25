// Runs that cross a restart: the poison-run cap counts only unclean takeovers, and a run whose workflow no process
// registers any more ends instead of staying `running` forever.
import { afterAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineWorkflow, type Middleware } from '../src/index.ts'
import { freshSchema, inspector, testRuntime, until } from '@agent-workflows/testing/pg'

const db = freshSchema('recov')
const sql = inspector(db.schema)

afterAll(async () => {
  await sql.close()
  await db.drop()
})

const empty = z.object({})

/** A workflow whose only step waits until the test releases it (or the run is aborted). */
function gated(id: string) {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const state = { entered: 0, release: () => release() }
  const workflow = defineWorkflow({
    id,
    version: 'v1',
    input: empty,
    output: empty,
    async run(ctx) {
      await ctx.step('wait', ({ signal }) => {
        state.entered++
        return new Promise<null>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          void released.then(() => resolve(null))
        })
      })
      return {}
    },
  })
  return { workflow, state }
}

describe('drive cap (F7)', () => {
  test('clean shutdown handoffs do not count; unclean takeovers do and reach crash_loop', async () => {
    const { workflow, state } = gated('recov.drives')
    let runId = ''
    for (let boot = 1; boot <= 4; boot++) {
      const rt = testRuntime({ schema: db.schema, workflows: [workflow], maxDrives: 2 })
      await rt.open()
      if (boot === 1) runId = (await rt.start(workflow, {}, { purpose: 'test' })).runId
      await until(() => state.entered === boot, `boot ${boot} in the step`)
      await rt.close() // graceful: the row stays running, the lease is handed off
      expect(await sql.run(runId)).toMatchObject({ status: 'running', drives: 1, lease_held: false })
    }

    // The holder dies without releasing (kill -9, power loss): lease_held stays true, so each takeover counts.
    await sql.pool.query(`update "${db.schema}".runs set lease_held = true where id = $1`, [runId])
    const second = testRuntime({ schema: db.schema, workflows: [workflow], maxDrives: 2 })
    await second.open()
    await until(() => state.entered === 5, 'first unclean takeover in the step')
    expect((await sql.run(runId))?.drives).toBe(2)
    await second.close()
    await sql.pool.query(`update "${db.schema}".runs set lease_held = true where id = $1`, [runId])
    const last = testRuntime({ schema: db.schema, workflows: [workflow], maxDrives: 2 })
    await last.open()
    try {
      const end = await last.wait(runId, { pollMs: 20 })
      expect(end).toMatchObject({ status: 'failed', error: { kind: 'crash_loop' } })
      expect((await sql.run(runId))?.drives).toBe(3)
    } finally {
      state.release()
      await last.close()
    }
  })

  test('a drive that finishes or an infra retry that exits leaves the lease released', async () => {
    const wf = defineWorkflow({ id: 'recov.done', version: 'v1', input: empty, output: empty, run: async () => ({}) })
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      const { runId } = await rt.start(wf, {}, { purpose: 'test' })
      expect((await rt.wait(runId, { pollMs: 20 })).status).toBe('done')
      await until(async () => (await sql.run(runId))?.lease_held === false, 'lease released')
      expect((await sql.run(runId))?.drives).toBe(1)
    } finally {
      await rt.close()
    }
  })
})

describe('usage across a shutdown', () => {
  test('a step stopped by a shutdown and resumed books the sum of every part, once', async () => {
    let entered = 0
    let finish = false
    const report = (cost: number) => ({
      model: 'm',
      route: 'r',
      tokens: { input: cost, output: 0, cacheRead: 0, reasoning: 0 },
      cost,
    })
    const wf = defineWorkflow({
      id: 'recov.usage',
      version: 'v1',
      input: empty,
      output: empty,
      async run(ctx) {
        await ctx.step('spend', async ({ addUsage, signal }) => {
          const boot = ++entered
          addUsage(report(boot))
          if (finish) return null
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
          // A call the shutdown cuts off reports its spend a moment later, as the tool gate's do.
          await Bun.sleep(50)
          addUsage(report(10 * boot))
          throw signal.reason
        })
        return {}
      },
    })
    let runId = ''
    for (const booked of [11, 33]) {
      const rt = testRuntime({ schema: db.schema, workflows: [wf] })
      await rt.open()
      const boot = entered + 1
      if (boot === 1) runId = (await rt.start(wf, {}, { purpose: 'test' })).runId
      await until(() => entered === boot, `boot ${boot} in the step`)
      await rt.close()
      const row = await sql.step(runId, 'spend')
      expect(row).toMatchObject({ status: 'running', model: 'm', route: 'r', unpriced_calls: 0 })
      expect(Number(row?.cost)).toBe(booked)
    }
    finish = true
    const rt = testRuntime({ schema: db.schema, workflows: [wf] })
    await rt.open()
    try {
      expect((await rt.wait(runId, { pollMs: 20 })).status).toBe('done')
      const row = await sql.step(runId, 'spend')
      expect(Number(row?.cost)).toBe(36)
      expect(Number(row?.tokens_input)).toBe(36)
      expect(row?.usage_by_model).toMatchObject({ m: { cost: 36, tokens: { input: 36 } } })
    } finally {
      await rt.close()
    }
  })
})

describe('runs of an unregistered workflow (F6)', () => {
  test('failed as infra after the grace period; a foreign or registered workflow is left alone', async () => {
    const gone = gated('recov.gone')
    const served = gated('recov.served')
    const owner = testRuntime({ schema: db.schema, workflows: [gone.workflow, served.workflow] })
    await owner.open()
    const goneRun = (await owner.start(gone.workflow, {}, { purpose: 'test' })).runId
    const servedRun = (await owner.start(served.workflow, {}, { purpose: 'test' })).runId
    await until(() => gone.state.entered === 1 && served.state.entered === 1, 'both in their step')
    await owner.close()

    // Within the grace period nothing happens.
    const patient = testRuntime({ schema: db.schema, workflows: [], unknownWorkflowGraceMs: 600_000 })
    await patient.open()
    await Bun.sleep(400)
    await patient.close()
    expect((await sql.run(goneRun))?.status).toBe('running')

    // The process that serves `served` is down, but the sweeping one knows it as foreign: it waits.
    const sweeper = testRuntime({
      schema: db.schema,
      workflows: [],
      foreign: [served.workflow],
      unknownWorkflowGraceMs: 300,
    })
    await sweeper.open()
    try {
      const end = await sweeper.wait(goneRun, { pollMs: 20 })
      expect(end).toMatchObject({ status: 'failed', error: { kind: 'infra' } })
      expect(await sql.run(goneRun)).toMatchObject({ status: 'failed', error_kind: 'infra' })
      expect(await sql.step(goneRun, 'wait')).toMatchObject({ status: 'failed', error_kind: 'infra' })
      await Bun.sleep(600)
      expect((await sql.run(servedRun))?.status).toBe('running')
    } finally {
      served.state.release()
      await sweeper.close()
    }
  })

  test('a named process that is down keeps its workflows; a redeploy that drops one releases its runs', async () => {
    const kept = gated('recov.named-kept')
    const dropped = gated('recov.named-dropped')
    const audio = testRuntime({
      schema: db.schema,
      workflows: [kept.workflow, dropped.workflow],
      processName: 'audio',
      unknownWorkflowGraceMs: 300,
    })
    await audio.open()
    const keptRun = (await audio.start(kept.workflow, {}, { purpose: 'test' })).runId
    const droppedRun = (await audio.start(dropped.workflow, {}, { purpose: 'test' })).runId
    await until(() => kept.state.entered === 1 && dropped.state.entered === 1, 'both in their step')
    await until(async () => (await sql.pool.query(`select 1 from "${db.schema}".process_workflows`)).rowCount, 'row')
    await audio.close() // the audio process is down; the host knows nothing of its workflows

    const host = testRuntime({ schema: db.schema, workflows: [], processName: 'host', unknownWorkflowGraceMs: 300 })
    await host.open()
    try {
      await Bun.sleep(900)
      expect((await sql.run(keptRun))?.status).toBe('running')
      expect((await sql.run(droppedRun))?.status).toBe('running')

      // The new audio version no longer serves `dropped`.
      const next = testRuntime({ schema: db.schema, workflows: [kept.workflow], processName: 'audio' })
      await next.open()
      await until(async () => {
        const { rows } = await sql.pool.query(`select workflows from "${db.schema}".process_workflows`)
        return rows.some((r) => r.workflows.length === 1 && r.workflows[0] === kept.workflow.id)
      }, 'the new version registers its workflows')
      await next.close()
      expect((await host.wait(droppedRun, { pollMs: 20 })).status).toBe('failed')
      expect((await sql.run(keptRun))?.status).toBe('running')
    } finally {
      await host.close()
    }
  })

  test('a cancel of such a run ends it cancelled after the grace period', async () => {
    const gone = gated('recov.gone-cancel')
    const owner = testRuntime({ schema: db.schema, workflows: [gone.workflow] })
    await owner.open()
    const { runId } = await owner.start(gone.workflow, {}, { purpose: 'test' })
    await until(() => gone.state.entered === 1, 'in the step')
    await owner.close()

    const sweeper = testRuntime({ schema: db.schema, workflows: [], unknownWorkflowGraceMs: 300 })
    await sweeper.open()
    try {
      await sweeper.cancel(runId)
      expect((await sql.run(runId))?.status).toBe('running') // nobody drives it yet
      const end = await sweeper.wait(runId, { pollMs: 20 })
      expect(end.status).toBe('cancelled')
      expect(await sql.step(runId, 'wait')).toMatchObject({ status: 'cancelled' })
    } finally {
      await sweeper.close()
    }
  })

  test('a pending run of an unregistered workflow and its descendants end with it', async () => {
    const wf = gated('recov.gone-pending')
    const seeder = testRuntime({ schema: db.schema, workflows: [wf.workflow], maxConcurrentRuns: 0 })
    const { runId } = await seeder.start(wf.workflow, {}, { purpose: 'test' })
    await seeder.close()
    expect((await sql.run(runId))?.status).toBe('pending')

    const sweeper = testRuntime({ schema: db.schema, workflows: [], unknownWorkflowGraceMs: 300 })
    await sweeper.open()
    try {
      const end = await sweeper.wait(runId, { pollMs: 20 })
      expect(end).toMatchObject({ status: 'failed', error: { kind: 'infra' } })
    } finally {
      await sweeper.close()
    }
  })

  test('only a runtime with redeliverUnserved delivers their hooks, retried after a failure; served ones wait', async () => {
    const swept = gated('recov.hooks-swept')
    const ended = gated('recov.hooks-ended')
    const served = gated('recov.hooks-served')
    ended.state.release()
    served.state.release()
    const failing: Middleware = {
      name: 'down',
      runPost: () => {
        throw new Error('post hook down')
      },
    }
    const owner = testRuntime({
      schema: db.schema,
      workflows: [swept.workflow, ended.workflow, served.workflow],
      middleware: [failing],
      maxPostHookAttempts: 1000,
    })
    await owner.open()
    const start = async (wf: typeof swept) => (await owner.start(wf.workflow, {}, { purpose: 'test' })).runId
    const [sweptRun, endedRun, servedRun] = [await start(swept), await start(ended), await start(served)]
    await until(() => swept.state.entered === 1, 'in the step')
    for (const id of [endedRun, servedRun]) expect((await owner.wait(id, { pollMs: 20 })).status).toBe('done')
    await owner.close()
    // Another process serves `served` and is down.
    const down = testRuntime({
      schema: db.schema,
      workflows: [served.workflow],
      processName: 'recov-down',
      middleware: [failing],
      maxPostHookAttempts: 1000,
    })
    await down.open()
    await until(async () => {
      const { rowCount } = await sql.pool.query(
        `select 1 from "${db.schema}".process_workflows where process = 'recov-down'`,
      )
      return rowCount
    }, 'the serving process registered')
    await down.close()

    const seen: string[] = []
    const spy: Middleware = {
      name: 'spy',
      runPost: (args) => {
        const first = !seen.includes(args.runId)
        seen.push(args.runId)
        if (first) throw new Error('first delivery fails')
      },
    }
    const options = { schema: db.schema, workflows: [], middleware: [spy], unknownWorkflowGraceMs: 300 }
    const plain = testRuntime(options)
    await plain.open()
    expect((await plain.wait(sweptRun, { pollMs: 20 })).status).toBe('failed')
    await Bun.sleep(700) // past the grace period and several recovery ticks
    await plain.close()
    expect(seen).toEqual([])

    const { rows: before } = await sql.pool.query(
      `select id, post_hooks_attempts as n from "${db.schema}".runs where id = any($1)`,
      [[sweptRun, endedRun]],
    )
    const attempts = new Map(before.map((r) => [r.id, r.n]))
    const host = testRuntime({ ...options, redeliverUnserved: true })
    await host.open()
    try {
      for (const id of [sweptRun, endedRun]) {
        await until(async () => (await sql.run(id))?.post_hooks_at, 'the redelivered hooks')
        expect(seen.filter((s) => s === id)).toHaveLength(2)
        expect(await sql.run(id)).toMatchObject({
          post_hooks_attempts: attempts.get(id) + 1,
          post_hooks_failed_at: null,
        })
      }
      await Bun.sleep(300)
      expect(seen).not.toContain(servedRun)
      expect((await sql.run(servedRun))?.post_hooks_at).toBeNull()
    } finally {
      await host.close()
    }
  })
})
