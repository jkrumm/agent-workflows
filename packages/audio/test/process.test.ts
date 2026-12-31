// The audio process booted for real (Postgres, HTTP on port 0) with stub door handlers of the lanes' interface
// (`createSpeechHandler(deps)`, `createTranscriptionsHandler(deps)`): the process core, the ping workflow, the door's
// auth and its one run per request.
import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { defineWorkflowModule, type RunningHost } from '@agent-workflows/host'
import { defineWorkflow } from '@agent-workflows/runtime'
import { z } from 'zod'
import { freshSchema, inspector, PG_URL, until } from '@agent-workflows/testing/pg'
import { audioRoutes, createSpeechHandler, createTranscriptionsHandler, loopbackUpstream } from '../src/index.ts'
import { audioEvent, geminiAudio, prepMessage, startFakeGateway, streamBody } from '@agent-workflows/testing/gateway'
import { halfBody } from './half-body.ts'
import { fakeMedia, instantClock, silentLog, testConfig } from './support.ts'
import {
  type AudioWorkflowDeps,
  bootAudio,
  DOOR_WORKFLOW_IDS,
  type DoorEvent,
  type DoorHandlerDeps,
  type DoorHandlers,
  type Fetch,
  loadAudioProcessConfig,
} from '../src/process/index.ts'

/** The lanes' deps the workflows are built with (no request reaches IU in these tests). */
const AUDIO = { config: testConfig('https://gateway.example.com'), env: {} }
const SECRET = 'test-secret-0123456789abcdef-0123456789'
const HERMES = 'hermes-token-0123456789abcdef-0123456789'
const GATEWAY_ONLY = 'agw-opencode-token-0123456789abcdef-0123'
const db = freshSchema('audio')
const sql = inspector(db.schema)
const stateDir = tempDir('agw-audio-state-')

afterAll(async () => {
  await sql.close()
  await db.drop()
  rmSync(stateDir, { recursive: true, force: true })
})

const config = () =>
  loadAudioProcessConfig({
    HOME: tmpdir(),
    AGW_API_SECRET: SECRET,
    AGW_MACHINE: 'test-machine',
    AGW_PG_URL: PG_URL,
    AGW_PG_SCHEMA: db.schema,
    AGW_AUDIO_PORT: '0',
    AGW_AUDIO_STATE_DIR: stateDir,
    AGW_VERSION: 'test-sha',
  })

const call = (deps: DoorHandlerDeps, req: Request, extra: Partial<DoorEvent> = {}): DoorEvent => ({
  kind: 'call',
  latencyMs: 1,
  requestId: deps.requestId(req),
  caller: req.headers.get('x-audio-source') ?? deps.caller(req) ?? 'unknown',
  routeId: 'tts.gemini',
  model: 'gemini-tts',
  status: 200,
  costUsd: 0.002,
  costSource: 'rate',
  inputTokens: 100,
  outputTokens: 400,
  ...extra,
})

/** Lanes-shaped stubs: speech streams two chunks and records two calls (one failed attempt) and a summary at body end. */
function stubHandlers(hold?: Promise<void>): DoorHandlers & { seen: string[] } {
  const seen: string[] = []
  return {
    seen,
    speech: (deps) => async (req) => {
      const json = (await req.json().catch(() => null)) as { input?: string } | null
      seen.push(deps.caller(req) ?? 'none')
      if (!json?.input)
        return Response.json(
          { error: { message: 'input is required', type: 'invalid_request_error' } },
          { status: 400 },
        )
      await hold
      deps.usage.record(
        call(deps, req, { status: 503, costUsd: 0, costSource: 'not-billed', inputTokens: 0, outputTokens: 0 }),
      )
      deps.usage.record(call(deps, req))
      const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])]
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks.shift()
          if (next) return controller.enqueue(next)
          deps.usage.record({ ...call(deps, req), kind: 'request', requestedModel: 'tts-1' })
          controller.close()
        },
      })
      return new Response(body, { headers: { 'content-type': 'audio/pcm' } })
    },
    transcriptions: () => async () => Response.json({ text: 'hallo' }),
  }
}

/** The grace a finished run waits for a missing summary: short here, so a test does not wait the real 2 s. */
const TEST_GRACE_MS = 20

async function start(
  handlers: DoorHandlers,
  fetch?: Fetch,
  /** `null`: the door's default grace. */
  summaryGraceMs: number | null = TEST_GRACE_MS,
  drainCapMs?: number,
): Promise<RunningHost & { url: string }> {
  const running = await bootAudio(
    {
      audio: AUDIO,
      config: config(),
      handlers,
      // agw-opencode is in the file but gateway-only: the door must refuse it.
      tokens: new Map([
        ['hermes', HERMES],
        ['agw-opencode', GATEWAY_ONLY],
      ]),
      ...(fetch ? { fetch } : {}),
      ...(summaryGraceMs === null ? {} : { summaryGraceMs }),
    },
    drainCapMs === undefined ? {} : { drainCapMs },
  )
  return { ...running, url: `http://127.0.0.1:${running.port}` }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

/** The run once it ended `failed`: its row, and the `request` step's row (its usage stays there). */
async function failedRun(runId: string) {
  const row = await until(async () => {
    const found = await sql.run(runId)
    return found?.status === 'failed' ? found : undefined
  }, `run ${runId} failed`)
  return { row, step: await sql.step(runId, 'request') }
}

describe('the audio process', () => {
  test('health, a contract of its own workflows only, and agw audio ping recorded end to end', async () => {
    const audio = await start(stubHandlers())
    try {
      const health = await (await fetch(`${audio.url}/health`)).json()
      expect(health).toEqual({ status: 'ok', version: 'test-sha' })

      const doc = (await (await fetch(`${audio.url}/openapi.json`, { headers: bearer(SECRET) })).json()) as {
        paths: Record<string, Record<string, { operationId: string; 'x-cli'?: { command: string[] } }>>
      }
      const ops = Object.values(doc.paths).flatMap((methods) => Object.values(methods))
      const commands = ops.map((op) => op['x-cli']?.command.join(' '))
      expect(commands).toContain('audio ping')
      // The podcast tree: the room and the publish follow-up are commands; production and its units are internal.
      expect(commands).toContain('podcast')
      expect(commands).toContain('podcast-publish')
      expect(Object.keys(doc.paths).some((path) => path.startsWith('/workflows/podcast/produce'))).toBe(false)
      // Workflows and run operations only: no capability (the host serves them; two processes declaring one is a CLI
      // conflict) and no door route. The workflow set grows with the tree (`src/workflows/*/module.ts`).
      expect(Object.keys(doc.paths).filter((path) => !/^\/(workflows|runs)\//.test(path))).toEqual([])

      expect((await fetch(`${audio.url}/openapi.json`)).status).toBe(401)
      const res = await fetch(`${audio.url}/workflows/audio/ping`, {
        method: 'POST',
        headers: { ...bearer(SECRET), prefer: 'wait=20', 'x-agw-purpose': 'verify' },
      })
      const state = (await res.json()) as { runId: string; status: string; output: unknown }
      expect(state.status).toBe('done')
      expect(state.output).toEqual({ process: 'audio', pong: true })
      const row = await sql.run(state.runId)
      expect(row?.purpose).toBe('verify')
    } finally {
      await audio.shutdown()
    }
  })

  test('it leaves the closing hooks of a run no process serves to the host', async () => {
    const audio = await start(stubHandlers())
    try {
      const runId = crypto.randomUUID()
      await sql.pool.query(
        `insert into "${db.schema}".runs (id, workflow, root_id, status, purpose, input, input_hash, lock_key, version_started, finished_at, updated_at)
         values ($1, 'gone.workflow', $1, 'failed', 'test', '{}', 'h', 1, 'v1', now() - interval '1 hour', now() - interval '1 hour')`,
        [runId],
      )
      await Bun.sleep(2_500) // past a recovery tick (2 s)
      expect(await sql.run(runId)).toMatchObject({ post_hooks_at: null, post_hooks_attempts: 0 })
    } finally {
      await audio.shutdown()
    }
  })

  test('the door: 401 without a caller token, the legacy 400 on a bad body, one run per request with its cost', async () => {
    const handlers = stubHandlers()
    const audio = await start(handlers)
    try {
      const body = JSON.stringify({ model: 'tts-1', input: 'Hallo', voice: 'Charon', response_format: 'pcm' })
      const refused = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body })
      expect(refused.status).toBe(401)
      expect(await refused.json()).toEqual({ error: { message: 'unauthorized', type: 'invalid_request_error' } })
      expect(refused.headers.get('www-authenticate')).toBe('Bearer')
      const wrong = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body, headers: bearer(`${HERMES}x`) })
      expect(wrong.status).toBe(401)
      const gatewayOnly = await fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        body,
        headers: bearer(GATEWAY_ONLY),
      })
      expect(gatewayOnly.status).toBe(401)
      expect(handlers.seen).toEqual([])

      const bad = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(SECRET) })
      expect(bad.status).toBe(400)
      expect(((await bad.json()) as { error: { type: string } }).error.type).toBe('invalid_request_error')
      const badRun = bad.headers.get('agw-run-id')
      expect(badRun).toBeTruthy()

      // The suffix form legacy accepted (`/audio/speech` without `/v1`) and a Hermes token.
      const ok = await fetch(`${audio.url}/audio/speech`, { method: 'POST', body, headers: bearer(HERMES) })
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-type')).toBe('audio/pcm')
      const runId = ok.headers.get('agw-run-id')
      expect(runId).toBeTruthy()
      expect([...new Uint8Array(await ok.arrayBuffer())]).toEqual([1, 2, 3])

      const done = await until(async () => {
        const row = await sql.run(runId as string)
        return row?.status === 'done' ? row : undefined
      }, 'the door run')
      expect(done.workflow).toBe(DOOR_WORKFLOW_IDS.speech)
      expect(done.purpose).toBe('prod')
      expect(done.input).toMatchObject({ caller: 'hermes', source: null, path: '/audio/speech' })
      expect(done.output).toEqual({
        status: 200,
        route: 'tts.gemini',
        model: 'gemini-tts',
        requestedModel: 'tts-1',
        costUsd: 0.002,
        calls: 2,
        complete: true,
        ended: 'done',
      })
      const step = await sql.step(runId as string, 'request')
      expect(Number(step?.cost)).toBeCloseTo(0.002, 6)
      expect(Number(step?.tokens_input)).toBe(100)

      // The caller's 400 above is the run's failure: `invalid_input`, the status and the envelope's message in it.
      const { row: badRow, step: badStep } = await failedRun(badRun as string)
      expect(badRow.input).toMatchObject({ caller: PLATFORM })
      expect(badRow.error_kind).toBe('invalid_input')
      expect(String(badRow.error)).toBe('door answered 400: input is required')
      expect(badStep?.status).toBe('done')
      expect(badStep?.output).toMatchObject({ status: 400, calls: 0, complete: false, costUsd: 0 })
    } finally {
      await audio.shutdown()
    }
  })

  test("a module's deps carry the journal (pool and schema), which the podcast room reads", async () => {
    let seen: AudioWorkflowDeps['journal'] | undefined
    const probe = defineWorkflowModule({
      id: 'probe',
      create(deps) {
        seen = (deps as AudioWorkflowDeps).journal
        const workflow = defineWorkflow({
          id: 'audio.probe',
          version: 'v1',
          input: z.object({}),
          output: z.object({ n: z.number() }),
          run: async (ctx) =>
            ctx.step('read', async () => {
              const { rows } = await (seen as AudioWorkflowDeps['journal']).db.query(
                `select count(*)::int as n from "${db.schema}".runs`,
              )
              return { n: (rows[0] as { n: number }).n }
            }),
        })
        return [{ workflow }]
      },
    })
    const running = await bootAudio({
      audio: AUDIO,
      config: config(),
      handlers: stubHandlers(),
      tokens: new Map(),
      modules: [{ ...probe, file: 'probe/module.ts' }],
    })
    try {
      expect(seen?.schema).toBe(db.schema)
      const res = await fetch(`http://127.0.0.1:${running.port}/workflows/audio/probe`, {
        method: 'POST',
        headers: { ...bearer(SECRET), prefer: 'wait=20' },
      })
      const state = (await res.json()) as { status: string; output: { n: number } }
      expect(state.status).toBe('done')
      expect(state.output.n).toBeGreaterThan(0)
    } finally {
      await running.shutdown()
    }
  })

  test("the lanes' real door handlers, mounted: a pcm stream and a bad body, each one recorded run", async () => {
    const iu = startFakeGateway({
      geminiStream: () => streamBody(audioEvent(new Uint8Array(4800)), audioEvent(new Uint8Array(4800))),
    })
    const lanes = {
      config: testConfig(iu.url),
      media: fakeMedia,
      clock: instantClock,
      log: silentLog,
    }
    const audio = await start(
      {
        speech: (deps) => createSpeechHandler({ ...lanes, ...deps }),
        transcriptions: (deps) => createTranscriptionsHandler({ ...lanes, ...deps }),
      },
      iu.fetch,
    )
    try {
      const pcm = await fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        headers: { ...bearer(HERMES), 'content-type': 'application/json', 'x-agw-purpose': 'door-test' },
        body: JSON.stringify({ model: LITE, input: 'Hallo.', voice: 'Charon', response_format: 'pcm' }),
      })
      expect(pcm.status).toBe(200)
      const pcmRun = pcm.headers.get('agw-run-id') as string
      // The upstream call is attributed to the door's own run: a root run, step `request`, the caller's purpose.
      const upstream = iu.requests.find((r) => r.route === 'geminiStream')?.headers
      expect(upstream?.get('x-agw-run-id')).toBe(pcmRun)
      expect(upstream?.get('x-agw-session')).toBe(pcmRun)
      expect(upstream?.get('x-agw-workflow')).toBe('door.speech')
      expect(upstream?.get('x-agw-step')).toBe('request')
      expect(upstream?.get('x-agw-purpose')).toBe('door-test')
      // Who asked is the credential's caller; a client header cannot change it.
      expect(upstream?.get('x-agw-origin')).toBe('hermes')
      expect(upstream?.get('x-agw-usage')).toBe('caller')
      expect(upstream?.get('authorization')).toBe('Bearer test-secret')
      expect((await pcm.arrayBuffer()).byteLength).toBe(9600)
      const bad = await fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        body: 'model=x',
        headers: bearer(SECRET),
      })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({
        error: { message: 'request body must be valid JSON', type: 'invalid_request_error' },
      })
      const badRun = bad.headers.get('agw-run-id') as string

      const done = (id: string) =>
        until(async () => {
          const row = await sql.run(id)
          return row?.status === 'done' ? row : undefined
        }, `run ${id}`)
      const pcmRow = await done(pcmRun)
      expect(pcmRow.input).toMatchObject({ caller: 'hermes' })
      expect(pcmRow.output).toMatchObject({ status: 200, complete: true })
      expect((pcmRow.output as { calls: number }).calls).toBeGreaterThan(0)
      const bad400 = await failedRun(badRun)
      expect(bad400.row.error_kind).toBe('invalid_input')
      expect(bad400.step?.output).toMatchObject({ status: 400, calls: 0 })
    } finally {
      await audio.shutdown()
      iu.stop()
    }
  })

  test('a recording failure never fails the request: answered, no run under its id, the id logged', async () => {
    const errors = spyOn(console, 'error')
    const audio = await start(stubHandlers())
    try {
      const res = await fetch(`${audio.url}/v1/audio/transcriptions`, {
        method: 'POST',
        body: new FormData(),
        headers: { ...bearer(HERMES), 'x-agw-purpose': 'not a purpose!' },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ text: 'hallo' })
      const runId = res.headers.get('agw-run-id')
      expect(runId).toBeTruthy()
      expect(await sql.run(runId as string)).toBeUndefined()
      const logged = await until(
        () =>
          errors.mock.calls.find(
            ([line, meta]) =>
              String(line).includes('door request not recorded') && (meta as { runId?: string })?.runId === runId,
          ),
        'the not-recorded line with the id',
      )
      expect(logged).toBeTruthy()
    } finally {
      errors.mockRestore()
      await audio.shutdown()
    }
  })

  test('only the exact door paths are the door: a workflow path that ends like one reaches the API', async () => {
    const audio = await start(stubHandlers())
    try {
      for (const path of ['/workflows/audio/speech', '/v2/audio/speech', '/v1/audio/speech/x']) {
        const res = await fetch(`${audio.url}${path}`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
        // The API's own answer to a door token: its 401 envelope, not the door's.
        expect(res.status).toBe(401)
        expect(((await res.json()) as { code?: string }).code).toBe('UNAUTHORIZED')
      }
    } finally {
      await audio.shutdown()
    }
  })

  test('a client that goes away mid-stream ends the record: the run finishes incomplete, it never stays running', async () => {
    const handlers: DoorHandlers = {
      speech: (deps) => async (req) => {
        deps.usage.record(call(deps, req))
        // A stream that never ends on its own: only the client going away stops it.
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array(1024)),
        })
        return new Response(body, { headers: { 'content-type': 'audio/pcm' } })
      },
      transcriptions: () => async () => Response.json({ text: '' }),
    }
    const audio = await start(handlers, undefined, null)
    try {
      const abort = new AbortController()
      const res = await fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        body: '{}',
        headers: bearer(HERMES),
        signal: abort.signal,
      })
      const runId = res.headers.get('agw-run-id') as string
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      abort.abort()
      await reader.read().catch(() => undefined)
      const done = await until(
        async () => {
          const row = await sql.run(runId)
          return row?.status === 'done' ? row : undefined
        },
        'the cut run',
        15_000,
      )
      expect(done.output).toMatchObject({ calls: 1, complete: false, costUsd: 0.002, ended: 'client-gone' })
    } finally {
      await audio.shutdown()
    }
  }, 30_000)

  test('a pcm stream the client cancels is client-gone, whatever the abort signal says by then', async () => {
    const handlers = stubHandlers()
    handlers.speech = (deps) => async (req) => {
      deps.usage.record(call(deps, req))
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(1024)),
      })
      return new Response(body, { headers: { 'content-type': 'audio/pcm' } })
    }
    const audio = await start(handlers)
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      const runId = res.headers.get('agw-run-id') as string
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      // The reader goes away; the request's fetch is never aborted.
      await reader.cancel()
      const done = await until(
        async () => {
          const row = await sql.run(runId)
          return row?.status === 'done' ? row : undefined
        },
        'the cancelled stream run',
        15_000,
      )
      expect(done.output).toMatchObject({ calls: 1, complete: false, ended: 'client-gone' })
    } finally {
      await audio.shutdown()
    }
  }, 30_000)

  test('a client that leaves after Gemini answered and before the first audio: the cost is unknown, not none', async () => {
    const encoder = new TextEncoder()
    // Gemini answers 200 and sends usage, never audio.
    const silent = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => c.enqueue(encoder.encode('data: {"usageMetadata":{"promptTokenCount":4}}\n\n')),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    // The whole-file call: 200 headers and half a JSON body.
    const half = () =>
      new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(encoder.encode('{"candidates":[')) }), {
        headers: { 'content-type': 'application/json' },
      })
    const iu = startFakeGateway({
      gemini: half,
      geminiStream: silent,
      messages: () => prepMessage({ lang: 'de', chunks: [{ text: 'Hallo Welt.' }] }),
    })
    const logged: string[] = []
    let hangUp = () => {}
    const handlers = stubHandlers()
    handlers.speech = (door) =>
      createSpeechHandler({
        config: testConfig(iu.url),
        media: fakeMedia,
        clock: instantClock,
        log: { ...silentLog, error: (message) => logged.push(message) },
        ...door,
      })
    const audio = await start(handlers, async (url, init) => {
      const res = await iu.fetch(url, init)
      // Once the handler holds the 200.
      if (url.includes('enerateContent')) setTimeout(() => hangUp(), 20)
      return res
    })
    try {
      // Without and with a preparing call recorded before the one cut off.
      for (const [format, summarize] of [
        ['pcm', false],
        ['pcm', true],
        ['mp3', false],
        ['mp3', true],
      ] as const) {
        const source = `cut-${format}-${summarize}`
        const abort = new AbortController()
        hangUp = () => abort.abort()
        const pending = fetch(`${audio.url}/v1/audio/speech`, {
          method: 'POST',
          body: JSON.stringify({ input: 'Hallo Welt.', response_format: format, summarize }),
          headers: { ...bearer(HERMES), 'x-audio-source': source },
          signal: abort.signal,
        }).catch(() => undefined)
        await pending
        const done = await until(
          async () => {
            const {
              rows: [row],
            } = await sql.pool.query<{ id: string }>(
              `SELECT id FROM "${db.schema}".runs WHERE input->>'source' = '${source}' AND status = 'done' AND post_hooks_at IS NOT NULL`,
            )
            return row ? await sql.run(row.id) : undefined
          },
          `the cut run ${source}`,
          15_000,
        )
        expect(done.output).toMatchObject({ calls: summarize ? 1 : 0, costUsd: null, ended: 'client-gone' })
        // The record says unknown too, never free: nothing priced, or the preparing call's cost as a lower bound.
        expect(Number(done.unpriced_calls)).toBe(1)
        if (summarize) expect(Number(done.cost)).toBeGreaterThan(0)
        else expect(done.cost).toBeNull()
      }
      expect(logged).not.toContain('gemini tts stream error')
    } finally {
      await audio.shutdown()
      iu.stop()
    }
  }, 30_000)

  test('a client that leaves before the upstream answers: the cost is unknown, also beside a priced call', async () => {
    const never = () => new Promise<Response>(() => {})
    const iu = startFakeGateway({
      gemini: never,
      geminiStream: never,
      replicateCreate: never,
      messages: () => prepMessage({ lang: 'de', chunks: [{ text: 'Hallo Welt.' }] }),
    })
    let hangUp = () => {}
    const handlers = stubHandlers()
    handlers.speech = (door) =>
      createSpeechHandler({
        config: testConfig(iu.url),
        media: fakeMedia,
        clock: instantClock,
        log: silentLog,
        ...door,
      })
    const audio = await start(handlers, async (url, init) => {
      // Once the synth call is on its way and unanswered.
      if (url.includes('enerateContent') || url.includes('/predictions')) setTimeout(() => hangUp(), 20)
      return iu.fetch(url, init)
    })
    const flash = audioRoutes()['audio.tts.elevenlabs-flash'].model
    try {
      // With summarize a preparing call is recorded before the one cut off.
      for (const [name, body, priced] of [
        ['pcm', { response_format: 'pcm', summarize: true }, true],
        ['mp3', { response_format: 'mp3', summarize: true }, true],
        ['replicate', { model: flash }, false],
      ] as const) {
        const source = `unanswered-${name}`
        const abort = new AbortController()
        hangUp = () => abort.abort()
        await fetch(`${audio.url}/v1/audio/speech`, {
          method: 'POST',
          body: JSON.stringify({ input: 'Hallo Welt.', ...body }),
          headers: { ...bearer(HERMES), 'x-audio-source': source },
          signal: abort.signal,
        }).catch(() => undefined)
        const done = await until(
          async () => {
            const {
              rows: [row],
            } = await sql.pool.query<{ id: string }>(
              `SELECT id FROM "${db.schema}".runs WHERE input->>'source' = '${source}' AND status = 'done' AND post_hooks_at IS NOT NULL`,
            )
            return row ? await sql.run(row.id) : undefined
          },
          `the cut run ${source}`,
          15_000,
        )
        expect(done.output).toMatchObject({ costUsd: null, ended: 'client-gone' })
        expect(Number(done.unpriced_calls)).toBe(1)
        if (priced) expect(Number(done.cost)).toBeGreaterThan(0)
      }
    } finally {
      await audio.shutdown()
      iu.stop()
    }
  }, 30_000)

  test('a 2xx whose body broke and was retried: the request is unpriced, never the retry alone', async () => {
    const iu = startFakeGateway({
      gemini: () => geminiAudio(new Uint8Array([1, 0, 2, 0])),
    })
    let synths = 0
    const handlers = stubHandlers()
    handlers.speech = (door) =>
      createSpeechHandler({
        config: testConfig(iu.url),
        media: fakeMedia,
        clock: instantClock,
        log: silentLog,
        ...door,
      })
    // The first synth reply is a 2xx whose body breaks off: injected at the port, a real server cannot send one.
    const audio = await start(handlers, async (url, init) =>
      url.includes(':generateContent') && synths++ === 0 ? halfBody() : iu.fetch(url, init),
    )
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        body: JSON.stringify({ input: 'Hallo Welt.', response_format: 'mp3' }),
        headers: { ...bearer(HERMES), 'x-audio-source': 'half-body' },
      })
      expect(res.status).toBe(200)
      await res.arrayBuffer()
      expect(synths).toBe(2)
      const done = await until(async () => {
        const {
          rows: [row],
        } = await sql.pool.query<{ id: string }>(
          `SELECT id FROM "${db.schema}".runs WHERE input->>'source' = 'half-body' AND status = 'done' AND post_hooks_at IS NOT NULL`,
        )
        return row ? await sql.run(row.id) : undefined
      }, 'the retried run')
      expect(done.output).toMatchObject({ costUsd: null })
      expect(Number(done.unpriced_calls)).toBe(1)
    } finally {
      await audio.shutdown()
      iu.stop()
    }
  }, 30_000)

  test('a client gone before the answer aborts the upstream call; the call billed after that is still recorded', async () => {
    let reached = () => {}
    const upstreamReached = new Promise<void>((resolve) => {
      reached = resolve
    })
    let upstreamAborted = false
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) =>
        new Promise<Response>((resolve) => {
          req.signal.addEventListener('abort', () => {
            upstreamAborted = true
            resolve(new Response('gone'))
          })
          reached()
        }),
    })
    const handlers = stubHandlers()
    let runId = ''
    handlers.speech = (deps) => async (req) => {
      runId = deps.requestId(req)
      try {
        await deps.fetch(`http://127.0.0.1:${upstream.port}/tts`)
      } catch {
        // The attempt the upstream had started: recorded after the client left, at the provider's charge.
        deps.usage.record(call(deps, req, { status: 499, costUsd: 0.001 }))
      }
      return new Response(null, { status: 499 })
    }
    const audio = await start(handlers)
    try {
      const abort = new AbortController()
      const answered = fetch(`${audio.url}/v1/audio/speech`, {
        method: 'POST',
        body: '{}',
        headers: bearer(HERMES),
        signal: abort.signal,
      }).catch(() => 'gone')
      await upstreamReached
      abort.abort()
      expect(await answered).toBe('gone')
      const done = await until(
        async () => {
          const row = await sql.run(runId)
          return row?.status === 'done' ? row : undefined
        },
        'the abandoned run',
        15_000,
      )
      expect(upstreamAborted).toBe(true)
      expect(done.output).toMatchObject({ calls: 1, costUsd: 0.001, ended: 'client-gone' })
    } finally {
      await audio.shutdown()
      await upstream.stop(true)
    }
  }, 30_000)

  test('a handler that cannot be built is the door 500 with its run id; the record closes at once', async () => {
    const handlers = stubHandlers()
    handlers.speech = () => {
      throw new Error('lane misconfigured')
    }
    const audio = await start(handlers)
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: { message: 'lane misconfigured', type: 'proxy_error' } })
      const runId = res.headers.get('agw-run-id') as string
      const { row, step } = await failedRun(runId)
      expect(row.error_kind).toBe('error')
      expect(String(row.error)).toBe('door answered 500: lane misconfigured')
      expect(step?.output).toMatchObject({ status: 500, calls: 0, complete: false, ended: 'done', costUsd: 0 })
    } finally {
      await audio.shutdown()
    }
  })

  test('an upstream 503 answer: the caller gets it unchanged, the run fails `error` with the call recorded', async () => {
    const handlers = stubHandlers()
    handlers.speech = (deps) => async (req) => {
      deps.usage.record(call(deps, req, { status: 503, costUsd: 0.003 }))
      return new Response('{"error":{"message":"upstream overloaded","type":"upstream_error"}}', {
        status: 503,
        headers: { 'content-type': 'application/json', 'x-upstream': 'kept' },
      })
    }
    const audio = await start(handlers)
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      expect(res.status).toBe(503)
      expect(res.headers.get('x-upstream')).toBe('kept')
      expect(await res.json()).toEqual({ error: { message: 'upstream overloaded', type: 'upstream_error' } })
      const { row, step } = await failedRun(res.headers.get('agw-run-id') as string)
      expect(row.error_kind).toBe('error')
      expect(String(row.error)).toBe('door answered 503: upstream overloaded')
      expect(step?.status).toBe('done')
      expect(step?.output).toMatchObject({ status: 503, calls: 1, costUsd: 0.003 })
      expect(Number(step?.cost)).toBeCloseTo(0.003, 6)
      expect(Number(step?.tokens_input)).toBe(100)
    } finally {
      await audio.shutdown()
    }
  })

  test('an upstream call that threw before reporting usage leaves the cost unknown, never 0', async () => {
    const handlers = stubHandlers()
    handlers.speech = (deps) => async () => {
      await deps.fetch('http://upstream.invalid/tts').catch(() => undefined)
      return Response.json({ error: { message: 'upstream unreachable', type: 'upstream_error' } }, { status: 502 })
    }
    const audio = await start(handlers, async () => {
      throw new TypeError('connection reset')
    })
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      expect(res.status).toBe(502)
      const { step } = await failedRun(res.headers.get('agw-run-id') as string)
      expect(step?.output).toMatchObject({ status: 502, calls: 0, costUsd: null })
    } finally {
      await audio.shutdown()
    }
  })

  test('an error body that is not an envelope is recorded truncated', async () => {
    const handlers = stubHandlers()
    handlers.speech = () => async () => new Response('x'.repeat(5000), { status: 422 })
    const audio = await start(handlers)
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      expect((await res.text()).length).toBe(5000)
      const { row } = await failedRun(res.headers.get('agw-run-id') as string)
      expect(row.error_kind).toBe('invalid_input')
      expect(String(row.error)).toBe(`door answered 422: ${'x'.repeat(300)}`)
    } finally {
      await audio.shutdown()
    }
  })

  test("a verify request the door refuses as the caller's fault is a done probe; a verify 5xx still fails", async () => {
    const handlers = stubHandlers()
    handlers.speech = () => async (req) =>
      new Response('{"error":{"message":"bad","type":"invalid_request_error"}}', {
        status: new URL(req.url).searchParams.has('boom') ? 503 : 400,
      })
    const audio = await start(handlers)
    try {
      const headers = { ...bearer(HERMES), 'x-agw-purpose': 'verify' }
      const probe = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers })
      expect(probe.status).toBe(400)
      const probeRun = probe.headers.get('agw-run-id') as string
      const done = await until(async () => {
        const row = await sql.run(probeRun)
        return row?.status === 'done' ? row : undefined
      }, `run ${probeRun} done`)
      expect(done.output).toMatchObject({ status: 400, probe: true })
      const real = await fetch(`${audio.url}/v1/audio/speech?boom`, { method: 'POST', body: '{}', headers })
      expect(real.status).toBe(503)
      const { row } = await failedRun(real.headers.get('agw-run-id') as string)
      expect(row.status).toBe('failed')
      const prod = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      expect(prod.status).toBe(400)
      await failedRun(prod.headers.get('agw-run-id') as string)
    } finally {
      await audio.shutdown()
    }
  })

  test("an event under another request's id is dropped, never put on this run", async () => {
    const handlers = stubHandlers()
    handlers.speech = (deps) => async (req) => {
      deps.usage.record({ ...call(deps, req), requestId: 'another-request' })
      deps.usage.record({ ...call(deps, req), kind: 'request' })
      return Response.json({ ok: true })
    }
    const audio = await start(handlers)
    try {
      const res = await fetch(`${audio.url}/v1/audio/speech`, { method: 'POST', body: '{}', headers: bearer(HERMES) })
      const runId = res.headers.get('agw-run-id') as string
      await res.arrayBuffer()
      const done = await until(async () => {
        const row = await sql.run(runId)
        return row?.status === 'done' ? row : undefined
      }, 'the run')
      expect(done.output).toMatchObject({ calls: 0, complete: true, costUsd: 0 })
    } finally {
      await audio.shutdown()
    }
  })

  // Explicit timeout: the first process's shutdown holds the cut request for the server's 5 s grace.
  test('a request cut by a restart: the next process fails its run as lost, it never hangs', async () => {
    let release = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    // A request still running at the drain's cap is the cut one.
    const first = await start(stubHandlers(hold), undefined, TEST_GRACE_MS, 100)
    let second: (RunningHost & { url: string }) | undefined
    try {
      const body = JSON.stringify({ model: 'tts-1', input: 'Hallo', voice: 'Charon' })
      const cut = fetch(`${first.url}/v1/audio/speech`, { method: 'POST', body, headers: bearer(HERMES) }).catch(
        () => 'cut',
      )
      const runId = await until(async () => {
        const { rows } = await sql.pool.query(
          `select id from "${db.schema}".runs where workflow = $1 and status = 'running' and input->>'caller' = 'hermes'
           and id not in (select run_id from "${db.schema}".steps where status <> 'running')`,
          [DOOR_WORKFLOW_IDS.speech],
        )
        return (rows[0] as { id: string } | undefined)?.id
      }, 'the running door run')
      await first.shutdown()
      release()
      await cut
      second = await start(stubHandlers())
      const failed = await until(
        async () => {
          const row = await sql.run(runId)
          return row?.status === 'failed' ? row : undefined
        },
        'the lost run',
        15_000,
      )
      expect(String(failed.error)).toContain('its usage is lost')
    } finally {
      release()
      await second?.shutdown()
      await first.shutdown()
    }
  }, 30_000)
})

describe('live sessions on the process', () => {
  const LIVE = audioRoutes()['audio.live']
  const offer = JSON.stringify({ transport: { type: 'webrtc', sdp: 'v=0 offer' } })
  async function startLive(usage = { seconds: 120, activeSeconds: 90, standbySeconds: 30 }) {
    const upstream = loopbackUpstream({ usage })
    const running = await bootAudio({
      audio: AUDIO,
      config: config(),
      handlers: stubHandlers(),
      tokens: new Map([['hermes', HERMES]]),
      summaryGraceMs: TEST_GRACE_MS,
      live: { upstream, loopback: upstream, route: LIVE, limits: { closeGraceMs: 200 } },
    })
    return { ...running, url: `http://127.0.0.1:${running.port}` }
  }

  test("a session is one door.live run: its cost is the route price over the provider's seconds, and it is in the contract nowhere", async () => {
    const audio = await startLive()
    try {
      const created = await fetch(`${audio.url}/v1/live/sessions`, {
        method: 'POST',
        body: offer,
        headers: bearer(HERMES),
      })
      expect(created.status).toBe(201)
      const runId = created.headers.get('agw-run-id') as string
      const { id } = (await created.json()) as { id: string }
      // Running while the session is: the record ends with it.
      await until(async () => ((await sql.run(runId))?.status === 'running' ? true : undefined), 'the running live run')
      const closed = await fetch(`${audio.url}/v1/live/sessions/${id}/close`, {
        method: 'POST',
        headers: bearer(HERMES),
      })
      expect(closed.status).toBe(200)
      const done = await until(async () => {
        const row = await sql.run(runId)
        return row?.status === 'done' ? row : undefined
      }, 'the live run')
      expect(done.workflow).toBe('door.live')
      expect(done.input).toMatchObject({ caller: 'hermes', sessionId: id, transport: 'webrtc', loopback: false })
      // 90 active seconds at 0.05 USD a minute and 30 standby at 0.02.
      expect(done.output).toMatchObject({
        sessionId: id,
        reason: 'client',
        seconds: 120,
        activeSeconds: 90,
        complete: true,
      })
      expect((done.output as { costUsd: number }).costUsd).toBeCloseTo(0.085, 9)
      const step = await sql.step(runId, 'session')
      expect(Number(step?.cost)).toBeCloseTo(0.085, 9)
      const doc = (await (await fetch(`${audio.url}/openapi.json`, { headers: bearer(SECRET) })).json()) as {
        paths: Record<string, unknown>
      }
      expect(Object.keys(doc.paths).filter((path) => path.includes('live'))).toEqual([])
    } finally {
      await audio.shutdown()
    }
  })

  test('a session the caller marks verify is a verify run: an acceptance probe is not counted as production', async () => {
    const audio = await startLive()
    try {
      const created = await fetch(`${audio.url}/v1/live/sessions`, {
        method: 'POST',
        body: offer,
        headers: { ...bearer(HERMES), 'x-agw-purpose': 'verify' },
      })
      expect(created.status).toBe(201)
      const runId = created.headers.get('agw-run-id') as string
      const { id } = (await created.json()) as { id: string }
      await until(async () => ((await sql.run(runId))?.status === 'running' ? true : undefined), 'the running live run')
      expect(
        (await fetch(`${audio.url}/v1/live/sessions/${id}/close`, { method: 'POST', headers: bearer(HERMES) })).status,
      ).toBe(200)
      const done = await until(async () => {
        const row = await sql.run(runId)
        return row?.status === 'done' ? row : undefined
      }, 'the verify live run')
      expect(done.purpose).toBe('verify')
    } finally {
      await audio.shutdown()
    }
  })

  test('a loopback session is recorded free: the replay called no provider, whatever its seconds would cost', async () => {
    const audio = await startLive()
    try {
      const created = await fetch(`${audio.url}/v1/live/sessions`, {
        method: 'POST',
        body: offer,
        headers: { ...bearer(HERMES), 'x-agw-live-loopback': '1' },
      })
      const runId = created.headers.get('agw-run-id') as string
      const { id } = (await created.json()) as { id: string }
      const closed = (await (
        await fetch(`${audio.url}/v1/live/sessions/${id}/close`, { method: 'POST', headers: bearer(HERMES) })
      ).json()) as { cost_usd: number }
      // The close answer says what the seconds would have cost; the record books nothing.
      expect(closed.cost_usd).toBeCloseTo(0.085, 9)
      const done = await until(async () => {
        const row = await sql.run(runId)
        return row?.status === 'done' ? row : undefined
      }, 'the live run')
      expect(done.output).toMatchObject({ loopback: true, costUsd: 0 })
      expect(Number((await sql.step(runId, 'session'))?.cost)).toBe(0)
    } finally {
      await audio.shutdown()
    }
  })

  test('a stopping process ends the session it holds: the run is done with reason shutdown, never left running', async () => {
    const audio = await startLive()
    let runId = ''
    try {
      const created = await fetch(`${audio.url}/v1/live/sessions`, {
        method: 'POST',
        body: offer,
        headers: bearer(HERMES),
      })
      runId = created.headers.get('agw-run-id') as string
      await created.arrayBuffer()
    } finally {
      await audio.shutdown()
    }
    const row = await sql.run(runId)
    expect(row?.status).toBe('done')
    expect(row?.output).toMatchObject({ reason: 'shutdown' })
  }, 30_000)
})

const PLATFORM = 'agw'
const LITE = audioRoutes()['audio.tts.gemini-flash-lite'].model
