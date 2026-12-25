import { Telemetry } from '@agent-workflows/middleware'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { SpanStatusCode } from '@opentelemetry/api'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { captureLogger, startTestHost, type TestHost } from './support.ts'

const exporter = new InMemorySpanExporter()
const logger = captureLogger()
const telemetry = new Telemetry({ logger, exporter, scheduledDelayMillis: 10 })

let t: TestHost
beforeAll(async () => {
  t = await startTestHost({
    prefix: 'srvspan',
    serverSpan: (input) => telemetry.serverSpan(input),
    web: {
      env: {},
      resolve: async () => ['93.184.216.34'],
      fetch: async () => new Response('gone', { status: 404 }),
      retry: { backoffMs: 0 },
      warn: () => {},
    },
  })
})
afterAll(async () => {
  await t.close()
  await telemetry.provider.shutdown()
})

async function spanOf(path: string, body: unknown) {
  exporter.reset()
  const response = await t.call(path, { body })
  await telemetry.flush()
  const [span] = exporter.getFinishedSpans()
  return { status: response.status, span: span! }
}

test('a read of a gone page answers 502 and its server span is no error', async () => {
  const { status, span } = await spanOf('/web/read', { url: 'https://example.com/gone' })
  expect(status).toBe(502)
  expect(span.attributes['http.response.status_code']).toBe(502)
  expect(span.status.code).toBe(SpanStatusCode.UNSET)
  expect(span.attributes['error.type']).toBeUndefined()
})

test('any other failed run keeps the error status and error.type', async () => {
  t.iu.on('messages', () => new Response('nope', { status: 500 }))
  t.iu.on('chat', () => new Response('nope', { status: 500 }))
  const { status, span } = await spanOf('/llm/title', { text: 'x' })
  expect(status).toBe(502)
  expect(span.status.code).toBe(SpanStatusCode.ERROR)
  expect(span.attributes['error.type']).toBe('502')
})

test('request failed names the method and the route template', async () => {
  const log = captureLogger()
  const broken = await startTestHost({
    prefix: 'srvlog',
    logger: log,
    wrapStore: (store) => ({
      ...store,
      get: async () => {
        throw new Error('store gone')
      },
    }),
  })
  try {
    expect((await broken.call('/runs/abc')).status).toBe(500)
    expect(log.lines.find((l) => l.message === 'request failed')?.meta).toMatchObject({
      method: 'GET',
      route: '/runs/{runId}',
    })
  } finally {
    await broken.close()
  }
})
