import { afterAll, describe, expect, test } from 'bun:test'
import { createCapabilities, createRegistry, gatewayTransports } from '@agent-workflows/capabilities'
import { defineWorkflow } from '@agent-workflows/runtime'
import { messageResponse, startFakeGateway } from '@agent-workflows/testing/gateway'
import { freshSchema, testRuntime } from '@agent-workflows/testing/pg'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { z } from 'zod'
import { Telemetry } from '../src/index.ts'
import { captureLogger } from './support.ts'

const db = freshSchema('step_traceparent')
const gateway = startFakeGateway({
  messages: () => messageResponse('A title', { input_tokens: 10, output_tokens: 2 }),
})
afterAll(async () => {
  gateway.stop()
  await db.drop()
})

const registry = createRegistry(
  createCapabilities({
    transports: gatewayTransports({ env: { AGW_API_SECRET: 'agw-token', AGW_GATEWAY_URL: gateway.url } }),
    env: {},
  }),
)

const workflow = defineWorkflow({
  id: 'attr.span',
  version: 'v1',
  input: z.object({}),
  output: z.object({ title: z.string() }),
  run: (ctx) => ctx.step('title', (scope) => registry.call('llm.title', { text: 'a sentence' }, scope)),
})

const CALLER = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'

describe('a model call in a step carries the step span as its parent', () => {
  for (const [name, traceparent] of [
    ['with a caller trace', CALLER],
    ['with no caller trace', undefined],
  ] as const) {
    test(name, async () => {
      gateway.requests.length = 0
      const spans = new InMemorySpanExporter()
      const telemetry = new Telemetry({ logger: captureLogger(), exporter: spans, scheduledDelayMillis: 10 })
      const rt = testRuntime({
        schema: db.schema,
        workflows: [workflow],
        middleware: [telemetry.middleware()],
        stepTraceparent: (runId, stepId) => telemetry.traceparent(runId, stepId) ?? undefined,
      })
      await rt.open()
      try {
        const { runId } = await rt.start(workflow, {}, { purpose: 'prod', ...(traceparent ? { traceparent } : {}) })
        expect((await rt.wait(runId)).status).toBe('done')
        await telemetry.flush()
        const finished = spans.getFinishedSpans()
        const step = finished.find((s) => s.name === 'agw.step title')?.spanContext()
        const run = finished.find((s) => s.name === 'agw.run attr.span')?.spanContext()
        expect(step).toBeDefined()
        const header = new Headers(gateway.requests[0]?.headers).get('traceparent')
        expect(header).toBe(`00-${step?.traceId}-${step?.spanId}-01`)
        expect(step?.traceId).toBe(run?.traceId ?? '')
        if (traceparent) expect(step?.traceId).toBe(traceparent.split('-')[1] ?? '')
      } finally {
        await rt.close()
        await telemetry.shutdown()
      }
    })
  }
})
