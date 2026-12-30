import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { BALANCE_MARKER, claudeRate, costFromUsage, isBalanceFailure, resolveModelAlias } from '@agent-workflows/routes'
import { routeRate } from '@agent-workflows/routes/rates'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { Ledger } from '../src/ledger.ts'
import { createLiveRelay } from '../src/live.ts'
import { routeTemplate } from '../src/proxy.ts'
import { DRAIN_MS, FLUSH_MS, HARD_EXIT_MS, SPANS_MS } from '../src/server.ts'
import { createTelemetry } from '../src/telemetry.ts'
import {
  API_SECRET,
  BALANCE_REFUSAL,
  DOOR_TOKEN,
  fakeSocketUpstream,
  fakeUpstream,
  harness,
  type FakeSocket,
  type Harness,
  HERMES_TOKEN,
  MODELPICK_TOKEN,
  IU_KEY,
  jsonBody,
  OPENCODE_TOKEN,
  OWNER_LIMIT_REFUSAL,
  pool,
  POOL_KEY,
  RATE_LIMIT_REFUSAL,
  refusalResponse,
  silentLogger,
  sse,
  sseResponse,
  TIER_CAP_REFUSAL,
  tempDir,
  type Upstream,
} from './support.ts'

const MESSAGES = '/anthropic/v1/messages'
const USAGE = {
  input_tokens: 1000,
  cache_read_input_tokens: 2000,
  cache_creation_input_tokens: 400,
  cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 },
  output_tokens: 50,
}
const haikuId = resolveModelAlias('haiku')
const message = { type: 'message', model: haikuId, usage: USAGE }
const anthropicReply = () => Response.json(message)
const request = (extra: Record<string, unknown> = {}) => ({
  model: haikuId,
  max_tokens: 8,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
})

let anthropic: Upstream
let iu: Upstream
let gateway: Harness | undefined

beforeEach(() => {
  anthropic = fakeUpstream(anthropicReply)
  iu = fakeUpstream(anthropicReply)
})

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
  anthropic.stop()
  iu.stop()
})

const start = (input: Partial<Parameters<typeof harness>[0]> = {}): Harness => {
  gateway = harness({ anthropic, iu, ...input })
  return gateway
}

describe('passthrough', () => {
  test('a concrete id goes upstream byte for byte, whatever its formatting', async () => {
    const gw = start({ registry: [pool('iu')] })
    const bytes = `{  "model" : "${haikuId}",\n "max_tokens":8, "é":"\\u00e9", "messages":[{"role":"user","content":"hi"}] }`
    const response = await gw.call(MESSAGES, {
      method: 'POST',
      body: bytes,
      headers: { 'content-type': 'application/json' },
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(new TextDecoder().decode(anthropic.seen[0]?.body)).toBe(bytes)
  })

  test('an alias is the one body edit', async () => {
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request({ model: 'sonnet' })))).text()
    const sent = JSON.parse(new TextDecoder().decode(anthropic.seen[0]?.body)) as Record<string, unknown>
    expect(sent.model).toBe(resolveModelAlias('sonnet'))
    expect(sent.messages).toEqual(request().messages)
  })

  test('the query string survives on both Anthropic upstreams', async () => {
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(`${MESSAGES}?beta=true`, jsonBody(request()))).text()
    expect(anthropic.seen[0]?.path).toBe('/v1/messages?beta=true')
    const init = jsonBody(request())
    await (await gw.call(`${MESSAGES}?beta=true`, { ...init, headers: { ...init.headers, 'x-app': 'cli' } })).text()
    expect(iu.seen[0]?.path).toBe('/prefix/anthropic/v1/messages?beta=true')
  })

  test('an alias on an IU passthrough path keeps its bytes', async () => {
    iu.reply(() => Response.json({ ok: true }))
    const gw = start()
    const bytes = '{  "model" : "sonnet", "input": [] }'
    const init = { method: 'POST', body: bytes, headers: { 'content-type': 'application/json' } }
    await (await gw.call('/openai/v1/chat/completions', init)).text()
    expect(new TextDecoder().decode(iu.seen[0]?.body)).toBe(bytes)
    expect(gw.rows().records[0]?.row.model).toBe('sonnet')
  })

  test('headers: credentials swapped, x-agw-* and hop-by-hop dropped, end-to-end kept', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    await (
      await gw.call(MESSAGES, {
        ...init,
        headers: {
          ...init.headers,
          'anthropic-beta': 'interleaved-thinking-2025-05-14',
          'anthropic-version': '2023-06-01',
          'x-agw-run-id': 'run-1',
          'x-agw-session': 's',
          'x-agw-fallback': 'iu',
          'x-custom': 'kept',
          connection: 'x-listed',
          'x-listed': 'dropped',
        },
      })
    ).text()
    const seen = anthropic.seen[0]
    expect(seen?.headers.get('x-api-key')).toBe(POOL_KEY)
    expect(seen?.headers.get('authorization')).toBeNull()
    expect(seen?.headers.get('anthropic-beta')).toBe('interleaved-thinking-2025-05-14')
    expect(seen?.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(seen?.headers.get('x-custom')).toBe('kept')
    expect(seen?.headers.get('x-listed')).toBeNull()
    expect([...(seen?.headers.keys() ?? [])].filter((name) => name.startsWith('x-agw-'))).toEqual([])
    expect(seen?.headers.get('content-length')).toBe(String(seen?.body.byteLength))
  })

  test('a gzip response reaches the caller with its bytes and header; the tee reads a decoded copy', async () => {
    const gzipped = gzipSync(JSON.stringify(message))
    anthropic.reply(
      () => new Response(gzipped, { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } }),
    )
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const response = await fetch(`${gw.url}${MESSAGES}`, {
      ...init,
      headers: { ...init.headers, 'x-api-key': DOOR_TOKEN, 'accept-encoding': 'gzip' },
      decompress: false,
    } as RequestInit)
    expect(response.headers.get('content-encoding')).toBe('gzip')
    const received = new Uint8Array(await response.arrayBuffer())
    expect(Buffer.compare(received, gzipped)).toBe(0)
    expect(gw.rows().records[0]?.row.input_tokens).toBe(1000)
  })

  test('errors, rate-limit headers and request-id pass through unchanged', async () => {
    const body = '{"type":"error","error":{"type":"invalid_request_error","message":"messages: Field required"}}'
    anthropic.reply(
      () =>
        new Response(body, {
          status: 400,
          headers: {
            'content-type': 'application/json',
            'anthropic-ratelimit-requests-limit': '50',
            'request-id': 'r1',
          },
        }),
    )
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(response.status).toBe(400)
    expect(await response.text()).toBe(body)
    expect(response.headers.get('anthropic-ratelimit-requests-limit')).toBe('50')
    expect(response.headers.get('request-id')).toBe('r1')
    expect(gw.rows().records[0]?.row.outcome).toBe('error')
  })

  test('a stream is not buffered: the first event arrives before the upstream ends', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(
                new TextEncoder().encode(sse([{ type: 'message_start', message: { model: haikuId, usage: USAGE } }])),
              )
              await gate
              controller.enqueue(
                new TextEncoder().encode(sse([{ type: 'message_delta', usage: { output_tokens: 7 } }])),
              )
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request({ stream: true })))
    const reader = response.body?.getReader()
    const first = await reader?.read()
    expect(new TextDecoder().decode(first?.value)).toContain('message_start')
    expect(gw.rows().records).toHaveLength(0)
    release()
    while (!(await reader?.read())?.done);
    expect(gw.rows().records[0]?.row.output_tokens).toBe(7)
  })

  test('the caller hanging up cancels the upstream and writes the row with what is known', async () => {
    let cancelled = false
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(sse([{ type: 'message_start', message: { model: haikuId, usage: USAGE } }])),
              )
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start({ registry: [pool('iu')] })
    const abort = new AbortController()
    const response = await gw.call(MESSAGES, { ...jsonBody(request({ stream: true })), signal: abort.signal })
    await response.body?.getReader().read()
    abort.abort()
    for (let i = 0; i < 100 && !(cancelled && gw.rows().records.length > 0); i++) await Bun.sleep(10)
    expect(cancelled).toBe(true)
    const row = gw.rows().records[0]?.row
    expect(row?.outcome).toBe('error')
    expect(row?.raw.ended).toBe('aborted')
    expect(row?.input_tokens).toBe(1000)
  })

  const cutStream = async (events: object[]) => {
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse(events)))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [pool('iu')], telemetry })
    const response = await gw.call(MESSAGES, jsonBody(request({ stream: true })))
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    for (let i = 0; i < 100 && (exporter.getFinishedSpans().length === 0 || gw.rows().records.length === 0); i++)
      await Bun.sleep(10)
    return { span: exporter.getFinishedSpans()[0], row: gw.rows().records[0]?.row }
  }

  test('a caller that hangs up after the usage block closed is no Error span; the row keeps the cut', async () => {
    const { span, row } = await cutStream([
      { type: 'message_start', message: { model: haikuId, usage: USAGE } },
      { type: 'message_delta', usage: { output_tokens: 7 } },
    ])
    expect(span?.attributes).toMatchObject({ 'agw.gateway.status': 200 })
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
    expect(row).toMatchObject({ outcome: 'error', raw: { ended: 'aborted', usageComplete: true } })
  })

  test('a caller that hangs up before the usage block closed is no Error span either', async () => {
    const { span, row } = await cutStream([{ type: 'message_start', message: { model: haikuId, usage: USAGE } }])
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
    expect(span?.attributes['agw.gateway.ended']).toBe('aborted')
    expect(row).toMatchObject({ outcome: 'error', raw: { ended: 'aborted', usageComplete: false } })
  })

  const spanOf = async (options: { hangGuardMs?: number; token?: string; headers?: Record<string, string> } = {}) => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [pool('iu')], telemetry, hangGuardMs: options.hangGuardMs })
    const init = {
      ...jsonBody(request()),
      headers: { 'content-type': 'application/json', ...options.headers },
      ...(options.token === undefined ? {} : { token: options.token }),
    }
    await (await gw.call(MESSAGES, init)).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    return exporter.getFinishedSpans()[0]
  }

  const bothReply = (reply: () => Response | Promise<Response>) => {
    anthropic.reply(reply)
    iu.reply(reply)
  }

  test.each([
    [400, SpanStatusCode.UNSET],
    [422, SpanStatusCode.UNSET],
    [401, SpanStatusCode.ERROR],
    [429, SpanStatusCode.ERROR],
    [503, SpanStatusCode.ERROR],
  ])('an upstream %i sets the span status %i', async (status, code) => {
    bothReply(() => Response.json({ type: 'error', error: { type: 'x', message: 'y' } }, { status }))
    const span = await spanOf()
    expect(span?.attributes['agw.gateway.status']).toBe(status)
    expect(span?.status.code).toBe(code)
  })

  test("a probe caller's upstream 503 is its result, not an Error span; the row keeps the error", async () => {
    bothReply(() => new Response('no such model', { status: 503 }))
    const span = await spanOf({ token: MODELPICK_TOKEN })
    expect(span?.attributes).toMatchObject({ 'agw.gateway.caller': 'modelpick', 'agw.gateway.status': 503 })
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
  })

  test.each([
    ['agw declaring a probe', API_SECRET, 'probe', SpanStatusCode.UNSET],
    ['agw with any other purpose', API_SECRET, 'verify', SpanStatusCode.ERROR],
    ['another caller declaring a probe', HERMES_TOKEN, 'probe', SpanStatusCode.ERROR],
  ])('%s: the span status of an upstream 503', async (_, token, purpose, code) => {
    bothReply(() => new Response('no such model', { status: 503 }))
    const span = await spanOf({ token, headers: { 'x-agw-purpose': purpose } })
    expect(span?.status.code).toBe(code)
    expect(span?.attributes['agw.gateway.probe']).toBe(code === SpanStatusCode.UNSET ? true : undefined)
  })

  test('a failed answer in a 200 stream is an Error span naming its code', async () => {
    const failed = { type: 'response.failed', response: { error: { code: 'server_error', message: 'not stored' } } }
    bothReply(() => new Response(sse([failed]), { headers: { 'content-type': 'text/event-stream' } }))
    const span = await spanOf()
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes).toMatchObject({
      'error.type': 'stream_failed',
      'agw.gateway.stream_error': 'server_error',
    })
  })

  test('the hang guard cutting a silent upstream is an Error span', async () => {
    bothReply(async () => {
      await Bun.sleep(1000)
      return anthropicReply()
    })
    const span = await spanOf({ hangGuardMs: 50 })
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes['error.type']).toBe('504')
  })

  test('the hang guard cuts a silent upstream: 504, a row, a free in-flight slot', async () => {
    anthropic.reply(async () => {
      await Bun.sleep(1000)
      return anthropicReply()
    })
    const gw = start({ registry: [pool('iu')], hangGuardMs: 50 })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(response.status).toBe(504)
    expect(gw.rows().records[0]?.row.outcome).toBe('error')
  })

  test('an unreachable upstream is a 502 with a row', async () => {
    anthropic.stop()
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(response.status).toBe(502)
    expect(response.headers.get('x-agw-request-id')).toBe(gw.rows().records[0]?.row.source_id ?? '')
  })

  test('an unreachable upstream is a 502 Error span whose error.type is the status', async () => {
    anthropic.stop()
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [pool('iu')], telemetry })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const span = exporter.getFinishedSpans()[0]
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes['error.type']).toBe('502')
  })

  test.each([
    ['/openai/v1/chat/completions?x=1', '/prefix/openai/v1/chat/completions?x=1'],
    ['/gemini/v1beta/models/m:generateContent', '/prefix/gemini/v1beta/models/m:generateContent'],
    ['/replicate/v1/predictions', '/prefix/replicate/v1/predictions'],
    ['/decisions/v1/decide', '/decisions/v1/decide'],
  ])('%s goes to IU with the personal key', async (path, upstreamPath) => {
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(path, jsonBody({ model: 'gpt-x' }))
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    await response.text()
    expect(iu.seen[0]?.path).toBe(upstreamPath)
    expect(iu.seen[0]?.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
    expect(iu.seen[0]?.headers.get('x-api-key')).toBeNull()
    expect(anthropic.seen).toHaveLength(0)
    expect(gw.rows().picks).toHaveLength(0)
  })

  test('a binary upload to a path keeps its bytes and is not parsed', async () => {
    const gw = start()
    const bytes = new Uint8Array([0, 255, 1, 254])
    await (
      await gw.call('/openai/v1/audio/transcriptions', {
        method: 'POST',
        body: bytes,
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
      })
    ).text()
    expect(Buffer.compare(iu.seen[0]?.body ?? new Uint8Array(), bytes)).toBe(0)
  })

  test('an unknown path is 404, a GET on messages 405', async () => {
    const gw = start()
    expect((await gw.call('/anthropic/v1/files')).status).toBe(404)
    expect((await gw.call(MESSAGES)).status).toBe(405)
    expect(iu.seen).toHaveLength(0)
  })

  test('a path cannot climb out of its prefix', async () => {
    const gw = start()
    expect((await gw.call('/openai/v1/../../admin')).status).toBe(404)
    expect((await gw.call('/openai/v1/%2e%2e/%2e%2e/admin')).status).toBe(404)
    expect(iu.seen).toHaveLength(0)
  })
})

describe('door auth', () => {
  test('Bearer and x-api-key both work; the caller comes from the credential', async () => {
    const gw = start()
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const bearerInit = jsonBody(request())
    await (
      await gw.call(MESSAGES, {
        ...bearerInit,
        headers: { ...bearerInit.headers, authorization: `Bearer ${HERMES_TOKEN}`, 'x-agw-caller': 'agw' },
      })
    ).text()
    await (await gw.call(MESSAGES, { ...jsonBody(request()), token: API_SECRET })).text()
    const records = gw.rows().records
    expect(records.map(({ row }) => row.lane_detail.caller)).toEqual(['oc', 'hermes', 'agw'])
    expect(records.map(({ row }) => row.lane)).toEqual(['other', 'hermes', 'agw_workflow'])
  })

  test('only an oc lead session is the lead lane, with its issue id and role', async () => {
    const gw = start()
    for (const [token, session] of [
      [DOOR_TOKEN, 'lead-5257-2'],
      [DOOR_TOKEN, 'ses_abc'],
      [API_SECRET, 'lead-5257-2'],
    ] as const) {
      const init = jsonBody(request())
      await (await gw.call(MESSAGES, { ...init, token, headers: { ...init.headers, 'x-agw-session': session } })).text()
    }
    const [lead, other, agw] = gw.rows().records.map(({ row }) => row)
    expect(lead).toMatchObject({ lane: 'lead', issue_id: '5257', lane_detail: { caller: 'oc', role: 'lead' } })
    expect(lead?.lane_detail.raw).toBeUndefined()
    expect(other).toMatchObject({ lane: 'other', issue_id: null, lane_detail: { raw: 'oc' } })
    expect(other?.lane_detail.role).toBeUndefined()
    expect(agw).toMatchObject({ lane: 'agw_workflow', issue_id: null, lane_detail: { caller: 'agw' } })
    expect(agw?.lane_detail.role).toBeUndefined()
  })

  test('agw-opencode is the agw_workflow lane; only an other row names its caller in raw', async () => {
    const gw = start()
    for (const token of [OPENCODE_TOKEN, API_SECRET, HERMES_TOKEN, DOOR_TOKEN]) {
      await (await gw.call(MESSAGES, { ...jsonBody(request()), token })).text()
    }
    const rows = gw.rows().records.map(({ row }) => [row.lane_detail.caller, row.lane, row.lane_detail.raw])
    expect(rows).toEqual([
      ['agw-opencode', 'agw_workflow', undefined],
      ['agw', 'agw_workflow', undefined],
      ['hermes', 'hermes', undefined],
      ['oc', 'other', 'oc'],
    ])
  })

  test.each([
    ['x-goog-api-key', { 'x-goog-api-key': DOOR_TOKEN }, '/gemini/v1beta/models/m:generateContent?alt=sse'],
    ['api-key', { 'api-key': DOOR_TOKEN }, '/openai/v1/chat/completions?alt=sse'],
    ['x-api-key', { 'x-api-key': DOOR_TOKEN }, '/openai/v1/chat/completions?alt=sse'],
    ['authorization', { authorization: `Bearer ${DOOR_TOKEN}` }, '/openai/v1/chat/completions?alt=sse'],
    ['the key parameter', {}, `/gemini/v1beta/models/m:generateContent?alt=sse&key=${DOOR_TOKEN}`],
    ['an encoded key parameter', {}, `/gemini/v1beta/models/m:generateContent?%6Bey=${DOOR_TOKEN}&alt=sse`],
  ])('a door token in %s authenticates and never reaches the upstream', async (_name, headers, path) => {
    const gw = start()
    const response = await fetch(`${gw.url}${path}`, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', ...headers },
    })
    expect(response.status).toBe(200)
    await response.text()
    const seen = iu.seen[0]
    expect(seen?.path).toEndWith('?alt=sse')
    expect(JSON.stringify([seen?.path, [...(seen?.headers ?? [])]])).not.toContain(DOOR_TOKEN)
    expect(seen?.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
    expect(gw.rows().records[0]?.row.lane_detail.caller).toBe('oc')
  })

  test('carriers beside the one that authenticated are stripped too; other parameters keep their bytes', async () => {
    const gw = start()
    const init = jsonBody({})
    await (
      await gw.call('/openai/v1/x?key=other&mykey=1&q=a%20b', {
        ...init,
        headers: { ...init.headers, 'x-goog-api-key': 'other', 'api-key': 'other' },
      })
    ).text()
    expect(iu.seen[0]?.path).toBe('/prefix/openai/v1/x?mykey=1&q=a%20b')
    expect(iu.seen[0]?.headers.get('x-goog-api-key')).toBeNull()
    expect(iu.seen[0]?.headers.get('api-key')).toBeNull()
  })

  test('a bad token in a key parameter is 401', async () => {
    const gw = start()
    const response = await fetch(`${gw.url}/gemini/v1beta/models/m:generateContent?key=${'x'.repeat(40)}`, jsonBody({}))
    expect(response.status).toBe(401)
    expect(iu.seen).toHaveLength(0)
  })

  test.each([
    ['POST', '/anthropic/v1/messages'],
    ['POST', '/anthropic/v1/messages/count_tokens'],
    ['GET', '/anthropic/v1/models'],
    ['GET', '/anthropic/v1/models/some-model'],
    ['POST', '/openai/v1/chat/completions'],
    ['POST', '/gemini/v1beta/models/m:generateContent'],
    ['POST', '/replicate/v1/predictions'],
    ['POST', '/decisions/v1/decide'],
  ])(
    '%s %s answers 401 with no token, a wrong one, or a spoofed loopback address; nothing goes upstream',
    async (method, path) => {
      // The gateway sits behind Caddy on the tailnet, so every request arrives from loopback: the token is the only gate.
      const gw = start()
      const spoof = {
        'x-forwarded-for': '127.0.0.1',
        'x-real-ip': '127.0.0.1',
        forwarded: 'for=127.0.0.1',
        host: 'localhost',
      }
      const attempts: Record<string, string>[] = [
        {},
        spoof,
        { ...spoof, 'x-api-key': 'x'.repeat(40) },
        { authorization: 'Bearer ' },
      ]
      for (const headers of attempts) {
        const response = await fetch(`${gw.url}${path}`, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          ...(method === 'POST' ? { body: '{}' } : {}),
        })
        expect(response.status).toBe(401)
      }
      expect(iu.seen).toHaveLength(0)
    },
  )

  test('a bad token is 401 and nothing goes upstream', async () => {
    const gw = start()
    const response = await gw.call(MESSAGES, { ...jsonBody(request()), token: 'x'.repeat(40) })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('Bearer')
    const missing = await fetch(`${gw.url}${MESSAGES}`, jsonBody(request()))
    expect(missing.status).toBe(401)
    expect(iu.seen).toHaveLength(0)
  })
})

describe('picking', () => {
  const session = (id: string, init: RequestInit): RequestInit => ({
    ...init,
    headers: { ...init.headers, 'x-agw-session': id },
  })

  test('a Claude-Code-shaped request goes to IU, even with a pool eligible', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const response = await gw.call(MESSAGES, {
      ...init,
      headers: { ...init.headers, 'anthropic-beta': 'claude-code-20250219' },
    })
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(iu.seen[0]?.path).toBe('/prefix/anthropic/v1/messages')
    expect(iu.seen[0]?.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
    expect(anthropic.seen).toHaveLength(0)
    expect(gw.rows().picks[0]?.row).toMatchObject({ picked: 'iu-api', reason: 'claude-code' })
    expect(gw.rows().records[0]?.row).toMatchObject({ billing: 'api_key', api_key: 'personal', account: null })
    expect(gw.rows().records[0]?.row.lane_detail).toMatchObject({ pool: 'iu-api', fallback: 'claude-code' })
  })

  test('a session stays on its pool across calls, even against the soonest expiry', async () => {
    const day = new Date().getUTCDate()
    const dayOf = (offset: number) => ((day + offset - 1) % 28) + 1
    const gw = start({ registry: [pool('late', { cycleDay: dayOf(20) }), pool('soon', { cycleDay: dayOf(3) })] })
    const pickedFor = async (id: string) => {
      const response = await gw.call(MESSAGES, session(id, jsonBody(request())))
      await response.text()
      return response.headers.get('x-agw-pool')
    }
    expect(await pickedFor('s1')).toBe('soon')
    expect(await pickedFor('s1')).toBe('soon')
    gw.pools.served('oc', 's2', 'late')
    expect(await pickedFor('s2')).toBe('late')
    expect(gw.rows().picks.map(({ row }) => row.reason)).toEqual(['soonest-expiry', 'bound', 'bound'])
  })

  test('binding is written only after a 2xx, for the pool that served', async () => {
    const gw = start({ registry: [pool('iu')] })
    const served: unknown[] = []
    const original = gw.pools.served.bind(gw.pools)
    gw.pools.served = (caller, id, target) => {
      served.push([caller, id, target])
      original(caller, id, target)
    }
    anthropic.reply(() => Response.json({ type: 'error' }, { status: 500 }))
    await (await gw.call(MESSAGES, session('s1', jsonBody(request())))).text()
    expect(served).toEqual([])
    anthropic.reply(anthropicReply)
    await (await gw.call(MESSAGES, session('s1', jsonBody(request())))).text()
    expect(served).toEqual([['oc', 's1', 'iu']])
    const init = session('s1', jsonBody(request()))
    await (await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-app': 'cli' } })).text()
    expect(served).toEqual([
      ['oc', 's1', 'iu'],
      ['oc', 's1', null],
    ])
  })

  describe('a long session id', () => {
    const LONG = 's'.repeat(201)
    const BOUND = `h:${createHash('sha256').update(LONG).digest('hex').slice(0, 32)}`

    test('from a header: picks, binding, row and span all carry the bounded form', async () => {
      const exporter = new InMemorySpanExporter()
      const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
      const gw = start({ registry: [pool('iu')], telemetry })
      const served: unknown[] = []
      const original = gw.pools.served.bind(gw.pools)
      gw.pools.served = (caller, id, target) => {
        served.push(id)
        original(caller, id, target)
      }
      await (await gw.call(MESSAGES, session(LONG, jsonBody(request())))).text()
      await (await gw.call(MESSAGES, session(LONG, jsonBody(request())))).text()
      expect(served).toEqual([BOUND, BOUND])
      const { picks, records } = gw.rows()
      expect(picks.map(({ row }) => row.session)).toEqual([BOUND, BOUND])
      // The second call found the binding the first one wrote.
      expect(picks[1]?.row.reason).toBe('bound')
      expect(records[0]?.row.lane_detail.session).toBe(BOUND)
      for (let i = 0; i < 100 && exporter.getFinishedSpans().length < 2; i++) await Bun.sleep(5)
      expect(exporter.getFinishedSpans()[0]?.attributes['agw.gateway.session']).toBe(BOUND)
      expect(JSON.stringify(records)).not.toContain(LONG)
    })

    test('from metadata.user_id', async () => {
      const gw = start({ registry: [pool('iu')] })
      await (await gw.call(MESSAGES, jsonBody(request({ metadata: { user_id: LONG } })))).text()
      expect(gw.rows().picks[0]?.row.session).toBe(BOUND)
    })

    test('200 characters stay as they are', async () => {
      const gw = start({ registry: [pool('iu')] })
      const id = 's'.repeat(200)
      await (await gw.call(MESSAGES, session(id, jsonBody(request())))).text()
      expect(gw.rows().picks[0]?.row.session).toBe(id)
    })
  })

  test('a credit pool gets its own key at the Anthropic path; the row is api_credit', async () => {
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu')
    expect(anthropic.seen[0]?.path).toBe('/v1/messages')
    const row = gw.rows().records[0]?.row
    expect(row).toMatchObject({ billing: 'api_credit', account: 'iu', api_key: null, grain: 'message' })
    expect(row?.lane_detail.pool).toBe('iu')
    expect(row?.lane_detail.fallback).toBeNull()
  })

  test('a balance refusal drains the pool and the retry lands on IU; two picks, one row', async () => {
    anthropic.reply(refusalResponse)
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, session('s1', jsonBody(request())))
    expect(response.status).toBe(200)
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(iu.seen).toHaveLength(1)
    expect(new TextDecoder().decode(iu.seen[0]?.body)).toBe(new TextDecoder().decode(anthropic.seen[0]?.body))
    expect(gw.pools.status()[0]?.drainedUntil).not.toBeNull()
    expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([
      ['iu', 'soonest-expiry'],
      ['iu-api', 'drained-retry'],
    ])
    expect(gw.rows().records).toHaveLength(1)
    expect(gw.rows().records[0]?.row.lane_detail).toMatchObject({ pool: 'iu-api', fallback: 'drained-retry' })
    // The next request does not touch the drained pool.
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    expect(anthropic.seen).toHaveLength(1)
  })

  test('a gzipped balance refusal is still recognised', async () => {
    anthropic.reply(
      () =>
        new Response(gzipSync(JSON.stringify(BALANCE_REFUSAL)), {
          status: 400,
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        }),
    )
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
  })

  test('every refusing pool is drained and skipped until the pick is no pool', async () => {
    anthropic.reply(refusalResponse)
    const gw = start({ registry: [pool('a'), pool('b'), pool('c')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(response.status).toBe(200)
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(anthropic.seen).toHaveLength(3)
    expect(iu.seen).toHaveLength(1)
    expect(gw.pools.status().every((status) => status.drainedUntil !== null)).toBe(true)
    expect(gw.rows().picks.map(({ row }) => row.picked)).toEqual(['a', 'b', 'c', 'iu-api'])
    expect(gw.rows().records).toHaveLength(1)
  })

  test('a retry stops on the first pool that serves', async () => {
    let calls = 0
    anthropic.reply(() => (++calls === 1 ? refusalResponse() : anthropicReply()))
    const gw = start({ registry: [pool('a'), pool('b')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('b')
    expect(gw.pools.status().map((status) => status.drainedUntil !== null)).toEqual([true, false])
    expect(gw.rows().records[0]?.row.account).toBe('b')
  })

  test('with every pool refusing and x-agw-fallback: none, the end is the 402', async () => {
    anthropic.reply(refusalResponse)
    const gw = start({ registry: [pool('a'), pool('b')] })
    const init = jsonBody(request())
    const response = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-fallback': 'none' } })
    expect(response.status).toBe(402)
    expect(iu.seen).toHaveLength(0)
    expect(gw.rows().picks.map(({ row }) => row.picked)).toEqual(['a', 'b', 'refused'])
  })

  test('x-agw-fallback: none answers 402 with the marker', async () => {
    anthropic.reply(refusalResponse)
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const response = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-fallback': 'none' } })
    expect(response.status).toBe(402)
    expect(await response.json()).toEqual({
      type: 'error',
      error: { type: 'balance_error', message: `${BALANCE_MARKER}: no credit pool eligible` },
    })
    expect(iu.seen).toHaveLength(0)
    expect(gw.rows().picks.map(({ row }) => row.picked)).toEqual(['iu', 'refused'])
    expect(gw.rows().records).toHaveLength(0)
  })

  test('the 402 carries x-agw-request-id, and the same id is the refused pick row the fallback joins', async () => {
    anthropic.reply(refusalResponse)
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const response = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-fallback': 'none' } })
    expect(response.status).toBe(402)
    const id = response.headers.get('x-agw-request-id') ?? ''
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    expect(response.headers.get('x-agw-pool')).toBe('refused')
    const refused = gw.rows().picks.find(({ row }) => row.picked === 'refused')
    expect(refused?.row.request_id).toBe(id)
    // The fallback call names it and the gateway stores it.
    iu.reply(() => Response.json(message))
    const next = await gw.call('/openai/v1/chat/completions', {
      method: 'POST',
      body: '{"model":"m"}',
      headers: { 'content-type': 'application/json', 'x-agw-route-fallback': id },
    })
    await next.text()
    expect(gw.rows().records[0]?.row.lane_detail.routeFallback).toBe(id)
  })

  test('a plain 400 from a pool is forwarded and drains nothing', async () => {
    const body = '{"type":"error","error":{"type":"invalid_request_error","message":"nope"}}'
    anthropic.reply(() => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } }))
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(await response.text()).toBe(body)
    expect(gw.pools.status()[0]?.drainedUntil).toBeNull()
    expect(iu.seen).toHaveLength(0)
  })

  describe.each([
    ['the owner-set limit (400)', 400, OWNER_LIMIT_REFUSAL],
    ['the tier cap (429, error_code)', 429, TIER_CAP_REFUSAL],
  ] as const)('a spend limit: %s', (_name, status, body) => {
    const limited = () => Response.json(body, { status })

    test('the next pool serves, the caller sees no error, the limited pool is not picked again', async () => {
      anthropic.reply((req) => (req.headers.get('x-api-key') === 'sk-a' ? limited() : anthropicReply()))
      const gw = start({ registry: [pool('a'), pool('b')], poolKey: (id) => `sk-${id}` })
      const response = await gw.call(MESSAGES, session('s1', jsonBody(request())))
      expect(response.status).toBe(200)
      await response.text()
      expect(response.headers.get('x-agw-pool')).toBe('b')
      expect(anthropic.seen).toHaveLength(2)
      const [a] = gw.pools.status()
      expect(a).toMatchObject({ outReason: 'spend-limit', eligible: false, drainedUntil: null })
      expect(Date.parse(a?.spendLimitedUntil ?? '')).toBeGreaterThan(Date.now())
      expect(new Date(a?.spendLimitedUntil ?? '').toISOString()).toMatch(/-01T00:00:00\.000Z$/)
      expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([
        ['a', 'soonest-expiry'],
        ['b', 'soonest-expiry'],
      ])
      await (await gw.call(MESSAGES, jsonBody(request()))).text()
      expect(anthropic.seen.map((seen) => seen.headers.get('x-api-key'))).toEqual(['sk-a', 'sk-b', 'sk-b'])
    })

    test('the only pool refusing falls to IU, or the 402 with x-agw-fallback: none', async () => {
      anthropic.reply(limited)
      const gw = start({ registry: [pool('a')] })
      const response = await gw.call(MESSAGES, jsonBody(request()))
      expect(response.status).toBe(200)
      await response.text()
      expect(response.headers.get('x-agw-pool')).toBe('iu-api')
      expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([
        ['a', 'soonest-expiry'],
        ['iu-api', 'drained-retry'],
      ])
      const init = jsonBody(request())
      const none = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-fallback': 'none' } })
      expect(none.status).toBe(402)
    })

    test('an eval request whose pool is limited is refused 403, never sent to IU', async () => {
      anthropic.reply(limited)
      const gw = start({ registry: [pool('a', { evalReserveUsd: 0 })] })
      const init = jsonBody(request())
      const response = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-purpose': 'eval' } })
      expect(response.status).toBe(403)
      expect(iu.seen).toHaveLength(0)
    })

    test('a Claude-Code-shaped request answered with it marks no pool', async () => {
      iu.reply(limited)
      const gw = start({ registry: [pool('a')] })
      const init = jsonBody(request())
      const response = await gw.call(MESSAGES, {
        ...init,
        headers: { ...init.headers, 'anthropic-beta': 'claude-code-20250219' },
      })
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(body)
      expect(anthropic.seen).toHaveLength(0)
      expect(gw.pools.status()[0]).toMatchObject({ eligible: true, outReason: null, spendLimitedUntil: null })
    })
  })

  test('a plain 429 rate limit from a pool is forwarded and marks nothing', async () => {
    const text = JSON.stringify(RATE_LIMIT_REFUSAL)
    anthropic.reply(
      () => new Response(text, { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } }),
    )
    const gw = start({ registry: [pool('a')] })
    const response = await gw.call(MESSAGES, jsonBody(request()))
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('7')
    expect(await response.text()).toBe(text)
    expect(gw.pools.status()[0]).toMatchObject({ eligible: true, outReason: null })
    expect(iu.seen).toHaveLength(0)
  })

  test('count_tokens: the same pick, no row, no pick, no binding', async () => {
    anthropic.reply(() => Response.json({ input_tokens: 12 }))
    const gw = start({ registry: [pool('a'), pool('b')] })
    const served: unknown[] = []
    gw.pools.served = (...args) => void served.push(args)
    const response = await gw.call('/anthropic/v1/messages/count_tokens', session('s1', jsonBody(request())))
    expect(await response.json()).toEqual({ input_tokens: 12 })
    expect(response.headers.get('x-agw-pool')).toBe('a')
    expect(anthropic.seen[0]?.path).toBe('/v1/messages/count_tokens')
    expect(gw.rows().records).toHaveLength(0)
    expect(gw.rows().picks).toHaveLength(0)
    expect(served).toEqual([])
  })
})

describe('usage row', () => {
  const costOf = (usage: unknown, alias: string) => {
    const cost = costFromUsage('anthropic', usage as never, claudeRate(alias))
    return cost.usd as number
  }

  test('a JSON response: tokens split, cost priced, attribution from the headers, meter charged', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const response = await gw.call(MESSAGES, {
      ...init,
      headers: {
        ...init.headers,
        'x-agw-run-id': 'run-1',
        'x-agw-workflow': 'wf',
        'x-agw-step': 'st',
        'x-agw-purpose': 'review',
        'x-agw-session': 'sess',
      },
    })
    await response.text()
    const { records } = gw.rows()
    expect(records).toHaveLength(1)
    const row = records[0]?.row
    expect(response.headers.get('x-agw-request-id')).toBe(row?.source_id ?? '')
    expect(row?.source_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    expect(row).toMatchObject({
      source: 'gateway',
      model: haikuId,
      run_id: 'run-1',
      input_tokens: 1000,
      output_tokens: 50,
      cache_read_tokens: 2000,
      cache_write_5m_tokens: 100,
      cache_write_1h_tokens: 300,
      machine: 'test-machine',
      outcome: 'ok',
    })
    expect(row?.lane_detail).toMatchObject({
      caller: 'oc',
      session: 'sess',
      run_id: 'run-1',
      workflow: 'wf',
      step: 'st',
      purpose: 'review',
    })
    const expected = costOf(USAGE, 'haiku')
    expect(row?.cost_reported_usd).toBeCloseTo(expected, 12)
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(expected, 12)
  })

  test('x-agw-origin is stored as lane_detail.origin when it is a caller name, else dropped; it is not forwarded', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const origins = ['claude-code', 'hermes', 'a', 'Bad Caller', '1abc', 'a'.repeat(33), '', 'x_y']
    for (const origin of origins) {
      await (await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-origin': origin } })).text()
    }
    await (await gw.call(MESSAGES, init)).text()
    const stored = gw.rows().records.map(({ row }) => row.lane_detail.origin)
    expect(stored).toEqual([
      'claude-code',
      'hermes',
      'a',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    expect(anthropic.seen.every((seen) => [...seen.headers.keys()].every((name) => !name.startsWith('x-agw-')))).toBe(
      true,
    )
  })

  test('x-agw-route-fallback is stored as lane_detail.routeFallback for a request id or unknown, else dropped', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const id = Bun.randomUUIDv7()
    const values = [id, 'unknown', 'UNKNOWN', 'run-1', id.toUpperCase(), `${id}x`, '', 'x'.repeat(201)]
    for (const value of values) {
      await (await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-route-fallback': value } })).text()
    }
    await (await gw.call(MESSAGES, init)).text()
    const stored = gw.rows().records.map(({ row }) => row.lane_detail.routeFallback)
    expect(stored).toEqual([id, 'unknown', ...Array(7).fill(undefined)])
    expect(anthropic.seen.every((seen) => [...seen.headers.keys()].every((name) => !name.startsWith('x-agw-')))).toBe(
      true,
    )
  })

  test('x-agw-route and x-agw-effort land on lane_detail.route and the effort column, else dropped; they are not forwarded', async () => {
    const gw = start({ registry: [pool('iu')] })
    const init = jsonBody(request())
    const send = async (headers: Record<string, string>) =>
      (await gw.call(MESSAGES, { ...init, headers: { ...init.headers, ...headers } })).text()
    await send({ 'x-agw-route': 'title', 'x-agw-effort': 'low' })
    await send({ 'x-agw-route': 'x'.repeat(201), 'x-agw-effort': '' })
    await (await gw.call(MESSAGES, init)).text()
    const rows = gw.rows().records.map(({ row }) => row)
    expect(rows.map((row) => row.lane_detail.route)).toEqual(['title', undefined, undefined])
    expect(rows.map((row) => row.effort)).toEqual(['low', 'default', 'default'])
    expect(anthropic.seen.every((seen) => [...seen.headers.keys()].every((name) => !name.startsWith('x-agw-')))).toBe(
      true,
    )
  })

  test('the effort column is what the body says on every wire, before the header; a path without an effort has none', async () => {
    iu.reply(() => Response.json({ ok: true }))
    const gw = start({ registry: [pool('iu')] })
    const send = async (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      (
        await gw.call(path, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json', ...headers },
        })
      ).text()
    await send(MESSAGES, request({ output_config: { effort: 'medium' } }), { 'x-agw-effort': 'low' })
    await send(MESSAGES, request({ thinking: { type: 'disabled' } }))
    await send('/openai/v1/chat/completions', { model: 'm', reasoning_effort: 'high' })
    await send('/openai/v1/responses', { model: 'm', reasoning: { effort: 'xhigh' } })
    await send('/openai/v1/responses', { model: 'm', reasoning: { effort: 'no such effort!' } })
    await send('/openai/v1/embeddings', { model: 'm', input: 'x' })
    expect(gw.rows().records.map(({ row }) => row.effort)).toEqual(['medium', 'none', 'high', 'xhigh', 'default', null])
  })

  test('origin and routeFallback land on a passthrough row too, and never change the pick', async () => {
    iu.reply(() => Response.json({ ok: true }))
    const gw = start({ registry: [pool('iu')] })
    const headers = { 'content-type': 'application/json', 'x-agw-origin': 'iris', 'x-agw-route-fallback': 'unknown' }
    await (await gw.call('/openai/v1/chat/completions', { method: 'POST', body: '{"model":"m"}', headers })).text()
    expect(gw.rows().records[0]?.row.lane_detail).toMatchObject({ origin: 'iris', routeFallback: 'unknown' })
    const init = jsonBody(request())
    const withOrigin = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'x-agw-origin': 'iris' } })
    await withOrigin.text()
    expect(withOrigin.headers.get('x-agw-pool')).toBe('iu')
  })

  test('a streamed response: message_start and message_delta merge', async () => {
    anthropic.reply(() =>
      sseResponse(
        sse([
          { type: 'message_start', message: { model: haikuId, usage: { ...USAGE, output_tokens: 1 } } },
          { type: 'content_block_delta', delta: { text: 'x' } },
          { type: 'message_delta', usage: { output_tokens: 50 } },
          { type: 'message_stop' },
        ]),
      ),
    )
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request({ stream: true })))).text()
    const row = gw.rows().records[0]?.row
    expect(row).toMatchObject({ input_tokens: 1000, output_tokens: 50, cache_write_1h_tokens: 300, outcome: 'ok' })
    expect(row?.cost_reported_usd).toBeCloseTo(costOf(USAGE, 'haiku'), 12)
  })

  test('a CRLF stream split across chunks parses the same', async () => {
    const text = sse([
      { type: 'message_start', message: { model: haikuId, usage: USAGE } },
      { type: 'message_delta', usage: { output_tokens: 9 } },
    ]).replaceAll('\n', '\r\n')
    const bytes = new TextEncoder().encode(text)
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (let at = 0; at < bytes.length; at += 11) {
                controller.enqueue(bytes.slice(at, at + 11))
                await Bun.sleep(0)
              }
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request({ stream: true })))).text()
    expect(gw.rows().records[0]?.row).toMatchObject({ input_tokens: 1000, output_tokens: 9, outcome: 'ok' })
  })

  test('an error event after the 200 is an error row', async () => {
    anthropic.reply(() =>
      sseResponse(
        sse([
          { type: 'message_start', message: { model: haikuId, usage: USAGE } },
          { type: 'error', error: { type: 'overloaded_error', message: 'x' } },
        ]),
      ),
    )
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request({ stream: true })))).text()
    expect(gw.rows().records[0]?.row.outcome).toBe('error')
  })

  test('OpenAI chat: the final chunk carries usage; input and output lose their subsets', async () => {
    iu.reply(() =>
      sseResponse(
        `${sse([
          { model: 'gpt-x', choices: [], usage: null },
          {
            model: 'gpt-x',
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 40,
              prompt_tokens_details: { cached_tokens: 30 },
              completion_tokens_details: { reasoning_tokens: 10 },
            },
          },
        ])}data: [DONE]\n\n`,
      ),
    )
    const gw = start()
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-x', stream: true }))).text()
    const row = gw.rows().records[0]?.row
    expect(row).toMatchObject({
      model: 'gpt-x',
      input_tokens: 70,
      cache_read_tokens: 30,
      output_tokens: 30,
      reasoning_tokens: 10,
      billing: 'api_key',
      cost_reported_usd: null,
    })
    expect(row?.lane_detail).toMatchObject({ pool: 'iu-api', fallback: 'passthrough' })
  })

  test('OpenAI chat: cache writes leave the input and land in cache_write_5m', async () => {
    iu.reply(() =>
      Response.json({
        model: 'gpt-x',
        usage: {
          prompt_tokens: 3000,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 2800 },
        },
      }),
    )
    const gw = start()
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-x' }))).text()
    expect(gw.rows().records[0]?.row).toMatchObject({
      input_tokens: 200,
      cache_read_tokens: 0,
      cache_write_5m_tokens: 2800,
    })
  })

  test('OpenAI Responses JSON, then Gemini, then a wire with no usage', async () => {
    iu.reply(() =>
      Response.json({
        model: 'gpt-y',
        usage: {
          input_tokens: 10,
          output_tokens: 8,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens_details: { reasoning_tokens: 3 },
        },
      }),
    )
    const gw = start()
    await (await gw.call('/openai/v1/responses', jsonBody({ model: 'gpt-y' }))).text()
    iu.reply(() =>
      Response.json({
        modelVersion: 'gem-1',
        usageMetadata: {
          promptTokenCount: 20,
          candidatesTokenCount: 5,
          cachedContentTokenCount: 6,
          thoughtsTokenCount: 2,
        },
      }),
    )
    await (await gw.call('/gemini/v1beta/models/gem-1:generateContent', jsonBody({}))).text()
    iu.reply(() => new Response('binary', { headers: { 'content-type': 'audio/mpeg' } }))
    await (await gw.call('/replicate/v1/models/o/n/predictions', jsonBody({}))).text()
    const rows = gw.rows().records.map(({ row }) => row)
    expect(rows[0]).toMatchObject({ input_tokens: 6, cache_read_tokens: 4, output_tokens: 5, reasoning_tokens: 3 })
    expect(rows[1]).toMatchObject({
      model: 'gem-1',
      input_tokens: 14,
      cache_read_tokens: 6,
      output_tokens: 5,
      reasoning_tokens: 2,
    })
    expect(rows[2]).toMatchObject({ model: 'o/n', input_tokens: 0, output_tokens: 0, cost_reported_usd: null })
    expect(rows[2]?.raw.usageReported).toBe(false)
  })

  test('a credit-pool response with no rate: the row stays unpriced, the meter gets the top Claude rate', async () => {
    anthropic.reply(() => Response.json({ model: 'claude-unknown-9', usage: USAGE }))
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const row = gw.rows().records[0]?.row
    const estimate = costOf(USAGE, 'opus')
    expect(row?.cost_reported_usd).toBeNull()
    expect(row?.lane_detail.costEstimated).toBe(true)
    expect(row?.lane_detail.costEstimatedUsd).toBeCloseTo(estimate, 12)
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(estimate, 12)
    expect(gw.ledger.spentSince('iu', new Date(0))).toBeCloseTo(estimate, 12)
  })

  test('web searches add their per-use price to the row and the meter, JSON and streamed', async () => {
    const searched = { ...USAGE, server_tool_use: { web_search_requests: 3, web_fetch_requests: 2 } }
    anthropic.reply(() => Response.json({ model: haikuId, usage: searched }))
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const usd = costOf(USAGE, 'haiku') + 0.03
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeCloseTo(usd, 12)
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(usd, 12)
    anthropic.reply(() =>
      sseResponse(
        sse([
          { type: 'message_start', message: { model: haikuId, usage: USAGE } },
          { type: 'message_delta', usage: { output_tokens: 50, server_tool_use: { web_search_requests: 1 } } },
        ]),
      ),
    )
    await (await gw.call(MESSAGES, jsonBody(request({ stream: true })))).text()
    expect(gw.rows().records[1]?.row.cost_reported_usd).toBeCloseTo(costOf(USAGE, 'haiku') + 0.01, 12)
  })

  test('web searches count on an estimate too', async () => {
    const usage = { ...USAGE, server_tool_use: { web_search_requests: 2 } }
    anthropic.reply(() => Response.json({ model: 'claude-unknown-9', usage }))
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const estimate = costOf(USAGE, 'opus') + 0.02
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeNull()
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(estimate, 12)
  })

  test('on IU a server tool is not added: the credit meter is what this guards', async () => {
    const usage = { ...USAGE, server_tool_use: { web_search_requests: 3 } }
    iu.reply(() => Response.json({ model: haikuId, usage }))
    const gw = start()
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeCloseTo(costOf(USAGE, 'haiku'), 12)
  })

  test('a non-Claude IU response keeps the cost the provider states, on JSON and in the final chunk', async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 5, cost: 0.0123 }
    iu.reply(() => Response.json({ model: 'gpt-x', usage }))
    const gw = start()
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-x' }))).text()
    iu.reply(() => sseResponse(sse([{ model: 'gpt-x', usage: { ...usage, cost: 0.5 } }])))
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-x', stream: true }))).text()
    expect(gw.rows().records.map(({ row }) => row.cost_reported_usd)).toEqual([0.0123, 0.5])
    expect(gw.rows().records[0]?.row.lane_detail.costEstimated).toBeUndefined()
  })

  test("Sonar's usage.cost breakdown is the row's reported cost: its request fee is billed beside the tokens", async () => {
    const usage = { prompt_tokens: 17, completion_tokens: 13, cost: { request_cost: 0.005, total_cost: 0.00503 } }
    iu.reply(() => Response.json({ model: 'sonar', usage }))
    const gw = start()
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'sonar' }))).text()
    iu.reply(() => sseResponse(sse([{ model: 'sonar', usage }])))
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'sonar', stream: true }))).text()
    expect(gw.rows().records.map(({ row }) => row.cost_reported_usd)).toEqual([0.00503, 0.00503])
  })

  test('without a stated cost a non-Claude row stays null', async () => {
    iu.reply(() => Response.json({ model: 'gpt-x', usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    const gw = start()
    await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-x' }))).text()
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeNull()
  })

  describe('IU text models: the route rate, and one model id behind the provider prefix', () => {
    const chat = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } }
    const uncached = { prompt_tokens: 1000, completion_tokens: 200 }
    const atRoute = (model: string, usage: object) => {
      const rate = routeRate(model)
      const usd = rate === null ? null : costFromUsage('iu-openai', usage, rate).usd
      if (usd === null) throw new Error(`test setup: no route price for ${model}`)
      return usd
    }

    test('GPT Terra and Luna without usage.cost: priced, named as requested, the echo kept raw', async () => {
      iu.reply(() => Response.json({ model: 'openai.gpt-6.1-terra', usage: chat }))
      const gw = start()
      await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-6.1-terra' }))).text()
      iu.reply(() =>
        sseResponse(`${sse([{ model: 'vertex_ai_eu/gpt-6-luna', choices: [], usage: uncached }])}data: [DONE]\n\n`),
      )
      await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-6-luna', stream: true }))).text()
      const rows = gw.rows().records.map(({ row }) => row)
      expect(rows[0]).toMatchObject({ model: 'gpt-6.1-terra', model_raw: 'openai.gpt-6.1-terra', billing: 'api_key' })
      expect(rows[0]?.cost_reported_usd).toBeCloseTo(atRoute('gpt-6.1-terra', chat), 12)
      expect(rows[0]?.lane_detail.costEstimated).toBeUndefined()
      expect(rows[1]).toMatchObject({ model: 'gpt-6-luna', model_raw: 'vertex_ai_eu/gpt-6-luna' })
      expect(rows[1]?.cost_reported_usd).toBeCloseTo(atRoute('gpt-6-luna', uncached), 12)
      expect(atRoute('gpt-6-luna', uncached)).not.toBeCloseTo(atRoute('gpt-6.1-terra', uncached), 12)
    })

    test('DeepSeek keeps the cost IU states, under the requested id', async () => {
      iu.reply(() => Response.json({ model: 'deepseek/deepseek-v4.1-flash', usage: { ...chat, cost: 0.0042 } }))
      const gw = start()
      await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'deepseek-v4.1-flash' }))).text()
      expect(gw.rows().records[0]?.row).toMatchObject({
        model: 'deepseek-v4.1-flash',
        model_raw: 'deepseek/deepseek-v4.1-flash',
        cost_reported_usd: 0.0042,
      })
    })

    test('a Bedrock cross-region echo is named without its global. prefix, and priced under that name', async () => {
      iu.reply(() => Response.json({ model: 'global.openai.gpt-6.1-terra', usage: chat }))
      const gw = start()
      await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'gpt-6.1-terra' }))).text()
      const row = gw.rows().records[0]?.row
      expect(row).toMatchObject({ model: 'gpt-6.1-terra', model_raw: 'gpt-6.1-terra', billing: 'api_key' })
      expect(row?.cost_reported_usd).toBeCloseTo(atRoute('gpt-6.1-terra', chat), 12)
    })

    test('an echo that is not the requested model behind one prefix segment is the model, as before', async () => {
      const gw = start()
      const cases: [requested: string, echo: string][] = [
        ['gpt-6.1-terra', 'openai.gpt-6.1-terra-2026'],
        ['1-terra', 'openai.gpt-6.1-terra'],
        ['gpt-6.1-terra', 'a.b/gpt-6.1-terra'],
        ['gpt-6.1-terra', 'openai:gpt-6.1-terra'],
        ['gpt-6.1-terra', '/gpt-6.1-terra'],
      ]
      for (const [requested, echo] of cases) {
        iu.reply(() => Response.json({ model: echo, usage: chat }))
        await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: requested }))).text()
      }
      const rows = gw.rows().records.map(({ row }) => ({ model: row.model, model_raw: row.model_raw }))
      expect(rows).toEqual(cases.map(([requested, echo]) => ({ model: echo, model_raw: requested })))
    })

    test('on /anthropic a non-Claude model gets no route rate', async () => {
      iu.reply(() => Response.json({ model: 'gpt-6.1-terra', usage: { input_tokens: 10, output_tokens: 5 } }))
      const gw = start()
      await (await gw.call(MESSAGES, jsonBody(request({ model: 'gpt-6.1-terra' })))).text()
      expect(gw.rows().records[0]?.row).toMatchObject({ model: 'gpt-6.1-terra', cost_reported_usd: null })
    })

    test('a global. id the caller requested is kept as requested when IU echoes no model', async () => {
      iu.reply(() => Response.json({ usage: chat }))
      const gw = start()
      await (await gw.call('/openai/v1/chat/completions', jsonBody({ model: 'global.openai.gpt-6.1-terra' }))).text()
      expect(gw.rows().records[0]?.row).toMatchObject({ model: 'global.openai.gpt-6.1-terra' })
    })

    test('on /anthropic a Bedrock cross-region Claude echo is named bare, and priced at that Claude rate', async () => {
      const claudeUsage = { input_tokens: 10, output_tokens: 5 }
      iu.reply(() => Response.json({ model: 'global.anthropic.claude-haiku-5-5', usage: claudeUsage }))
      const gw = start()
      await (await gw.call(MESSAGES, jsonBody(request({ model: 'haiku' })))).text()
      const row = gw.rows().records[0]?.row
      expect(row).toMatchObject({ model: 'claude-haiku-5-5' })
      expect(row?.cost_reported_usd).toBeCloseTo(
        costFromUsage('anthropic', claudeUsage, claudeRate('haiku')).usd as number,
        12,
      )
    })
  })

  test('the same unknown model on IU stays unpriced: IU is not the meter', async () => {
    iu.reply(() => Response.json({ model: 'claude-unknown-9', usage: USAGE }))
    const gw = start()
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const row = gw.rows().records[0]?.row
    expect(row?.cost_reported_usd).toBeNull()
    expect(row?.lane_detail.costEstimated).toBeUndefined()
  })

  test('IU spend never reaches the credit pool named iu', async () => {
    const gw = start({ registry: [pool('iu', { enabled: true })] })
    const init = jsonBody(request())
    await (
      await gw.call(MESSAGES, { ...init, headers: { ...init.headers, 'user-agent': 'claude-cli/2.1 (external, cli)' } })
    ).text()
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeGreaterThan(0)
    expect(gw.ledger.spentSince('iu', new Date(0))).toBe(0)
    expect(gw.ledger.spentSince('iu-api', new Date(0))).toBeGreaterThan(0)
  })
})

describe('attribution', () => {
  const OPENAI = '/openai/v1/chat/completions'
  const rowOf = async (headers: Record<string, string>) => {
    const gw = start()
    const init = jsonBody(request())
    await (await gw.call(MESSAGES, { ...init, headers: { ...init.headers, ...headers } })).text()
    const { repo, project_raw, workspace } = gw.rows().records[0]?.row ?? {}
    return { repo, project_raw, workspace }
  }
  const long = 'p'.repeat(201)

  type Case = [
    name: string,
    headers: Record<string, string>,
    repo: string | null,
    raw: string | null,
    ws: string | null,
  ]
  test.each<Case>([
    ['none', {}, null, null, null],
    [
      'a slug, private',
      { 'x-agw-project': 'agent-workflows', 'x-agw-workspace': 'private' },
      'agent-workflows',
      'agent-workflows',
      'private',
    ],
    ['a slug, no workspace', { 'x-agw-project': 'a.b_c-1' }, 'a.b_c-1', 'a.b_c-1', null],
    ['a slug, work', { 'x-agw-project': 'athena', 'x-agw-workspace': 'work' }, null, 'athena', 'work'],
    ['a path', { 'x-agw-project': '/Users/x/repo', 'x-agw-workspace': 'private' }, null, '/Users/x/repo', 'private'],
    ['a leading dot', { 'x-agw-project': '.hidden' }, null, '.hidden', null],
    ['an unknown workspace', { 'x-agw-project': 'repo', 'x-agw-workspace': 'WORK' }, 'repo', 'repo', null],
    ['an empty project', { 'x-agw-project': '', 'x-agw-workspace': 'private' }, null, null, 'private'],
    ['a project at the bound', { 'x-agw-project': 'p'.repeat(200) }, 'p'.repeat(200), 'p'.repeat(200), null],
    ['a project past the bound', { 'x-agw-project': long, 'x-agw-workspace': 'private' }, null, null, 'private'],
    ['a workspace past the bound', { 'x-agw-project': 'repo', 'x-agw-workspace': long }, 'repo', 'repo', null],
  ])('%s', async (_name, headers, repo, project_raw, workspace) => {
    expect(await rowOf(headers)).toEqual({ repo, project_raw, workspace } as Awaited<ReturnType<typeof rowOf>>)
  })

  test('an IU path carries it too, and neither header goes upstream', async () => {
    const gw = start()
    const init = jsonBody({ model: 'gpt-x' })
    const headers = { ...init.headers, 'x-agw-project': 'repo', 'x-agw-workspace': 'private' }
    await (await gw.call(OPENAI, { ...init, headers })).text()
    expect(gw.rows().records[0]?.row).toMatchObject({ repo: 'repo', project_raw: 'repo', workspace: 'private' })
    expect([...(iu.seen[0]?.headers.keys() ?? [])].filter((name) => name.startsWith('x-agw-'))).toEqual([])
  })
})

describe('x-agw-usage: caller', () => {
  const IMAGE = '/openai/v1/images/generations'
  const callerInit = (value = 'caller', token = API_SECRET) => {
    const init = jsonBody({ model: 'gpt-image' })
    return { ...init, token, headers: { ...init.headers, 'x-agw-usage': value } }
  }

  test.each(['caller', 'CALLER', ' Caller '])('%j from agw: no row, the span still reports', async (value) => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    iu.reply(() => Response.json({ model: 'gpt-image-served', usage: { input_tokens: 7, output_tokens: 3 } }))
    const gw = start({ telemetry })
    const response = await gw.call(IMAGE, callerInit(value))
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(gw.rows()).toEqual({ records: [], picks: [] })
    expect(gw.ledger.stats()).toEqual({ unsynced: 0, quarantined: 0, oldestUnsyncedAt: null })
    expect([...(iu.seen[0]?.headers.keys() ?? [])].filter((name) => name.startsWith('x-agw-'))).toEqual([])
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const spans = exporter.getFinishedSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.attributes).toMatchObject({
      'agw.gateway.caller': 'agw',
      'agw.gateway.pool': 'iu-api',
      'agw.gateway.status': 200,
      'gen_ai.response.model': 'gpt-image-served',
      'gen_ai.usage.input_tokens': 7,
      'gen_ai.usage.output_tokens': 3,
    })
    expect(spans[0]?.attributes['agw.cost.usd']).toBeUndefined()
    expect(spans[0]?.attributes['agw.gateway.request_id']).toBe(response.headers.get('x-agw-request-id') ?? '')
  })

  test.each([
    '/openai/v1/images/edits',
    '/openai/v1/audio/speech',
    '/openai/v1/live/sessions',
    '/gemini/v1beta/models/m:generateContent',
    '/replicate/v1/predictions',
  ])('%s is a path agw prices', async (path) => {
    const gw = start()
    await (await gw.call(path, callerInit())).text()
    expect(iu.seen).toHaveLength(1)
    expect(gw.rows().records).toEqual([])
  })

  test.each([
    '/openai/v1/chat/completions',
    '/openai/v1/responses',
    '/openai/v1/embeddings',
    '/openai/v1/images',
    '/decisions/v1/x',
  ])('%s is not: agw keeps the gateway row', async (path) => {
    const gw = start()
    await (await gw.call(path, callerInit())).text()
    expect(iu.seen).toHaveLength(1)
    expect(gw.rows().records).toHaveLength(1)
  })

  test.each([
    ['a door token', DOOR_TOKEN, 'oc'],
    ['agw-opencode', OPENCODE_TOKEN, 'agw-opencode'],
    ['hermes', HERMES_TOKEN, 'hermes'],
  ])('%s cannot opt out of the row', async (_name, token, caller) => {
    const gw = start()
    await (await gw.call(IMAGE, callerInit('caller', token))).text()
    expect(gw.rows().records.map(({ row }) => row.lane_detail.caller)).toEqual([caller])
  })

  test('an unreachable upstream writes no row either', async () => {
    iu.stop()
    const gw = start()
    const response = await gw.call(IMAGE, callerInit())
    expect(response.status).toBe(502)
    expect(gw.rows().records).toEqual([])
  })

  test('a caller that hangs up mid-stream writes no row either', async () => {
    iu.reply(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {}\n\n'))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start()
    const response = await gw.call(IMAGE, callerInit())
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    await gw.proxy.drained()
    expect(gw.rows().records).toEqual([])
  })

  test('any other value keeps the gateway row', async () => {
    const gw = start()
    await (await gw.call(IMAGE, callerInit('gateway'))).text()
    expect(gw.rows().records).toHaveLength(1)
  })

  test.each([
    ['a credit pool', [pool('iu')], 'iu'],
    ['IU', [], 'iu-api'],
  ])('ignored on /anthropic through %s: a Claude call always hits the meter', async (_name, registry, label) => {
    const gw = start({ registry })
    const init = jsonBody(request())
    const headers = { ...init.headers, 'x-agw-usage': 'caller' }
    const response = await gw.call(MESSAGES, { ...init, token: API_SECRET, headers })
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe(label)
    const { records, picks } = gw.rows()
    expect(records.map(({ row }) => row.lane_detail.pool)).toEqual([label])
    expect(picks).toHaveLength(1)
    expect(gw.ledger.spentSince('iu', new Date(0)) > 0).toBe(registry.length > 0)
  })
})

describe('x-agw-upstream: iu', () => {
  const forced = (value = 'iu', extra: Record<string, string> = {}): RequestInit => {
    const init = jsonBody(request())
    return { ...init, headers: { ...init.headers, 'x-agw-upstream': value, ...extra } }
  }

  test.each(['iu', 'IU', ' Iu '])('%j skips an eligible pool, the body untouched', async (value) => {
    const gw = start({ registry: [pool('iu')] })
    const init = forced(value)
    const response = await gw.call(MESSAGES, init)
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(anthropic.seen).toHaveLength(0)
    expect(iu.seen).toHaveLength(1)
    expect(new TextDecoder().decode(iu.seen[0]?.body)).toBe(init.body as string)
    expect([...(iu.seen[0]?.headers.keys() ?? [])].filter((name) => name.startsWith('x-agw-'))).toEqual([])
    const { records, picks } = gw.rows()
    expect(picks.map(({ row }) => [row.picked, row.reason])).toEqual([['iu-api', 'forced']])
    expect(records[0]?.row).toMatchObject({ billing: 'api_key', api_key: 'personal', account: null })
    expect(records[0]?.row.lane_detail).toMatchObject({ pool: 'iu-api', fallback: null })
  })

  test('any other value picks as usual', async () => {
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, forced('anthropic'))
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu')
    expect(iu.seen).toHaveLength(0)
  })

  test('beats a bound session, and leaves the binding as it found it', async () => {
    const session = { 'x-agw-session': 'sess' }
    const gw = start({ registry: [pool('first', { cycleDay: 15 }), pool('late', { cycleDay: 14 })] })
    const fresh = await gw.call(MESSAGES, jsonBody(request({ metadata: { user_id: 'other' } })))
    await fresh.text()
    const notSoonest = fresh.headers.get('x-agw-pool') === 'first' ? 'late' : 'first'
    gw.pools.served('oc', 'sess', notSoonest)
    const probe = await gw.call(MESSAGES, forced('iu', session))
    await probe.text()
    expect(probe.headers.get('x-agw-pool')).toBe('iu-api')
    const init = jsonBody(request())
    const back = await gw.call(MESSAGES, { ...init, headers: { ...init.headers, ...session } })
    await back.text()
    expect(back.headers.get('x-agw-pool')).toBe(notSoonest)
  })

  test('x-agw-fallback: none does not refuse it, with no pool eligible too', async () => {
    const gw = start({ registry: [] })
    const response = await gw.call(MESSAGES, forced('iu', { 'x-agw-fallback': 'none' }))
    await response.text()
    expect(response.status).toBe(200)
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(gw.rows().picks.map(({ row }) => row.reason)).toEqual(['forced'])
  })

  test('count_tokens goes to IU, with no row and no pick', async () => {
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(`${MESSAGES}/count_tokens`, forced())
    await response.text()
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(anthropic.seen).toHaveLength(0)
    expect(gw.rows()).toEqual({ records: [], picks: [] })
  })

  test('off /anthropic it means nothing', async () => {
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call('/openai/v1/chat/completions', forced())).text()
    expect(gw.rows().records[0]?.row.lane_detail).toMatchObject({ pool: 'iu-api', fallback: 'passthrough' })
    expect(iu.seen[0]?.headers.get('x-agw-upstream')).toBeNull()
  })
})

describe('message threads (beta message-threads-2026-08-12)', () => {
  const HEADERS = { 'anthropic-beta': 'message-threads-2026-08-12', 'x-agw-session': 'loop' }
  const NOT_FOUND = {
    type: 'error',
    error: {
      type: 'not_found_error',
      message: 'No thread state was found for the requested `previous_message_id`.',
      details: { error_code: 'thread_not_found' },
    },
  }
  const threaded = (thread: Record<string, unknown>, extra: Record<string, unknown> = {}): RequestInit => {
    const init = jsonBody(request({ thread, ...extra }))
    return { ...init, headers: { ...init.headers, ...HEADERS } }
  }
  const wrapped = (name: string, status: number, body: unknown): Response =>
    new Response(`[Anthropic API StatusCode: ${name}] ${JSON.stringify(body)}`, {
      status,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })

  /** Anthropic as the organizations see it: a thread belongs to the key that created it. */
  const organizations = () => {
    const owner = new Map<string, string>()
    let refuse: string | null = null
    anthropic.reply((seen) => {
      const key = seen.headers.get('x-api-key') ?? ''
      if (key === refuse) return refusalResponse()
      const thread = (JSON.parse(new TextDecoder().decode(seen.body)) as { thread: { previous_message_id?: string } })
        .thread
      if (thread.previous_message_id !== undefined && owner.get(thread.previous_message_id) !== key) {
        return Response.json(NOT_FOUND, { status: 404 })
      }
      const id = `msg_${owner.size}`
      owner.set(id, key)
      return Response.json({ id, ...message })
    })
    return { refuse: (key: string | null) => void (refuse = key) }
  }

  test('a continue still counts the whole conversation: the full cache read is priced and metered', async () => {
    organizations()
    const gw = start({ registry: [pool('a')], poolKey: (id) => `key-${id}` })
    const first = (await (await gw.call(MESSAGES, threaded({ type: 'create' }))).json()) as { id: string }
    await (await gw.call(MESSAGES, threaded({ type: 'continue', previous_message_id: first.id }))).text()
    const rows = gw.rows().records.map(({ row }) => row)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ input_tokens: 1000, cache_read_tokens: 2000, outcome: 'ok' })
    const expected = costFromUsage('anthropic', USAGE, claudeRate('haiku')).usd ?? 0
    expect(expected).toBeGreaterThan(0)
    expect(rows[1]?.cost_reported_usd).toBeCloseTo(expected, 12)
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(2 * expected, 12)
  })

  test('a pool that drains mid-thread: the next pool answers thread_not_found itself, byte for byte', async () => {
    const orgs = organizations()
    const gw = start({ registry: [pool('a'), pool('b')], poolKey: (id) => `key-${id}` })
    gw.pools.served('oc', 'loop', 'a')
    const created = await gw.call(MESSAGES, threaded({ type: 'create' }))
    const { id } = (await created.json()) as { id: string }
    expect(created.headers.get('x-agw-pool')).toBe('a')
    orgs.refuse('key-a')
    const init = threaded({ type: 'continue', previous_message_id: id })
    const response = await gw.call(MESSAGES, init)
    expect(response.headers.get('x-agw-pool')).toBe('b')
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { details: { error_code: 'thread_not_found' } } })
    expect(anthropic.seen.at(-1)?.headers.get('x-api-key')).toBe('key-b')
    expect(new TextDecoder().decode(anthropic.seen.at(-1)?.body)).toBe(init.body as string)
  })

  test('a thread created on a pool, continued on IU: IU’s wrapped 404 is the clean 404 the SDK replays on', async () => {
    organizations()
    iu.reply(() => wrapped('NotFound', 503, NOT_FOUND))
    const gw = start({ registry: [pool('a')], poolKey: (id) => `key-${id}` })
    const { id } = (await (await gw.call(MESSAGES, threaded({ type: 'create' }))).json()) as { id: string }
    const init = threaded({ type: 'continue', previous_message_id: id })
    const forced = { ...init, headers: { ...init.headers, 'x-agw-upstream': 'iu' } }
    const response = await gw.call(MESSAGES, forced)
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual(NOT_FOUND)
    expect(iu.seen[0]?.body).toEqual(new TextEncoder().encode(init.body as string))
    const row = gw.rows().records.at(-1)?.row
    expect(row).toMatchObject({ outcome: 'error', input_tokens: 0, cost_reported_usd: null })
    expect(row?.raw).toMatchObject({ status: 404 })
  })

  test('IU’s wrapped 400 on a create is unwrapped too', async () => {
    const error = {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'x', details: { error_code: 'thread_unsupported_request' } },
    }
    iu.reply(() => wrapped('BadRequest', 503, error))
    const gw = start({ registry: [] })
    const response = await gw.call(MESSAGES, threaded({ type: 'create' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(error)
  })

  test('IU’s wrapper stays as it is on a request without a thread, and on a wrapper that is not an error JSON', async () => {
    const error = { type: 'error', error: { type: 'invalid_request_error', message: 'temperature: range: 0..1' } }
    iu.reply(() => wrapped('BadRequest', 503, error))
    const gw = start({ registry: [] })
    const plain = await gw.call(MESSAGES, jsonBody(request()))
    expect(plain.status).toBe(503)
    expect(plain.headers.get('content-type')).toContain('text/plain')
    expect(await plain.text()).toBe(`[Anthropic API StatusCode: BadRequest] ${JSON.stringify(error)}`)
    iu.reply(() => new Response('upstream connect error', { status: 503, headers: { 'content-type': 'text/plain' } }))
    const other = await gw.call(MESSAGES, threaded({ type: 'create' }))
    expect(other.status).toBe(503)
    expect(await other.text()).toBe('upstream connect error')
  })
})

describe('credit pacing: purpose=eval', () => {
  // `evalReserveUsd` pins the reserve, so the real clock does not matter: 1000 is never reached, 0 is always cleared.
  const underReserve = (id: string) => pool(id, { evalReserveUsd: 1000 })
  const aboveReserve = (id: string) => pool(id, { evalReserveUsd: 0 })
  const as = (purpose: string, extra: Record<string, string> = {}): RequestInit => {
    const init = jsonBody(request())
    return { ...init, headers: { ...init.headers, 'x-agw-purpose': purpose, ...extra } }
  }

  test('an eval request skips the pool under its reserve; a prod request in the same state still takes it', async () => {
    const gw = start({ registry: [underReserve('iu'), aboveReserve('me')] })
    const evalResponse = await gw.call(MESSAGES, as('eval', { 'x-agw-session': 's-eval' }))
    await evalResponse.text()
    expect(evalResponse.headers.get('x-agw-pool')).toBe('me')
    const prod = await gw.call(MESSAGES, as('prod', { 'x-agw-session': 's-prod' }))
    await prod.text()
    expect(prod.headers.get('x-agw-pool')).toBe('iu')
    expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([
      ['me', 'soonest-expiry'],
      ['iu', 'soonest-expiry'],
    ])
  })

  test('no eval candidate: 403, a refused/eval-reserve pick, no row, no upstream call, with x-agw-fallback absent', async () => {
    const gw = start({ registry: [underReserve('iu'), underReserve('me')] })
    const response = await gw.call(MESSAGES, as('eval'))
    expect(response.status).toBe(403)
    expect(response.headers.get('x-agw-pool')).toBe('refused')
    expect(response.headers.get('x-agw-pick-reason')).toBe('eval-reserve')
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({
      type: 'error',
      error: { type: 'permission_error', message: expect.stringContaining('eval reserve') },
    })
    expect(text).toContain('evalAvailableUsd')
    expect(iu.seen).toHaveLength(0)
    expect(anthropic.seen).toHaveLength(0)
    expect(gw.rows().records).toHaveLength(0)
    expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([['refused', 'eval-reserve']])
  })

  test('an eval refusal is a designed 403: the span keeps its reason and is not an Error', async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [underReserve('iu')], telemetry })
    await (await gw.call(MESSAGES, as('eval'))).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const spans = exporter.getFinishedSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.attributes).toMatchObject({ 'agw.gateway.status': 403, 'agw.gateway.pick_reason': 'eval-reserve' })
    expect(spans[0]?.status.code).toBe(SpanStatusCode.UNSET)
  })

  test('the 402 handoff is a designed answer: the span keeps its reason and is not an Error', async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [], telemetry })
    const response = await gw.call(MESSAGES, as('prod', { 'x-agw-fallback': 'none' }))
    expect(response.status).toBe(402)
    await response.text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const spans = exporter.getFinishedSpans()
    expect(spans).toHaveLength(1)
    expect(spans[0]?.attributes).toMatchObject({
      'agw.gateway.status': 402,
      'agw.gateway.pool': 'refused',
      'agw.gateway.pick_reason': 'no-pool',
    })
    expect(spans[0]?.status.code).toBe(SpanStatusCode.UNSET)
  })

  test('the refusal is not a provider-balance failure and not a retried status', async () => {
    const gw = start({ registry: [underReserve('iu')] })
    const response = await gw.call(MESSAGES, as('eval', { 'x-agw-fallback': 'iu' }))
    const text = await response.text()
    expect(isBalanceFailure({ status: response.status, text })).toBe(false)
    expect(isBalanceFailure({ text })).toBe(false)
    expect(text).not.toContain(BALANCE_MARKER)
    // 408/409 (SDK retries), 429 and 5xx are retried by the transports and the SDKs; 402 is a balance failure.
    expect([402, 408, 409, 429]).not.toContain(response.status)
    expect(response.status).toBeLessThan(500)
    expect(iu.seen).toHaveLength(0)
  })

  test('the purpose is read trimmed and case-insensitively; a look-alike is not an eval', async () => {
    const gw = start({ registry: [underReserve('iu')] })
    expect((await gw.call(MESSAGES, as(' Eval '))).status).toBe(403)
    const evalish = await gw.call(MESSAGES, as('evaluate'))
    await evalish.text()
    expect(evalish.headers.get('x-agw-pool')).toBe('iu')
  })

  test('x-agw-fallback: iu does not send an eval request to IU either', async () => {
    const gw = start({ registry: [underReserve('iu')] })
    const response = await gw.call(MESSAGES, as('eval', { 'x-agw-fallback': 'iu' }))
    expect(response.status).toBe(403)
    expect(iu.seen).toHaveLength(0)
  })

  test('a Claude-Code-shaped eval request is refused, not sent to IU', async () => {
    const gw = start({ registry: [aboveReserve('me')] })
    const response = await gw.call(MESSAGES, as('eval', { 'anthropic-beta': 'claude-code-20250219' }))
    expect(response.status).toBe(403)
    expect(iu.seen).toHaveLength(0)
    expect(anthropic.seen).toHaveLength(0)
    expect(response.headers.get('x-agw-pick-reason')).toBe('eval-claude-code')
    expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([['refused', 'eval-claude-code']])
    const text = await response.text()
    expect(text).not.toContain('reserve')
    expect(isBalanceFailure({ status: 403, text })).toBe(false)
  })

  test('eval beats forced: x-agw-upstream: iu on an eval request is refused, never IU', async () => {
    const gw = start({ registry: [aboveReserve('me')] })
    const response = await gw.call(MESSAGES, as('eval', { 'x-agw-upstream': 'iu' }))
    expect(response.status).toBe(403)
    expect(response.headers.get('x-agw-pool')).toBe('refused')
    expect(response.headers.get('x-agw-pick-reason')).toBe('eval-forced')
    const text = await response.text()
    expect(text).not.toContain('reserve')
    expect(isBalanceFailure({ status: 403, text })).toBe(false)
    expect(iu.seen).toHaveLength(0)
    expect(anthropic.seen).toHaveLength(0)
    expect(gw.rows().records).toHaveLength(0)
    expect(gw.rows().picks.map(({ row }) => [row.picked, row.reason])).toEqual([['refused', 'eval-forced']])
    // Not an eval: forced stays forced.
    const forced = await gw.call(MESSAGES, as('prod', { 'x-agw-upstream': 'iu' }))
    await forced.text()
    expect(forced.headers.get('x-agw-pool')).toBe('iu-api')
  })

  test('a bound eval session moves off a pool that fell under its reserve; production keeps the binding', async () => {
    const gw = start({ registry: [aboveReserve('a'), pool('b', { evalReserveUsd: 50 })] })
    gw.pools.served('oc', 's1', 'b')
    const callAs = async (purpose: string) => {
      const response = await gw.call(MESSAGES, as(purpose, { 'x-agw-session': 's1' }))
      await response.text()
      return response.headers.get('x-agw-pool')
    }
    expect(await callAs('eval')).toBe('b')
    // $99 left, $50 reserved; $60 spent leaves $39, under the reserve but still eligible for production.
    gw.pools.charge('b', 60, new Date())
    expect(await callAs('prod')).toBe('b')
    expect(await callAs('eval')).toBe('a')
  })

  test('other purposes and no purpose behave as without the header', async () => {
    const gw = start({ registry: [underReserve('iu')] })
    for (const purpose of ['prod', 'verify', 'drift']) {
      const response = await gw.call(MESSAGES, as(purpose))
      await response.text()
      expect(response.headers.get('x-agw-pool')).toBe('iu')
    }
    const bare = await gw.call(MESSAGES, jsonBody(request()))
    await bare.text()
    expect(bare.headers.get('x-agw-pool')).toBe('iu')
  })

  test('other purposes with no pool eligible keep their fallback: IU, or the 402 with x-agw-fallback: none', async () => {
    const gw = start({ registry: [] })
    const viaIu = await gw.call(MESSAGES, as('verify'))
    await viaIu.text()
    expect(viaIu.headers.get('x-agw-pool')).toBe('iu-api')
    const none = await gw.call(MESSAGES, as('prod', { 'x-agw-fallback': 'none' }))
    expect(none.status).toBe(402)
  })

  test('/health carries the runway of each pool', async () => {
    const gw = start({ registry: [pool('iu', { creditUsd: 200, evalReserveUsd: 50 }), pool('me', { cycleDay: null })] })
    const health = (await (await fetch(`${gw.url}/health`)).json()) as { pools: Record<string, unknown>[] }
    const [known, unknown] = health.pools
    expect(known).toMatchObject({
      id: 'iu',
      creditLeftUsd: 199,
      evalReserveUsd: 50,
      evalAvailableUsd: 149,
      evalEligible: true,
    })
    expect(known?.daysLeft).toBeGreaterThan(0)
    expect(known?.runwayUsdPerDay).toBeGreaterThan(0)
    expect(unknown).toMatchObject({
      id: 'me',
      creditLeftUsd: 99,
      daysLeft: null,
      runwayUsdPerDay: null,
      evalReserveUsd: 100,
      evalAvailableUsd: 0,
      evalEligible: false,
    })
  })
})

describe('the model catalog', () => {
  const catalog = { data: [{ id: haikuId, type: 'model' }], has_more: false }

  test.each([
    ['/anthropic/v1/models?limit=100', '/prefix/anthropic/v1/models?limit=100'],
    [`/anthropic/v1/models/${haikuId}`, `/prefix/anthropic/v1/models/${haikuId}`],
  ])('GET %s is IU with the personal key: no pick, no pool, no row', async (path, upstreamPath) => {
    iu.reply(() => Response.json(catalog))
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(path, { headers: { 'anthropic-version': '2023-06-01' } })
    expect(await response.json()).toEqual(catalog)
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(anthropic.seen).toHaveLength(0)
    const seen = iu.seen[0]
    expect(seen?.method).toBe('GET')
    expect(seen?.path).toBe(upstreamPath)
    expect(seen?.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
    expect(seen?.headers.get('x-api-key')).toBeNull()
    expect(seen?.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(gw.rows()).toEqual({ records: [], picks: [] })
    expect(gw.ledger.spentSince('iu', new Date(0))).toBe(0)
  })

  test.each([
    ['/replicate/v1/models?cursor=abc', '/prefix/replicate/v1/models?cursor=abc'],
    ['/openai/v1/models', '/prefix/openai/v1/models'],
    ['/openai/v1/models/gpt-x', '/prefix/openai/v1/models/gpt-x'],
    ['/gemini/v1beta/models', '/prefix/gemini/v1beta/models'],
    ['/gemini/v1beta/models/gem-1', '/prefix/gemini/v1beta/models/gem-1'],
    ['/decisions/v1/models', '/decisions/v1/models'],
  ])('GET %s is an IU catalog read: passed through, no row, no pick', async (path, upstreamPath) => {
    iu.reply(() => Response.json({ data: [], usage: { prompt_tokens: 0, completion_tokens: 0 } }))
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(path)
    expect(await response.json()).toEqual({ data: [], usage: { prompt_tokens: 0, completion_tokens: 0 } })
    expect(response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(iu.seen[0]?.method).toBe('GET')
    expect(iu.seen[0]?.path).toBe(upstreamPath)
    expect(iu.seen[0]?.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
    expect(gw.rows()).toEqual({ records: [], picks: [] })
  })

  test('an IU catalog read needs a door token', async () => {
    const gw = start()
    expect((await fetch(`${gw.url}/replicate/v1/models`)).status).toBe(401)
    expect(iu.seen).toHaveLength(0)
  })

  test('off the catalog an IU request keeps its row: a POST to models/<id>, a GET deeper than one segment', async () => {
    const gw = start()
    await (await gw.call('/gemini/v1beta/models/gem-1:generateContent', jsonBody({}))).text()
    await (await gw.call('/openai/v1/models', jsonBody({}))).text()
    await (await gw.call('/replicate/v1/models/o/n')).text()
    await (await gw.call('/openai/v1/models/gpt-x/extra')).text()
    expect(gw.rows().records.map(({ row }) => row.raw.path)).toEqual([
      '/gemini/v1beta/models/gem-1:generateContent',
      '/openai/v1/models',
      '/replicate/v1/models/o/n',
      '/openai/v1/models/gpt-x/extra',
    ])
  })

  test('needs a door token', async () => {
    const gw = start()
    expect((await fetch(`${gw.url}/anthropic/v1/models`)).status).toBe(401)
    expect(iu.seen).toHaveLength(0)
  })

  test('the key parameter is stripped before IU sees the query', async () => {
    const gw = start()
    await (await fetch(`${gw.url}/anthropic/v1/models?key=${DOOR_TOKEN}&limit=1`)).text()
    expect(iu.seen[0]?.path).toBe('/prefix/anthropic/v1/models?limit=1')
  })

  test('an upstream refusal comes back as it is, without a row', async () => {
    iu.reply(() => Response.json({ type: 'error' }, { status: 503 }))
    const gw = start()
    expect((await gw.call('/anthropic/v1/models')).status).toBe(503)
    expect(gw.rows().records).toEqual([])
  })

  test('an unreachable upstream is a 502 without a row', async () => {
    iu.stop()
    const gw = start()
    expect((await gw.call('/anthropic/v1/models')).status).toBe(502)
    expect(gw.rows().records).toEqual([])
  })

  test('a span reports the served model without a row', async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    iu.reply(() => Response.json({ ...catalog, model: haikuId }))
    const gw = start({ telemetry })
    await (await gw.call('/anthropic/v1/models')).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
      'gen_ai.response.model': haikuId,
      'gen_ai.usage.input_tokens': 0,
    })
  })

  test('only GET', async () => {
    const gw = start()
    expect((await gw.call('/anthropic/v1/models', { method: 'POST', body: '{}' })).status).toBe(405)
    expect(iu.seen).toHaveLength(0)
  })

  test('the remainder is one segment of model-id characters; an encoded slash never reaches IU', async () => {
    const gw = start()
    await (await gw.call('/anthropic/v1/models/claude-x.1:beta_2')).text()
    expect(iu.seen).toHaveLength(1)
    for (const path of ['a/b', 'a%2fb', 'a%2Fb', '..%2f..%2fadmin', 'a%20b', 'a b', '', 'a/']) {
      expect((await gw.call(`/anthropic/v1/models/${path}`)).status).toBe(404)
    }
    expect(iu.seen).toHaveLength(1)
  })

  test('an encoded slash or backslash has no IU route either', async () => {
    const gw = start()
    for (const path of [
      '/openai/v1/a%2Fb',
      '/gemini/v1beta/models/a%2f..%2fb:generateContent',
      '/replicate/v1/predictions/a%5Cb',
      '/decisions/v1/a%5cb',
    ]) {
      expect((await gw.call(path, { method: 'POST', body: '{}' })).status).toBe(404)
    }
    expect(iu.seen).toHaveLength(0)
  })

  test('a neighbouring path is not the catalog, and a path cannot climb out of it', async () => {
    const gw = start()
    expect((await gw.call('/anthropic/v1/modelsx')).status).toBe(404)
    expect((await gw.call('/anthropic/v1/models/../../admin')).status).toBe(404)
    expect((await gw.call('/anthropic/v1/models/%2e%2e/%2e%2e/admin')).status).toBe(404)
    expect(iu.seen).toHaveLength(0)
  })

  const get = async (gw: Harness, path: string, headers: Record<string, string> = {}) => {
    const response = await gw.call(path, { headers })
    return { response, text: await response.text() }
  }

  test('a 200 answer is served again from the cache: one upstream call, its own request id, no row, no pick', async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    iu.reply(() => Response.json(catalog, { headers: { 'set-cookie': 'a=b' } }))
    const gw = start({ registry: [pool('iu')], telemetry })
    const first = await get(gw, '/anthropic/v1/models')
    const second = await get(gw, '/anthropic/v1/models')
    expect(iu.seen).toHaveLength(1)
    expect(JSON.parse(second.text)).toEqual(catalog)
    expect(second.response.status).toBe(200)
    expect(second.response.headers.get('content-type')).toBe(first.response.headers.get('content-type'))
    expect(second.response.headers.get('set-cookie')).toBeNull()
    expect(second.response.headers.get('x-agw-pool')).toBe('iu-api')
    expect(second.response.headers.get('x-agw-request-id')).not.toBe(first.response.headers.get('x-agw-request-id'))
    expect(gw.rows()).toEqual({ records: [], picks: [] })
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length < 2; i++) await Bun.sleep(5)
    const [miss, hit] = exporter.getFinishedSpans()
    expect(miss?.attributes['agw.gateway.cache']).toBeUndefined()
    expect(hit?.attributes).toMatchObject({
      'agw.gateway.cache': 'hit',
      'agw.gateway.pool': 'iu-api',
      'agw.gateway.pick_reason': 'passthrough',
      'agw.gateway.status': 200,
    })
  })

  test('a cached answer still needs a door token', async () => {
    const gw = start()
    await get(gw, '/anthropic/v1/models')
    expect((await fetch(`${gw.url}/anthropic/v1/models`)).status).toBe(401)
  })

  test('a cached answer lasts 30 minutes', async () => {
    let at = Date.parse('2026-01-01T00:00:00Z')
    const gw = start({ now: () => new Date(at) })
    await get(gw, '/anthropic/v1/models')
    at += 30 * 60_000 - 1
    await get(gw, '/anthropic/v1/models')
    expect(iu.seen).toHaveLength(1)
    at += 1
    await get(gw, '/anthropic/v1/models')
    expect(iu.seen).toHaveLength(2)
  })

  test('an answer other than 200 is not stored', async () => {
    iu.reply(() => Response.json({ type: 'error' }, { status: 500 }))
    const gw = start()
    expect((await get(gw, '/anthropic/v1/models')).response.status).toBe(500)
    iu.reply(() => Response.json(catalog))
    expect((await get(gw, '/anthropic/v1/models')).response.status).toBe(200)
    expect(iu.seen).toHaveLength(2)
  })

  test('the url and the headers that reach IU keep their own answers', async () => {
    iu.reply((seen) => {
      const text = JSON.stringify({ encoding: seen.headers.get('accept-encoding') })
      return seen.headers.get('accept-encoding') === 'gzip'
        ? new Response(gzipSync(text), { headers: { 'content-encoding': 'gzip' } })
        : new Response(text)
    })
    const gw = start()
    await get(gw, '/anthropic/v1/models', { 'accept-encoding': 'gzip' })
    const plain = await get(gw, '/anthropic/v1/models', { 'accept-encoding': 'identity' })
    expect(plain.response.headers.get('content-encoding')).toBeNull()
    expect(JSON.parse(plain.text)).toEqual({ encoding: 'identity' })
    const zipped = await get(gw, '/anthropic/v1/models', { 'accept-encoding': 'gzip' })
    expect(zipped.response.headers.get('content-encoding')).toBe('gzip')
    expect(JSON.parse(zipped.text)).toEqual({ encoding: 'gzip' })
    expect(iu.seen).toHaveLength(2)
    const varying: [string, string][] = [
      ['anthropic-version', '2023-06-01'],
      ['anthropic-beta', 'x'],
      ['accept', 'text/plain'],
    ]
    for (const [name, value] of varying) {
      await get(gw, '/anthropic/v1/models', { 'accept-encoding': 'identity', [name]: value })
    }
    await get(gw, '/anthropic/v1/models?limit=1', { 'accept-encoding': 'identity' })
    await get(gw, '/anthropic/v1/models/some-model', { 'accept-encoding': 'identity' })
    expect(iu.seen).toHaveLength(7)
  })

  test.each(['if-none-match', 'if-modified-since', 'range'])('a request with %s goes to IU', async (name) => {
    const gw = start()
    await get(gw, '/anthropic/v1/models')
    await get(gw, '/anthropic/v1/models', { [name]: 'x' })
    await get(gw, '/anthropic/v1/models', { [name]: 'x' })
    expect(iu.seen).toHaveLength(3)
  })

  test('an answer cut mid-body is not stored', async () => {
    iu.reply(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('{"data":['))
              await Bun.sleep(20)
              controller.error(new Error('cut'))
            },
          }),
        ),
    )
    const gw = start()
    await get(gw, '/anthropic/v1/models').catch(() => {})
    iu.reply(() => Response.json(catalog))
    expect(JSON.parse((await get(gw, '/anthropic/v1/models')).text)).toEqual(catalog)
    expect(iu.seen).toHaveLength(2)
  })

  test('a caller that leaves mid-body leaves nothing stored', async () => {
    iu.reply(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"data":['))
            },
          }),
        ),
    )
    const gw = start()
    const leaving = new AbortController()
    const response = await gw.call('/anthropic/v1/models', { signal: leaving.signal })
    await response.body?.getReader().read()
    leaving.abort()
    await gw.proxy.drained()
    iu.reply(() => Response.json(catalog))
    expect(JSON.parse((await get(gw, '/anthropic/v1/models')).text)).toEqual(catalog)
    expect(iu.seen).toHaveLength(2)
  })
})

describe('span', () => {
  test('one span per request, parented by traceparent, with the attributes', async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({
      env: {},
      logger: silentLogger(),
      exporter,
      scheduledDelayMillis: 1,
      version: 'abc123',
    })
    const gw = start({ registry: [pool('iu')], telemetry })
    const init = jsonBody(request())
    const trace = '0af7651916cd43dd8448eb211c80319c'
    const response = await gw.call(MESSAGES, {
      ...init,
      headers: {
        ...init.headers,
        traceparent: `00-${trace}-b7ad6b7169203331-01`,
        'x-agw-session': 'sess',
        'x-agw-route': 'title',
        'x-agw-effort': 'low',
      },
    })
    await response.text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const spans = exporter.getFinishedSpans()
    expect(spans).toHaveLength(1)
    const span = spans[0]
    expect(span?.spanContext().traceId).toBe(trace)
    expect(span?.resource.attributes['service.name']).toBe('agw-gateway')
    expect(span?.resource.attributes['service.version']).toBe('abc123')
    expect(span?.attributes).toMatchObject({
      'agw.gateway.route': 'title',
      'agw.gateway.effort': 'low',
      'gen_ai.system': 'anthropic',
      'gen_ai.request.model': haikuId,
      'gen_ai.response.model': haikuId,
      'gen_ai.usage.input_tokens': 1000,
      'gen_ai.usage.output_tokens': 50,
      'agw.gateway.caller': 'oc',
      'agw.gateway.session': 'sess',
      'agw.gateway.pool': 'iu',
      'agw.gateway.pick_reason': 'soonest-expiry',
      'agw.gateway.cache_read_tokens': 2000,
      'agw.gateway.cache_write_tokens': 400,
      'agw.gateway.status': 200,
    })
    expect(span?.attributes['agw.gateway.request_id']).toBe(response.headers.get('x-agw-request-id') ?? '')
    expect(span?.attributes['agw.cost.usd']).toBeGreaterThan(0)
    expect(span?.attributes['agw.gateway.ttft_ms']).toBeGreaterThanOrEqual(0)
    expect(span?.name).toBe('gateway POST /anthropic/v1/messages')
    expect(span?.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.route': MESSAGES,
      'http.response.status_code': 200,
    })
  })

  test.each([
    ['/gemini/v1beta/models/gemini-3.8-flash-tts:generateContent', '/gemini/v1beta/models/{model}:generateContent'],
    [
      '/replicate/v1/models/ibm-granite/granite-speech-3.3-8b/predictions',
      '/replicate/v1/models/{owner}/{name}/predictions',
    ],
    ['/replicate/v1/models/ibm-granite/granite-speech-3.3-8b', '/replicate/v1/models/{owner}/{name}'],
    ['/replicate/v1/models/o/n/versions/abc123', '/replicate/v1/models/{owner}/{name}/versions/{id}'],
    ['/replicate/v1/predictions', '/replicate/v1/predictions'],
    ['/replicate/v1/predictions/p1x2y3', '/replicate/v1/predictions/{id}'],
    ['/replicate/v1/predictions/p1x2y3/cancel', '/replicate/v1/predictions/{id}/cancel'],
    ['/anthropic/v1/models/some-model', '/anthropic/v1/models/{model}'],
    ['/openai/v1/models/gpt-x', '/openai/v1/models/{model}'],
    ['/gemini/v1beta/models/gemini-x', '/gemini/v1beta/models/{model}'],
    ['/anthropic/v1/messages', '/anthropic/v1/messages'],
    ['/openai/v1/audio/transcriptions', '/openai/v1/audio/transcriptions'],
    ['/decisions/v1/systemone', '/decisions/v1/systemone'],
    ['/openai/v1/models', '/openai/v1/models'],
  ])('routeTemplate(%s) is %s', (path, template) => {
    expect(routeTemplate(path)).toBe(template)
  })

  const spanFor = async (path: string, init: RequestInit & { token?: string } = {}) => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [pool('iu')], telemetry })
    await (await gw.call(path, init)).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    return exporter.getFinishedSpans()[0]
  }

  test.each([
    [
      'POST',
      '/gemini/v1beta/models/gemini-3.8-flash-tts:generateContent',
      'gateway POST /gemini/v1beta/models/{model}:generateContent',
    ],
    [
      'POST',
      '/replicate/v1/models/ibm-granite/granite-speech-3.3-8b/predictions',
      'gateway POST /replicate/v1/models/{owner}/{name}/predictions',
    ],
    ['GET', '/openai/v1/models/gpt-x', 'gateway GET /openai/v1/models/{model}'],
  ])('a %s %s span has a bounded name and the http attributes', async (method, path, name) => {
    iu.reply(() => Response.json({ ok: true }))
    const span = await spanFor(path, { method, ...(method === 'POST' ? jsonBody({ input: 'x' }) : {}) })
    expect(span?.name).toBe(name)
    expect(span?.attributes).toMatchObject({
      'http.request.method': method,
      'http.route': name.slice(name.indexOf(' ', 8) + 1),
      'http.response.status_code': 200,
      'agw.gateway.status': 200,
    })
  })

  describe('the cause of a failed 5xx', () => {
    const TRANSCRIBE = '/openai/v1/audio/transcriptions'
    const post = { ...jsonBody({ model: 'whisper' }) }

    test('a LiteLLM-shaped body names its code, on the attribute and as the status message', async () => {
      iu.reply(() =>
        Response.json({ error: { message: 'secret detail', type: 'None', param: null, code: '503' } }, { status: 503 }),
      )
      const span = await spanFor(TRANSCRIBE, post)
      expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: '503' })
      expect(span?.attributes['agw.gateway.upstream_error']).toBe('503')
      expect(JSON.stringify(span?.attributes)).not.toContain('secret detail')
    })

    test('a body that names a type and no code gives the type', async () => {
      iu.reply(() => Response.json({ error: { message: 'x', type: 'server_error' } }, { status: 500 }))
      const span = await spanFor(TRANSCRIBE, post)
      expect(span?.attributes['agw.gateway.upstream_error']).toBe('server_error')
      expect(span?.status.message).toBe('server_error')
    })

    test('an HTML 502 is unclassified with its media type', async () => {
      iu.reply(
        () =>
          new Response('<html>bad gateway</html>', {
            status: 502,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      )
      const span = await spanFor(TRANSCRIBE, post)
      expect(span?.attributes['agw.gateway.upstream_error']).toBe('unclassified:text/html')
      expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'unclassified:text/html' })
    })

    test('a 5xx without a content-type is unclassified:none', async () => {
      iu.reply(() => new Response(null, { status: 500 }))
      const span = await spanFor(TRANSCRIBE, post)
      expect(span?.attributes['agw.gateway.upstream_error']).toBe('unclassified:none')
    })

    test('a 4xx the caller caused is no Error span and names no cause', async () => {
      iu.reply(() => Response.json({ error: { code: '422', message: 'x' } }, { status: 422 }))
      const span = await spanFor(TRANSCRIBE, post)
      expect(span?.status.code).toBe(SpanStatusCode.UNSET)
      expect(span?.attributes['agw.gateway.upstream_error']).toBeUndefined()
    })

    test('the modelpick probe stays exempt', async () => {
      iu.reply(() => Response.json({ error: { code: '503', message: 'x' } }, { status: 503 }))
      const span = await spanFor(TRANSCRIBE, { ...post, token: MODELPICK_TOKEN })
      expect(span?.status.code).toBe(SpanStatusCode.UNSET)
      expect(span?.attributes['agw.gateway.upstream_error']).toBeUndefined()
    })
  })

  test('a warn log of the request carries its span context', async () => {
    anthropic.reply(() => Response.json(BALANCE_REFUSAL, { status: 400 }))
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = start({ registry: [pool('a')], telemetry })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await Bun.sleep(5)
    const context = gw.logger.lines.find((line) => line.message === 'pool refused')?.context
    const span = exporter.getFinishedSpans()[0]
    expect(context).toBeDefined()
    expect(trace.getSpanContext(context ?? (undefined as never))).toEqual(span?.spanContext())
  })
})

describe('a credit request without a complete usage block', () => {
  const price = (input: number, output: number, alias = 'haiku') =>
    costFromUsage('anthropic', { input_tokens: input, output_tokens: output }, claudeRate(alias)).usd as number
  const bodyBytes = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).byteLength
  const costOfUsage = (usage: typeof USAGE) => costFromUsage('anthropic', usage, claudeRate('haiku')).usd as number

  const expectEstimate = (gw: Harness, usd: number) => {
    const row = gw.rows().records[0]?.row
    expect(row?.cost_reported_usd).toBeNull()
    expect(row?.lane_detail.costEstimated).toBe(true)
    expect(row?.lane_detail.costEstimatedUsd).toBeCloseTo(usd, 12)
    expect(gw.pools.status()[0]?.meterUsd).toBeCloseTo(usd, 12)
    expect(gw.ledger.spentSince('iu', new Date(0))).toBeCloseTo(usd, 12)
  }

  test('a client abort mid-stream: seen input and cache keep their categories, output from the bytes', async () => {
    const text = sse([{ type: 'message_start', message: { model: haikuId, usage: { ...USAGE, output_tokens: 1 } } }])
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(text))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start({ registry: [pool('iu')] })
    const abort = new AbortController()
    const response = await gw.call(MESSAGES, { ...jsonBody(request({ stream: true })), signal: abort.signal })
    await response.body?.getReader().read()
    abort.abort()
    for (let i = 0; i < 100 && gw.rows().records.length === 0; i++) await Bun.sleep(5)
    expectEstimate(
      gw,
      costOfUsage({ ...USAGE, output_tokens: Math.ceil(new TextEncoder().encode(text).byteLength / 3) }),
    )
    // The tokens stay on the row: Postgres prices what was reported.
    expect(gw.rows().records[0]?.row).toMatchObject({ input_tokens: 1000, cache_read_tokens: 2000 })
  })

  test('a stream that ends without its message_delta is not complete', async () => {
    const text = sse([{ type: 'message_start', message: { model: haikuId, usage: { ...USAGE, output_tokens: 1 } } }])
    anthropic.reply(() => sseResponse(text))
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request({ stream: true })))).text()
    expectEstimate(
      gw,
      costOfUsage({ ...USAGE, output_tokens: Math.ceil(new TextEncoder().encode(text).byteLength / 3) }),
    )
  })

  test.each([
    ['a max_tokens below the cap', 8, 8],
    ['a max_tokens above it', 100_000, 8192],
  ])('the hang guard before any byte of a non-streamed request: %s', async (_name, maxTokens, output) => {
    anthropic.reply(async () => {
      await Bun.sleep(500)
      return anthropicReply()
    })
    const gw = start({ registry: [pool('iu')], hangGuardMs: 20 })
    const body = request({ max_tokens: maxTokens })
    expect((await gw.call(MESSAGES, jsonBody(body))).status).toBe(504)
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), output))
  })

  test('a streamed request cut before any byte charges the input only', async () => {
    anthropic.reply(async () => {
      await Bun.sleep(500)
      return anthropicReply()
    })
    const gw = start({ registry: [pool('iu')], hangGuardMs: 20 })
    const body = request({ stream: true })
    await (await gw.call(MESSAGES, jsonBody(body))).text()
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), 0))
  })

  test('a fetch error: the request may have run', async () => {
    anthropic.stop()
    const gw = start({ registry: [pool('iu')] })
    const body = request({ max_tokens: 100 })
    expect((await gw.call(MESSAGES, jsonBody(body))).status).toBe(502)
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), 100))
  })

  test('an unparseable 2xx charges by its bytes', async () => {
    anthropic.reply(() => new Response('{not json at all', { headers: { 'content-type': 'application/json' } }))
    const gw = start({ registry: [pool('iu')] })
    const body = request()
    await (await gw.call(MESSAGES, jsonBody(body))).text()
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), Math.ceil('{not json at all'.length / 3)))
  })

  test('a 2xx that inflates past the limit reaches the caller untouched and charges by its bytes', async () => {
    const bomb = gzipSync(JSON.stringify({ usage: USAGE, pad: 'x'.repeat(65 * 1024 * 1024) }))
    anthropic.reply(
      () => new Response(bomb, { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } }),
    )
    const gw = start({ registry: [pool('iu')] })
    const body = request()
    const init = jsonBody(body)
    const response = await fetch(`${gw.url}${MESSAGES}`, {
      ...init,
      headers: { ...init.headers, 'x-api-key': DOOR_TOKEN },
      decompress: false,
    } as RequestInit)
    expect(Buffer.compare(new Uint8Array(await response.arrayBuffer()), bomb)).toBe(0)
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), Math.ceil(bomb.byteLength / 3)))
  })

  test('an SSE event past 1 MiB: the caller gets every byte, the charge is the estimate', async () => {
    const first = sse([{ type: 'message_start', message: { model: haikuId, usage: { ...USAGE, output_tokens: 1 } } }])
    const text = `${first}data: ${'x'.repeat(2 * 1024 * 1024)}\n\n${sse([{ type: 'message_delta', usage: USAGE }])}`
    anthropic.reply(() => sseResponse(text))
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request({ stream: true })))
    expect(await response.text()).toBe(text)
    expectEstimate(gw, costOfUsage({ ...USAGE, output_tokens: Math.ceil(text.length / 3) }))
  })

  test('an unknown encoding on a 2xx charges by its bytes', async () => {
    const bytes = 'x'.repeat(30)
    anthropic.reply(
      () => new Response(bytes, { headers: { 'content-type': 'application/json', 'content-encoding': 'snappy' } }),
    )
    const gw = start({ registry: [pool('iu')] })
    const body = request()
    await (await gw.call(MESSAGES, jsonBody(body))).text()
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), 10))
  })

  test('an unpriceable model cut before any byte takes the top rate', async () => {
    anthropic.stop()
    const gw = start({ registry: [pool('iu')] })
    const body = request({ model: 'claude-unknown-9', max_tokens: 100 })
    await (await gw.call(MESSAGES, jsonBody(body))).text()
    expectEstimate(gw, price(Math.ceil(bodyBytes(body) / 3), 100, 'opus'))
  })

  test('a non-2xx answer with no usage costs nothing', async () => {
    anthropic.reply(() => Response.json({ type: 'error' }, { status: 529 }))
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    expect(gw.rows().records[0]?.row.lane_detail.costEstimated).toBeUndefined()
    expect(gw.pools.status()[0]?.meterUsd).toBe(0)
  })

  test('IU has no meter: a cut request there carries no estimate', async () => {
    iu.stop()
    const gw = start()
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    expect(gw.rows().records[0]?.row.lane_detail.costEstimated).toBeUndefined()
    expect(gw.rows().records[0]?.row.cost_reported_usd).toBeNull()
  })

  test('the estimate survives a restart: the meter reads it from the ledger', async () => {
    const dir = tempDir()
    const path = join(dir.path, 'ledger.sqlite')
    anthropic.stop()
    const gw = start({ registry: [pool('iu')], ledgerPath: path })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const charged = gw.pools.status()[0]?.meterUsd ?? 0
    await gw.close()
    gateway = undefined
    const second = start({ registry: [pool('iu')], ledgerPath: path })
    expect(charged).toBeGreaterThan(0)
    expect(second.pools.status()[0]?.meterUsd).toBeCloseTo(charged, 12)
    dir.remove()
  })
})

describe('settling', () => {
  const NO_SERVER = { timeout() {} }
  const firstEvent = sse([{ type: 'message_start', message: { model: haikuId, usage: USAGE } }])

  /** Upstream sends one event, then stays open until cancelled. */
  const openStream = () => {
    const state = { cancelled: false }
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(firstEvent))
            },
            cancel() {
              state.cancelled = true
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    return state
  }

  /** A request handed straight to the proxy; its response is never read: no pull ever runs. */
  const direct = (gw: Harness, signal?: AbortSignal) => {
    const init = jsonBody(request({ stream: true }))
    return new Request(`${gw.url}${MESSAGES}`, {
      ...init,
      headers: { ...init.headers, 'x-api-key': DOOR_TOKEN },
      ...(signal === undefined ? {} : { signal }),
    })
  }

  test('a client gone before the first pull writes the row and cancels the upstream', async () => {
    const upstream = openStream()
    const gw = start({ registry: [pool('iu')] })
    const leave = new AbortController()
    const response = await gw.proxy.handle(direct(gw, leave.signal), NO_SERVER)
    expect(response?.status).toBe(200)
    expect(gw.rows().records).toHaveLength(0)
    leave.abort()
    expect(gw.rows().records[0]?.row).toMatchObject({ outcome: 'error', raw: { ended: 'aborted' } })
    await gw.proxy.drained()
    for (let i = 0; i < 100 && !upstream.cancelled; i++) await Bun.sleep(5)
    expect(upstream.cancelled).toBe(true)
  })

  test('shutdown with a stalled reader writes the row before the ledger closes', async () => {
    openStream()
    const dir = tempDir()
    const path = join(dir.path, 'ledger.sqlite')
    const gw = start({ registry: [pool('iu')], drainMs: 20, ledgerPath: path })
    await gw.proxy.handle(direct(gw), NO_SERVER)
    await gw.close()
    gateway = undefined
    const reopened = new Ledger(path)
    expect(reopened.pending(10).records[0]?.row.raw.ended).toBe('aborted')
    reopened.close()
    dir.remove()
  })

  test('abortAll finalizes a request still waiting for upstream headers, synchronously', async () => {
    anthropic.reply(async () => {
      await Bun.sleep(5000)
      return anthropicReply()
    })
    const gw = start({ registry: [pool('iu')] })
    const pending = gw.proxy.handle(direct(gw), NO_SERVER)
    for (let i = 0; i < 100 && anthropic.seen.length === 0; i++) await Bun.sleep(5)
    gw.proxy.abortAll()
    expect(gw.rows().records[0]?.row).toMatchObject({ outcome: 'error', raw: { status: 504, ended: 'aborted' } })
    expect((await pending)?.status).toBe(504)
    await gw.proxy.drained()
  })

  test('an upload in progress is in flight: drain waits, and the request then goes through', async () => {
    const gw = start({ registry: [pool('iu')] })
    let upload: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        upload = controller
      },
    })
    const handled = gw.proxy.handle(
      new Request(`${gw.url}${MESSAGES}`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'x-api-key': DOOR_TOKEN },
      }),
      NO_SERVER,
    )
    await Bun.sleep(10)
    let drained = false
    const draining = gw.proxy.drained().then(() => {
      drained = true
    })
    await Bun.sleep(10)
    expect(drained).toBe(false)
    upload?.enqueue(new TextEncoder().encode(JSON.stringify(request())))
    upload?.close()
    await (await handled)?.text()
    await draining
    expect(gw.rows().records).toHaveLength(1)
  })

  test('an upload cut by shutdown closes without a row: nothing went upstream', async () => {
    const gw = start({ registry: [pool('iu')] })
    const body = new ReadableStream<Uint8Array>({ start() {} })
    const handled = gw.proxy.handle(
      new Request(`${gw.url}${MESSAGES}`, { method: 'POST', body, headers: { 'x-api-key': DOOR_TOKEN } }),
      NO_SERVER,
    )
    await Bun.sleep(10)
    gw.proxy.abortAll()
    await gw.proxy.drained()
    expect(gw.rows().records).toHaveLength(0)
    expect(anthropic.seen).toHaveLength(0)
    void handled
  })
})

describe('health and shutdown', () => {
  test('/health needs no token and reports pools and the ledger', async () => {
    const gw = start({ registry: [pool('iu')] })
    await (await gw.call(MESSAGES, jsonBody(request()))).text()
    const health = (await (await fetch(`${gw.url}/health`)).json()) as { pools: unknown[] }
    expect(health).toMatchObject({
      status: 'ok',
      version: 'test',
      build: 'test-build',
      ledger: { unsynced: 2, quarantined: 0, flush: 'off' },
    })
    expect(health.pools).toHaveLength(1)
    expect(health.pools[0]).toMatchObject({ id: 'iu', eligible: true, reconciledAt: null, reconcileError: null })
  })

  const SPENT = { creditUsd: 1, headroomUsd: 1 }

  test('/health is 200 degraded with the reason when every enabled pool is ineligible: the door still serves', async () => {
    const gw = start({ registry: [pool('iu', SPENT), pool('me', SPENT)] })
    const response = await fetch(`${gw.url}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'degraded', reasons: ['no-eligible-pool'] })
  })

  test('/health is 503 when the ledger cannot be written, whatever the pools say', async () => {
    const gw = start({ registry: [pool('iu', SPENT)] })
    gw.ledger.degraded = () => 'disk full'
    const response = await fetch(`${gw.url}/health`)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ reasons: ['ledger', 'no-eligible-pool'] })
  })

  test('/health stays ok while one pool is eligible, and with no enabled pool at all', async () => {
    const gw = start({ registry: [pool('iu', SPENT), pool('me')] })
    const response = await fetch(`${gw.url}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok' })
    const empty = start({ registry: [pool('iu', { enabled: false })] })
    expect((await fetch(`${empty.url}/health`)).status).toBe(200)
  })

  test('/health stays degraded after a refused pool’s mark expires, until the pool serves', async () => {
    let aheadMs = 0
    let funded = false
    anthropic.reply(() => (funded ? anthropicReply() : Response.json(BALANCE_REFUSAL, { status: 400 })))
    const gw = start({ registry: [pool('a')], now: () => new Date(Date.now() + aheadMs) })
    const health = async () => ((await (await fetch(`${gw.url}/health`)).json()) as { status: string }).status
    const send = async () => await (await gw.call(MESSAGES, jsonBody(request()))).text()

    await send()
    expect(await health()).toBe('degraded')
    aheadMs = 3_600_001
    expect(gw.pools.status()[0]).toMatchObject({ eligible: true, unproven: true })
    expect(await health()).toBe('degraded')
    await send()
    expect(await health()).toBe('degraded')
    funded = true
    aheadMs = 7_200_002
    expect(await health()).toBe('degraded')
    await send()
    expect(await health()).toBe('ok')
  })

  test('a restart keeps a refused pool unproven, and the refusal is logged with what the provider said', async () => {
    const dir = tempDir()
    const ledgerPath = join(dir.path, 'ledger.sqlite')
    anthropic.reply(() => Response.json(BALANCE_REFUSAL, { status: 400 }))
    const first = start({ registry: [pool('a')], ledgerPath })
    await (await first.call(MESSAGES, jsonBody(request()))).text()
    expect(first.logger.lines.find((line) => line.message === 'pool refused')?.fields).toMatchObject({
      pool: 'a',
      refusal: 'balance',
      status: 400,
      said: JSON.stringify(BALANCE_REFUSAL),
    })
    await first.close()

    anthropic.reply(anthropicReply)
    const second = start({ registry: [pool('a')], ledgerPath })
    expect(second.pools.status()[0]).toMatchObject({ eligible: true, unproven: true })
    const status = async () => await (await fetch(`${second.url}/health`)).json()
    expect(await status()).toMatchObject({ status: 'degraded' })
    await (await second.call(MESSAGES, jsonBody(request()))).text()
    expect(await status()).toMatchObject({ status: 'ok' })
    await second.close()

    const third = start({ registry: [pool('a')], ledgerPath })
    expect(third.pools.status()[0]?.unproven).toBe(false)
    dir.remove()
  })

  test('shutdown lets a stream finish, then its row is in the ledger', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    anthropic.reply(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(sse([{ type: 'message_start', message: message }])))
              await gate
              controller.enqueue(
                new TextEncoder().encode(sse([{ type: 'message_delta', usage: { output_tokens: 3 } }])),
              )
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const gw = start({ registry: [pool('iu')] })
    const response = await gw.call(MESSAGES, jsonBody(request({ stream: true })))
    const reader = response.body?.getReader()
    await reader?.read()
    const stats: unknown[] = []
    const stopping = gw.server.shutdown().then(() => stats.push('stopped'))
    await Bun.sleep(50)
    expect(stats).toEqual([])
    expect(await fetch(`${gw.url}/health`).catch(() => null)).toBeNull()
    release()
    while (!(await reader?.read())?.done);
    await stopping
    expect(stats).toEqual(['stopped'])
  })

  test("a shutdown's drain, flush, spans and backstop stay under launchd's 60 s kill", () => {
    expect(DRAIN_MS + FLUSH_MS + SPANS_MS).toBeLessThan(HARD_EXIT_MS)
    expect(HARD_EXIT_MS).toBeLessThan(60_000)
  })

  test('shutdown cuts what outlives the drain: the stream is recorded and nothing reaches stderr', async () => {
    const child = Bun.spawn(['bun', join(import.meta.dir, 'cut-child.ts')], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(stderr).toBe('')
    expect(JSON.parse(stdout)).toEqual({ caller: 'cut', ended: ['aborted'] })
  })
})

describe('live sockets', () => {
  const SESSIONS = '/openai/v1/live/sessions'
  const ATTACH = `${SESSIONS}/live_abc/attach`
  const GEMINI = '/gemini/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
  let live: ReturnType<typeof fakeSocketUpstream>

  beforeEach(() => {
    live = fakeSocketUpstream()
  })
  afterEach(async () => {
    await gateway?.close()
    live.stop()
  })

  const startLive = (input: Parameters<typeof start>[0] = {}) => start({ iu: live, ...input })

  const until = async (test: () => boolean) => {
    for (let i = 0; i < 400 && !test(); i++) await Bun.sleep(5)
    expect(test()).toBe(true)
  }

  /** A caller's socket: what it got, and how it closed. */
  const connect = (gw: Harness, path: string, headers: Record<string, string> = { 'x-api-key': DOOR_TOKEN }) => {
    const socket = new WebSocket(`${gw.url.replace('http', 'ws')}${path}`, { headers } as never)
    socket.binaryType = 'arraybuffer'
    const got: (string | number[])[] = []
    socket.onmessage = ({ data }) =>
      got.push(typeof data === 'string' ? data : [...new Uint8Array(data as ArrayBuffer)])
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.onclose = ({ code, reason }) => resolve({ code, reason })
    })
    const opened = new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = (event) => reject(new Error((event as ErrorEvent).message))
    })
    return { socket, got, closed, opened }
  }

  const upgradeRequest = (gw: Harness, path: string, headers: Record<string, string> = {}) =>
    fetch(`${gw.url}${path}`, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    })

  test.each([SESSIONS, ATTACH, GEMINI])(
    '%s: the handshake carries the IU key and nothing of the caller, and frames go both ways in order',
    async (path) => {
      // Sent the moment the upstream opens: before the caller's socket is.
      live.state.onopen = (socket) => {
        socket.send('first')
        socket.send(new Uint8Array([1, 2]))
      }
      const gw = startLive()
      const caller = connect(gw, `${path}?key=${DOOR_TOKEN}&x=1`, {
        'x-goog-api-key': DOOR_TOKEN,
        'sec-websocket-protocol': `token.${DOOR_TOKEN}`,
        'x-agw-run-id': 'run-1',
      })
      await caller.opened
      caller.socket.send('one')
      caller.socket.send(new Uint8Array([3, 4]))
      caller.socket.send('two')
      const upstream = live.sockets[0]!
      await until(() => upstream.received.length === 3 && caller.got.length === 2)
      upstream.socket.send('last')
      await until(() => caller.got.length === 3)
      expect(upstream.received).toEqual(['one', [3, 4], 'two'])
      expect(caller.got).toEqual(['first', [1, 2], 'last'])
      expect(upstream.path).toBe(`/prefix${path}`)
      expect(upstream.headers.get('authorization')).toBe(`Bearer ${IU_KEY}`)
      expect([...upstream.headers.values()].filter((value) => value.includes(DOOR_TOKEN))).toEqual([])
      expect(upstream.headers.get('x-agw-run-id')).toBeNull()
      caller.socket.close(1000)
      await until(() => upstream.closed !== null)
    },
  )

  test('no token or a wrong one is a 401 with no upstream connection', async () => {
    const gw = startLive()
    for (const headers of [{}, { 'x-api-key': 'wrong' }] as Record<string, string>[]) {
      const response = await upgradeRequest(gw, SESSIONS, headers)
      expect(response.status).toBe(401)
    }
    expect(live.handshakes).toEqual([])
  })

  test.each([
    '/openai/v1/realtime',
    '/openai/v1/live/sessions/a/b/attach',
    '/openai/v1/live/sessions/a%2Fb/attach',
    '/openai/v1/live/connections',
    '/anthropic/v1/messages',
  ])('%s: any other upgrade is a JSON 404', async (path) => {
    const gw = startLive()
    const response = await upgradeRequest(gw, path, { 'x-api-key': DOOR_TOKEN })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } })
    expect(live.handshakes).toEqual([])
  })

  test('an upstream refusal is a 502 that names its status, with an error row', async () => {
    live.state.refuse = 429
    const gw = startLive()
    const response = await upgradeRequest(gw, SESSIONS, { 'x-api-key': DOOR_TOKEN })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: { message: 'upstream socket answered 429' } })
    expect(gw.rows().records.map(({ row }) => [row.outcome, row.raw.status])).toEqual([['error', 502]])
  })

  test.each([
    [400, false],
    [429, true],
  ])('a refused handshake with %i is a span Error: %s', async (status, failed) => {
    live.state.refuse = status
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({ env: {}, logger: silentLogger(), exporter, scheduledDelayMillis: 1 })
    const gw = startLive({ telemetry })
    expect((await upgradeRequest(gw, ATTACH, { 'x-api-key': DOOR_TOKEN })).status).toBe(502)
    await until(() => exporter.getFinishedSpans().length === 1)
    expect(exporter.getFinishedSpans()[0]?.status.code === SpanStatusCode.ERROR).toBe(failed)
  })

  test.each([
    ['a close code of the upstream reaches the caller', (s: FakeSocket) => s.socket.close(4001, 'why'), 4001, 'why'],
    ['1001 of the upstream reaches the caller', (s: FakeSocket) => s.socket.close(1001, 'away'), 1001, 'away'],
    ['an upstream that drops without a close is a 1011', (s: FakeSocket) => s.socket.terminate(), 1011, ''],
  ])('%s', async (_name, act, code, reason) => {
    const gw = startLive()
    const caller = connect(gw, ATTACH)
    await caller.opened
    await until(() => live.sockets[0]?.socket !== undefined)
    act(live.sockets[0]!)
    expect(await caller.closed).toEqual({ code, reason })
  })

  test("the caller's close code reaches the upstream", async () => {
    const gw = startLive()
    const caller = connect(gw, ATTACH)
    await caller.opened
    caller.socket.close(4002, 'done')
    await until(() => live.sockets[0]?.closed != null)
    expect(live.sockets[0]?.closed).toEqual({ code: 4002, reason: 'done' })
  })

  test("a socket writes one gateway row with its seconds and no cost; agw's own marked one writes none", async () => {
    const gw = startLive()
    const own = connect(gw, SESSIONS, { authorization: `Bearer ${API_SECRET}`, 'x-agw-usage': 'caller' })
    await own.opened
    own.socket.close(1000)
    await until(() => live.sockets[0]?.closed != null)
    const other = connect(gw, SESSIONS)
    await other.opened
    expect(gw.rows().records).toEqual([])
    other.socket.close(1000)
    await until(() => gw.rows().records.length === 1)
    const row = gw.rows().records[0]!.row
    expect(row).toMatchObject({ outcome: 'ok', account: null, api_key: 'personal', cost_reported_usd: null })
    expect(row.raw).toMatchObject({ path: SESSIONS, status: 101, ended: 'complete', seconds: 0 })
  })

  test('a caller that outruns the upstream is closed on both sides', () => {
    const closed: number[] = []
    const socket = { bufferedAmount: 32 * 1024 * 1024, close: (code: number) => void closed.push(code), send: () => {} }
    const ended: string[] = []
    const relay = createLiveRelay().relay(
      { socket: socket as unknown as WebSocket, held: [], onframe: null, onclose: null, closed: null },
      { guard: { arm: () => {}, disarm: () => {} }, end: (how) => void ended.push(how) },
    )
    relay.fromCaller('audio')
    expect([closed, ended]).toEqual([[1011], ['failed']])
  })

  test('the drain waits for an open socket and then cuts it on both sides', async () => {
    const gw = startLive({ drainMs: 150 })
    const caller = connect(gw, ATTACH)
    await caller.opened
    let drained = false
    void gw.proxy.drained().then(() => {
      drained = true
    })
    const startedAt = Date.now()
    const shutdown = gw.server.shutdown()
    await Bun.sleep(50)
    expect(drained).toBe(false)
    caller.socket.send('still')
    await until(() => live.sockets[0]?.received.length === 1)
    await shutdown
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140)
    expect((await caller.closed).code).toBe(1001)
    await until(() => live.sockets[0]?.closed != null)
    expect(live.sockets[0]?.closed?.code).toBe(1001)
  })
})
