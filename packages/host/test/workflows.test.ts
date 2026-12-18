import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { defineWorkflow } from '@agent-workflows/runtime'
import { z } from 'zod'
import { createCapabilities, createRegistry } from '@agent-workflows/capabilities'
import { fakeTransports } from '@agent-workflows/testing/transports'
import { type HostWorkflow, withOutputType } from '../src/operations.ts'
import { createFactoryScreen } from '../src/workflows/factory-screen/index.ts'
import { discoverWorkflowModules } from '../src/workflows/registry.ts'
import { createCheckWorkflows } from '../src/workflows/check/index.ts'
import { captureLogger, startTestHost, type TestHost, until } from './support.ts'

let t: TestHost
beforeAll(async () => {
  t = await startTestHost({ prefix: 'wf' })
})
afterAll(async () => {
  await t.close()
})

const run = async (id: string) => (await t.pool.query(`select * from "${t.schema}".runs where id = $1`, [id])).rows[0]

describe('a live run carries its workflow typical wall time', () => {
  test('202 states hold typicalWallS (rounded seconds) when the store knows it; an ended run holds none', async () => {
    const typical = await startTestHost({
      prefix: 'wfp95',
      wrapStore: (store) => ({ ...store, typicalWallS: async (id) => (id === 'hold.open' ? 7.4 : null) }),
    })
    try {
      const started = await typical.json(await typical.call('/workflows/hold/open', { body: {} }))
      expect(started.status).toBe(202)
      expect(started.body.typicalWallS).toBe(7)
      const waited = await typical.json(
        await typical.call(`/runs/${started.body.runId}/wait`, { method: 'POST', headers: { prefer: 'wait=0.2' } }),
      )
      expect(waited.body.typicalWallS).toBe(7)
      const quick = await typical.json(
        await typical.call('/workflows/echo/say', { body: { text: 'hi' }, headers: { prefer: 'wait=10' } }),
      )
      expect(quick.status).toBe(200)
      expect(quick.body.typicalWallS).toBeUndefined()
      await typical.call(`/runs/${started.body.runId}/cancel`, { method: 'POST' })
    } finally {
      await typical.close()
    }
  })
})

describe('workflow start', () => {
  test('a run that ends within the wait is 200 done with its output', async () => {
    const { status, body } = await t.json(
      await t.call('/workflows/echo/say', { body: { text: 'hi' }, headers: { prefer: 'wait=10' } }),
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ workflowId: 'echo.say', status: 'done', output: { text: 'hi' } })
    expect(body.runId).toBeString()
    expect(body.error).toBeUndefined()
  })

  test('no Prefer is wait 0: 202 with the state at that moment, never an error', async () => {
    const { status, body } = await t.json(await t.call('/workflows/hold/open', { body: {} }))
    expect(status).toBe(202)
    expect(['pending', 'running']).toContain(body.status)
    expect(body.output).toBeUndefined()
    await t.call(`/runs/${body.runId}/cancel`, { method: 'POST' })
  })

  test('202 after a short wait, then run wait → 200 once the run ends', async () => {
    const enteredBefore = t.gate.entered
    const started = await t.json(await t.call('/workflows/hold/open', { body: {}, headers: { prefer: 'wait=0.2' } }))
    expect(started.status).toBe(202)
    const { runId } = started.body

    const still = await t.json(await t.call(`/runs/${runId}/wait`, { method: 'POST', headers: { prefer: 'wait=0.2' } }))
    expect(still.status).toBe(202)
    expect(['pending', 'running']).toContain(still.body.status) // under load the drive may not have claimed it yet

    const waiting = t.call(`/runs/${runId}/wait`, { method: 'POST', headers: { prefer: 'wait=20' } })
    // The gate is released only once the run's step waits on it: a release before that would be reset away.
    await until(() => t.gate.entered > enteredBefore, 'hold step waiting on the gate')
    t.gate.release()
    t.gate.reset()
    const ended = await t.json(await waiting)
    expect(ended.status).toBe(200)
    expect(ended.body).toMatchObject({ runId, status: 'done', output: { done: true } })

    expect((await t.json(await t.call(`/runs/${runId}`))).status).toBe(200)
  })

  test('an empty body starts a workflow whose input is all defaults', async () => {
    const response = await t.call('/workflows/echo/say', { method: 'POST', headers: { prefer: 'wait=10' } })
    expect(response.status).toBe(200)
    expect((await response.json()).output).toEqual({ text: 'hello' })
  })

  test('an unknown input key is 400 and starts nothing, on a workflow with defaults too', async () => {
    const before = (await t.pool.query(`select count(*)::int as n from "${t.schema}".runs`)).rows[0].n
    for (const [path, body] of [
      ['/workflows/smoke/ping', { text: 'x', txet: 'typo' }],
      ['/workflows/echo/say', { text: 'x', extra: 1 }],
    ] as const) {
      const { status, body: error } = await t.json(await t.call(path, { body }))
      expect(status).toBe(400)
      expect(error).toMatchObject({ code: 'BAD_REQUEST', status: 400 })
    }
    expect((await t.pool.query(`select count(*)::int as n from "${t.schema}".runs`)).rows[0].n).toBe(before)
    // oxlint-disable-next-line typescript/no-explicit-any -- the OpenAPI document is asserted path by path
    const doc = (await t.host.openapi()) as Record<string, any>
    expect(
      doc.paths['/workflows/smoke/ping'].post.requestBody.content['application/json'].schema.additionalProperties,
    ).toBe(false)
  })

  test('a done run whose output is null keeps `output: null` in every body', async () => {
    const started = await t.json(await t.call('/workflows/nothing/null', { body: {}, headers: { prefer: 'wait=10' } }))
    expect(started.status).toBe(200)
    expect(started.body).toMatchObject({ status: 'done', output: null })
    expect('output' in started.body).toBe(true)
    for (const body of [
      (await t.json(await t.call(`/runs/${started.body.runId}`))).body,
      (await t.json(await t.call(`/runs/${started.body.runId}/wait`, { method: 'POST' }))).body,
    ]) {
      expect(body).toEqual(started.body)
    }
    // ... while a run that has not produced output has no `output` key
    const held = await t.json(await t.call('/workflows/hold/open', { body: {} }))
    expect('output' in held.body).toBe(false)
    await t.call(`/runs/${held.body.runId}/cancel`, { method: 'POST' })
  })

  test('an invalid input is 400 BAD_REQUEST and starts nothing', async () => {
    const before = (await t.pool.query(`select count(*)::int as n from "${t.schema}".runs`)).rows[0].n
    const { status, body } = await t.json(await t.call('/workflows/echo/say', { body: { text: 7 } }))
    expect(status).toBe(400)
    expect(body).toMatchObject({ code: 'BAD_REQUEST', status: 400 })
    expect((await t.pool.query(`select count(*)::int as n from "${t.schema}".runs`)).rows[0].n).toBe(before)
    const junk = await t.json(await t.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=soon' } }))
    expect(junk.status).toBe(400)
  })

  test('an Idempotency-Key replay returns the same run, and only one exists', async () => {
    const key = `key-${crypto.randomUUID()}`
    const first = await t.json(
      await t.call('/workflows/echo/say', {
        body: { text: 'once' },
        headers: { 'idempotency-key': key, prefer: 'wait=10' },
      }),
    )
    const second = await t.json(
      await t.call('/workflows/echo/say', {
        body: { text: 'once' },
        headers: { 'idempotency-key': key, prefer: 'wait=10' },
      }),
    )
    expect(second.status).toBe(200)
    expect(second.body.runId).toBe(first.body.runId)
    const count = await t.pool.query(`select count(*)::int as n from "${t.schema}".runs where idempotency_key = $1`, [
      key,
    ])
    expect(count.rows[0].n).toBe(1)
  })

  test('a replay with a different body is 409 CONFLICT naming the key; the first run stands', async () => {
    const key = `conflict-${crypto.randomUUID()}`
    const headers = { 'idempotency-key': key, prefer: 'wait=10' }
    const first = await t.json(await t.call('/workflows/echo/say', { body: { text: 'one' }, headers }))
    const second = await t.json(await t.call('/workflows/echo/say', { body: { text: 'two' }, headers }))
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ defined: true, code: 'CONFLICT', status: 409 })
    expect(second.body.message).toContain(`"${key}"`)
    expect(second.body.data).toEqual({ runId: first.body.runId })
    const rows = await t.pool.query(`select input from "${t.schema}".runs where idempotency_key = $1`, [key])
    expect(rows.rows).toEqual([{ input: { text: 'one' } }])
    // the same body still replays; so does a body that differs only in what the defaults fill in
    expect((await t.json(await t.call('/workflows/echo/say', { body: { text: 'one' }, headers }))).body.runId).toBe(
      first.body.runId,
    )
  })

  test('the purpose defaults to prod and follows x-agw-purpose; a bad one is 400', async () => {
    const plain = await t.json(await t.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10' } }))
    const eval_ = await t.json(
      await t.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10', 'x-agw-purpose': 'eval' } }),
    )
    expect((await run(plain.body.runId)).purpose).toBe('prod')
    expect((await run(eval_.body.runId)).purpose).toBe('eval')
    const bad = await t.call('/workflows/echo/say', { body: {}, headers: { 'x-agw-purpose': 'has space' } })
    expect(bad.status).toBe(400)
  })

  test("a traceparent header is the run's caller trace, and a wait does not change it", async () => {
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
    const started = await t.json(
      await t.call('/workflows/echo/say', { body: { text: 'traced' }, headers: { prefer: 'wait=10', traceparent } }),
    )
    expect(await run(started.body.runId)).toMatchObject({ traceparent, trace_id: '0af7651916cd43dd8448eb211c80319c' })
    await t.call(`/runs/${started.body.runId}/wait`, {
      method: 'POST',
      headers: { prefer: 'wait=1', traceparent: 'x' },
    })
    expect(await run(started.body.runId)).toMatchObject({ traceparent, trace_id: '0af7651916cd43dd8448eb211c80319c' })
    const plain = await t.json(await t.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10' } }))
    expect((await run(plain.body.runId)).traceparent).toBeNull()
  })

  test('a failed run is 200 with status failed and error.kind', async () => {
    const { status, body } = await t.json(
      await t.call('/workflows/boom/fail', { body: {}, headers: { prefer: 'wait=10' } }),
    )
    expect(status).toBe(200)
    expect(body.status).toBe('failed')
    expect(body.error).toEqual({ kind: 'step_failed', message: expect.stringContaining('boom') })
    expect(body.output).toBeUndefined()
  })
})

test('a failed journal read after the start still reports the run id', async () => {
  let failing = false
  const logger = captureLogger()
  const flaky = await startTestHost({
    prefix: 'flaky',
    logger,
    wrapStore: (store) => ({
      ping: () => store.ping(),
      get: (id) => (failing ? Promise.reject(new Error('connection lost')) : store.get(id)),
    }),
  })
  try {
    failing = true
    const { status, body } = await flaky.json(
      await flaky.call('/workflows/echo/say', { body: { text: 'x' }, headers: { prefer: 'wait=5' } }),
    )
    failing = false
    expect(status).toBe(202)
    expect(body).toMatchObject({ workflowId: 'echo.say', status: 'pending' })
    const row = (await flaky.pool.query(`select status from "${flaky.schema}".runs where id = $1`, [body.runId]))
      .rows[0]
    expect(row).toBeDefined()
    expect(logger.lines.some((l) => l.level === 'error' && l.message.includes('answering 202'))).toBe(true)
  } finally {
    await flaky.close()
  }
})

describe('a held wait survives transient read failures', () => {
  function flakyHost(prefix: string) {
    const control = { fail: 0, reads: 0 }
    const logger = captureLogger()
    const host = startTestHost({
      prefix,
      logger,
      wrapStore: (store) => ({
        ping: () => store.ping(),
        get: (id) => {
          control.reads++
          if (control.fail > 0) {
            control.fail--
            return Promise.reject(new Error('connection reset'))
          }
          return store.get(id)
        },
      }),
    })
    return { control, logger, host }
  }

  test('failed reads are logged and retried inside the wait; the run state still comes back', async () => {
    const { control, logger, host } = flakyHost('retry')
    const h = await host
    try {
      const done = await h.json(
        await h.call('/workflows/echo/say', { body: { text: 'ok' }, headers: { prefer: 'wait=10' } }),
      )
      control.fail = 3
      const waited = await h.json(
        await h.call(`/runs/${done.body.runId}/wait`, { method: 'POST', headers: { prefer: 'wait=10' } }),
      )
      expect(waited.status).toBe(200)
      expect(waited.body).toEqual(done.body)
      const warns = logger.lines.filter((l) => l.level === 'warn' && l.message === 'run state read failed')
      expect(warns.map((w) => w.meta?.attempt)).toEqual([1, 2, 3])
    } finally {
      await h.close()
    }
  })

  test('reads that keep failing end the wait with the error after 5 in a row, long before the deadline', async () => {
    const { control, host } = flakyHost('dead')
    const h = await host
    try {
      const done = await h.json(await h.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10' } }))
      control.fail = Number.POSITIVE_INFINITY
      control.reads = 0
      const started = Date.now()
      const { status, body } = await h.json(
        await h.call(`/runs/${done.body.runId}/wait`, { method: 'POST', headers: { prefer: 'wait=60' } }),
      )
      expect(status).toBe(500)
      expect(body).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', defined: false })
      expect(control.reads).toBe(5)
      expect(Date.now() - started).toBeLessThan(3000)
    } finally {
      await h.close()
    }
  })

  test('the deadline bounds the retries too', async () => {
    const { control, host } = flakyHost('deadline')
    const h = await host
    try {
      const done = await h.json(await h.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10' } }))
      control.fail = Number.POSITIVE_INFINITY
      control.reads = 0
      const started = Date.now()
      // wait=0: a single read, no retry
      const none = await h.call(`/runs/${done.body.runId}/wait`, { method: 'POST' })
      expect(none.status).toBe(500)
      expect(control.reads).toBe(1)
      control.reads = 0
      const short = await h.call(`/runs/${done.body.runId}/wait`, { method: 'POST', headers: { prefer: 'wait=0.1' } })
      expect(short.status).toBe(500)
      expect(control.reads).toBeGreaterThan(1)
      expect(control.reads).toBeLessThan(5)
      expect(Date.now() - started).toBeLessThan(3000)
    } finally {
      await h.close()
    }
  })
})

describe('run ops', () => {
  test('status and wait of an unknown run are 404 NOT_FOUND', async () => {
    for (const [path, method] of [
      ['/runs/nope', 'GET'],
      ['/runs/nope/wait', 'POST'],
      ['/runs/nope/cancel', 'POST'],
    ] as const) {
      const { status, body } = await t.json(await t.call(path, { method }))
      expect(status).toBe(404)
      expect(body).toMatchObject({ code: 'NOT_FOUND', status: 404, message: 'Run nope not found' })
    }
  })

  test('cancel of a running run ends it cancelled (200 with its state)', async () => {
    const enteredBefore = t.gate.entered
    const started = await t.json(await t.call('/workflows/hold/open', { body: {}, headers: { prefer: 'wait=0.2' } }))
    // Under load the drive may not have claimed the run within the wait: it is running once its step waits on the gate.
    await until(() => t.gate.entered > enteredBefore, 'hold step waiting on the gate')
    expect((await run(started.body.runId)).status).toBe('running')
    const { status, body } = await t.json(await t.call(`/runs/${started.body.runId}/cancel`, { method: 'POST' }))
    expect(status).toBe(200)
    expect(body).toMatchObject({ runId: started.body.runId, status: 'cancelled', error: { kind: 'cancelled' } })
    const row = await until(async () => {
      const r = await run(started.body.runId)
      return r.status === 'cancelled' ? r : null
    }, 'cancelled row')
    expect(row.finished_at).not.toBeNull()
  })

  test('cancel validates Prefer before it cancels: a 400 changes nothing', async () => {
    const enteredBefore = t.gate.entered
    const started = await t.json(await t.call('/workflows/hold/open', { body: {}, headers: { prefer: 'wait=0.2' } }))
    await until(() => t.gate.entered > enteredBefore, 'hold step waiting on the gate')
    const bad = await t.call(`/runs/${started.body.runId}/cancel`, { method: 'POST', headers: { prefer: 'wait=soon' } })
    expect(bad.status).toBe(400)
    expect((await run(started.body.runId)).cancel_requested_at).toBeNull()
    expect((await t.json(await t.call(`/runs/${started.body.runId}`))).body.status).toBe('running')
    await t.call(`/runs/${started.body.runId}/cancel`, { method: 'POST' })
  })

  test('cancel with an explicit wait=0 does not hold for the default grace', async () => {
    const started = await t.json(await t.call('/workflows/hold/open', { body: {}, headers: { prefer: 'wait=0.2' } }))
    const at = Date.now()
    const { status } = await t.json(
      await t.call(`/runs/${started.body.runId}/cancel`, { method: 'POST', headers: { prefer: 'wait=0' } }),
    )
    expect([200, 202]).toContain(status)
    expect(Date.now() - at).toBeLessThan(2000)
    await until(async () => (await run(started.body.runId)).status === 'cancelled', 'cancelled row')
  })

  test('cancel of an ended run is 200 with its state, every time', async () => {
    const done = await t.json(
      await t.call('/workflows/echo/say', { body: { text: 'x' }, headers: { prefer: 'wait=10' } }),
    )
    for (let i = 0; i < 2; i++) {
      const again = await t.json(await t.call(`/runs/${done.body.runId}/cancel`, { method: 'POST' }))
      expect(again.status).toBe(200)
      expect(again.body).toEqual(done.body)
    }
    const failed = await t.json(await t.call('/workflows/boom/fail', { body: {}, headers: { prefer: 'wait=10' } }))
    const cancelFailed = await t.json(await t.call(`/runs/${failed.body.runId}/cancel`, { method: 'POST' }))
    expect(cancelFailed.body.status).toBe('failed')
  })

  test('retry of an unknown run is 404, of a run that cannot be continued 400', async () => {
    const unknown = await t.json(await t.call('/runs/nope/retry', { method: 'POST' }))
    expect(unknown.status).toBe(404)
    const failed = await t.json(await t.call('/workflows/boom/fail', { body: {}, headers: { prefer: 'wait=10' } }))
    const refused = await t.json(await t.call(`/runs/${failed.body.runId}/retry`, { method: 'POST' }))
    expect(refused.status).toBe(400)
    expect(refused.body.message).toContain('cannot be continued')
  })

  test('run wait on an ended run answers at once, wait or not', async () => {
    const done = await t.json(await t.call('/workflows/echo/say', { body: {}, headers: { prefer: 'wait=10' } }))
    const started = Date.now()
    const waited = await t.json(
      await t.call(`/runs/${done.body.runId}/wait`, { method: 'POST', headers: { prefer: 'wait=30' } }),
    )
    expect(waited.status).toBe(200)
    expect(waited.body).toEqual(done.body)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('a wait stops when the client goes away', async () => {
    const started = await t.json(await t.call('/workflows/hold/open', { body: {}, headers: { prefer: 'wait=0.1' } }))
    const abort = new AbortController()
    const waiting = t.host.fetch(
      new Request(`http://127.0.0.1:7791/runs/${started.body.runId}/wait`, {
        method: 'POST',
        headers: { authorization: `Bearer ${(await import('./support.ts')).SECRET}`, prefer: 'wait=200' },
        signal: abort.signal,
      }),
    )
    await Bun.sleep(100)
    abort.abort()
    const outcome = await Promise.race([
      waiting.then(
        () => 'returned',
        () => 'returned',
      ),
      Bun.sleep(3000).then(() => 'hung'),
    ])
    expect(outcome).toBe('returned')
    await t.call(`/runs/${started.body.runId}/cancel`, { method: 'POST' })
  })
})

describe('internal workflows', () => {
  const probe = (id: string, internal?: true): HostWorkflow => ({
    workflow: defineWorkflow({
      id,
      version: 'v1',
      input: z.object({}),
      output: z.object({}),
      run: async () => ({}),
    }),
    ...(internal ? { internal } : {}),
  })

  test('an internal workflow has no HTTP route, no command, no schema entry', async () => {
    // The public control proves the filter below can see a workflow's route and command at all.
    const host = await startTestHost({
      prefix: 'wfint',
      extra: [probe('visible.probe'), probe('hidden.probe', true)],
    })
    try {
      // `agw schema` lists exactly the operations of this document.
      const doc = (await host.host.openapi()) as {
        paths: Record<string, Record<string, { 'x-cli'?: { command: string[] } }>>
      }
      const paths = Object.keys(doc.paths)
      const commands = Object.values(doc.paths).flatMap((ops) =>
        Object.values(ops).map((op) => op['x-cli']?.command.join(' ')),
      )
      expect(paths.filter((p) => p.includes('visible'))).toEqual(['/workflows/visible/probe'])
      expect(commands.filter((c) => c?.includes('visible'))).toEqual(['visible probe'])
      expect(paths.filter((p) => p.includes('hidden'))).toEqual([])
      expect(commands.filter((c) => c?.includes('hidden'))).toEqual([])
      // No route answers either: the runtime knows the workflow, the HTTP surface does not.
      const called = await host.call('/workflows/hidden/probe', { body: {} })
      expect(called.status).toBe(404)
    } finally {
      await host.close()
    }
  })
})

describe('output schema in the document', () => {
  type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; enum?: unknown[] }
  type Doc = {
    paths: Record<string, { post: { responses: Record<string, { content: Record<string, { schema: Schema }> }> } }>
  }
  const outputOf = (doc: Doc, path: string, status: '200' | '202') =>
    doc.paths[path]?.post.responses[status]?.content['application/json']?.schema.properties?.output

  test('every workflow answers with its own output schema, check included (`agw schema <workflow>` prints it)', async () => {
    const registry = createRegistry(createCapabilities({ transports: fakeTransports({}), env: {} }))
    const extra = createCheckWorkflows({ registry })
    const host = await startTestHost({ prefix: 'wfout', extra })
    try {
      const doc = (await host.host.openapi()) as unknown as Doc
      const check = outputOf(doc, '/workflows/check', '200')
      expect(Object.keys(check?.properties ?? {})).toEqual(expect.arrayContaining(['passed', 'steps', 'summary']))
      expect(outputOf(doc, '/workflows/echo/say', '200')?.properties?.text).toBeDefined()
      // 202 carries the same body: the run has not ended, but the shape is the same.
      expect(outputOf(doc, '/workflows/check', '202')).toEqual(check)
      // The run operations serve any workflow's state, so their output stays open.
      const status = doc.paths['/runs/{runId}'] as unknown as { get: Doc['paths'][string]['post'] }
      expect(status.get.responses['200']?.content['application/json']?.schema.properties?.output?.type).toBeUndefined()
    } finally {
      await host.close()
    }
  })
})

describe('withOutputType', () => {
  const state = (properties: unknown = { output: {} }) => ({
    responses: { '200': { content: { 'application/json': { schema: { type: 'object', properties } } } } },
  })
  type Typed = ReturnType<typeof state>
  const outputOf = (op: Typed) =>
    (op.responses['200'].content['application/json'].schema.properties as Record<string, Record<string, unknown>>)
      .output

  test("keeps the output schema's own description and adds one only when it has none", () => {
    const described = withOutputType(state(), { id: 'a.b', output: z.object({ n: z.number() }).describe('Mine') })
    expect(outputOf(described)).toMatchObject({ type: 'object', description: 'Mine' })
    const plain = withOutputType(state(), { id: 'a.b', output: z.object({ n: z.number() }) })
    expect(outputOf(plain)?.description).toBe("The workflow's output, once done")
  })

  test('a 200 response that is not an inline object schema is a boot error, not a silent skip', () => {
    for (const bad of [
      {},
      { responses: {} },
      { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/x' } } } } } },
    ]) {
      expect(() => withOutputType(bad, { id: 'a.b', output: z.object({}) })).toThrow(
        'workflow a.b: the generated 200 response',
      )
    }
  })

  test('an output schema that would produce $defs or a $ref, or that is cyclic, throws', () => {
    const named = z.object({ n: z.number() }).meta({ id: 'WfOutputNamed' })
    expect(() => withOutputType(state(), { id: 'a.b', output: z.object({ x: named, y: named }) })).toThrow(
      /\$ref or \$defs|Cycle/,
    )
    type Node = { next?: Node }
    const node: z.ZodType<Node> = z.object({ next: z.lazy(() => node).optional() })
    expect(() => withOutputType(state(), { id: 'a.b', output: node })).toThrow()
  })
})

describe('serverOnly', () => {
  test('every factory-* workflow is a server-only command: `agw schema --index` leaves the factory seats out', async () => {
    const dir = join(import.meta.dir, '..', 'src', 'workflows')
    const factory = (await discoverWorkflowModules(dir)).filter((m) => m.id.startsWith('factory-'))
    expect(factory.length).toBeGreaterThan(0)
    for (const module of factory) {
      const entries = module.create({ registry: {} } as never, { suites: {}, peers: [] } as never)
      expect(entries.length).toBeGreaterThan(0)
      for (const entry of entries) expect([module.id, entry.cli?.serverOnly]).toEqual([module.id, true])
    }
  })

  test('the emitted x-cli carries serverOnly only where it is set', async () => {
    const entries = createFactoryScreen({
      registry: createRegistry(createCapabilities({ transports: fakeTransports({}), env: {} })),
    })
    const host = await startTestHost({ prefix: 'wfso', extra: [entries] })
    try {
      const doc = (await host.host.openapi()) as {
        paths: Record<string, Record<string, { 'x-cli'?: { command: string[]; serverOnly?: boolean } }>>
      }
      const x = Object.values(doc.paths).flatMap((ops) => Object.values(ops).map((op) => op['x-cli']))
      expect(x.find((c) => c?.command.join(' ') === 'factory-screen')?.serverOnly).toBe(true)
      expect(x.find((c) => c?.command.join(' ') === 'run status')?.serverOnly).toBeUndefined()
    } finally {
      await host.close()
    }
  })
})
