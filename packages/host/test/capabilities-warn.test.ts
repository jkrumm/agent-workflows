import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { BrowserFailure, createRegistry, gatewayTransports } from '@agent-workflows/capabilities'
import { createLogShipper } from '@agent-workflows/middleware'
import { resolveRoute } from '@agent-workflows/routes'
import { type FakeGateway, sse, startFakeGateway } from '@agent-workflows/testing/gateway'
import { hostCapabilities } from '../src/capabilities.ts'

type Exporter = NonNullable<Parameters<typeof createLogShipper>[0]['exporter']>

let iu: FakeGateway
let records: Parameters<Exporter['export']>[0]

const exporter: Exporter = {
  export: (logs, done) => {
    records.push(...logs)
    done({ code: 0 })
  },
  shutdown: async () => {},
  forceFlush: async () => {},
}

beforeEach(() => {
  iu = startFakeGateway()
  records = []
})
afterEach(() => iu.stop())

/** The host's capabilities on its shipped logger, and what reached the exporter once it closed. */
async function shipped(run: (registry: ReturnType<typeof build>) => Promise<unknown>) {
  const shipper = createLogShipper({ env: {}, serviceName: 'agw', version: 'test', exporter })
  await run(build(shipper.wrap({ warn: () => {}, error: () => {} })))
  await shipper.shutdown()
  return records.map((record) => ({ body: record.body, attributes: record.attributes }))
}

const build = (logger: Parameters<typeof hostCapabilities>[0]) =>
  createRegistry(
    hostCapabilities(logger, {
      transports: gatewayTransports({
        env: { AGW_API_SECRET: 'test-key', AGW_GATEWAY_URL: iu.url },
        backoffMs: 0,
      }),
      web: {
        env: {},
        retry: { backoffMs: 0 },
        resolve: async () => ['93.184.216.34'],
        fetch: async () => new Response('', { status: 403 }),
        browser: async () => {
          throw new BrowserFailure(
            'the browser is unreachable: https://user:pw@example.com/private/o\'brien?q=1&t="<x>y" down',
          )
        },
      },
    }),
  )

describe('hostCapabilities', () => {
  test('a balance fallback reaches the shipped logger', async () => {
    const { model } = resolveRoute('cheap.title', {})
    iu.on('messages', () => new Response('{"error":"payment required"}', { status: 402 }))
    iu.on('chat', (request) =>
      sse([
        { model: request.body.model, choices: [{ delta: { content: 'A title' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]),
    )
    const out = await shipped((registry) => registry.call('llm.title', { text: 'x' }, { addUsage: () => {} }))
    expect(out).toEqual([
      {
        body: 'provider balance exhausted; falling back',
        attributes: expect.objectContaining({ route: 'cheap.title', from: model }),
      },
    ])
  })

  test('a failed browser fallback reaches it, with the origin of a URL only', async () => {
    const out = await shipped((registry) =>
      registry.call('web.fetch', { url: 'https://example.com/walled' }, { addUsage: () => {} }).catch(() => {}),
    )
    expect(out.map((r) => r.body)).toContain(
      'web.fetch: the browser fallback failed: the browser is unreachable: https://example.com down',
    )
  })
})
