import { describe, expect, test } from 'bun:test'
import type { RunPreArgs, StepUsage } from '@agent-workflows/runtime'
import { diag, SpanKind, SpanStatusCode } from '@opentelemetry/api'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { redactForSpan, Telemetry } from '../src/index.ts'
import { captureLogger } from './support.ts'

const usage: StepUsage = {
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  cost: null,
  toolCalls: 0,
  unpricedCalls: 0,
  byModel: {},
}

function run(runId: string): RunPreArgs {
  return {
    runId,
    workflowId: 't.wf',
    version: 'v1',
    purpose: 'build',
    parentId: null,
    rootId: runId,
    input: {},
    traceparent: null,
    resume: false,
  }
}

function telemetry() {
  const spans = new InMemorySpanExporter()
  const logger = captureLogger()
  const t = new Telemetry({ logger, exporter: spans, scheduledDelayMillis: 10 })
  return { t, mw: t.middleware(), spans, logger }
}

const step = (runId: string, stepId: string) => ({
  runId,
  workflowId: 't.wf',
  version: 'v1',
  stepId,
  kind: 'agent' as const,
  attempt: 1,
  startedAt: new Date(),
})

describe('telemetry', () => {
  test('steps the runtime ended without stepPost end with their run: cancelled or error, never suspended', async () => {
    const { t, mw, spans } = telemetry()
    for (const [id, status] of [
      ['r-cancel', 'cancelled'],
      ['r-fail', 'failed'],
    ] as const) {
      await mw.runPre?.(run(id))
      await mw.stepPre?.({ ...step(id, 'ask'), status: 'running', replay: false })
      const { resume: _, ...info } = run(id)
      await mw.runPost?.({ ...info, status, output: null, error: null, startedAt: new Date(), finishedAt: new Date() })
    }
    await t.flush()
    const asks = spans.getFinishedSpans().filter((s) => s.name === 'agw.step ask')
    expect(asks).toHaveLength(2)
    const byRun = Object.fromEntries(asks.map((s) => [s.attributes['agw.run.id'], s]))
    expect(byRun['r-cancel']?.attributes['agw.step.status']).toBe('cancelled')
    expect(byRun['r-fail']?.attributes['agw.step.status']).toBe('error')
    expect(byRun['r-fail']?.status.code).toBe(2)
    expect(byRun['r-fail']?.attributes['error.type']).toBe('step_without_post')
    expect(asks.every((s) => s.attributes['agw.suspended'] === undefined)).toBe(true)
    // Nothing left open: a shutdown suspends no step.
    await t.shutdown()
    expect(spans.getFinishedSpans().some((s) => s.attributes['agw.suspended'])).toBe(false)
  })

  test('a failure annotated as the answer keeps its kind and is no error span, on the step and the run', async () => {
    const { t, mw, spans } = telemetry()
    const error = { kind: 'step_failed' as const, message: 'web.fetch: HTTP 404' }
    await mw.runPre?.(run('r-answer'))
    await mw.stepPre?.({ ...step('r-answer', 'call'), status: 'running', replay: false })
    t.annotateRun('r-answer', { 'agw.error.answer': true })
    const { resume: _, ...info } = run('r-answer')
    await mw.stepPost?.({
      ...step('r-answer', 'call'),
      status: 'failed',
      output: null,
      error,
      handle: null,
      usage,
      finishedAt: new Date(),
    })
    await mw.runPost?.({
      ...info,
      status: 'failed',
      output: null,
      error,
      startedAt: new Date(),
      finishedAt: new Date(),
    })
    await t.flush()
    const ended = spans.getFinishedSpans()
    expect(ended.map((s) => s.name).sort()).toEqual(['agw.run t.wf', 'agw.step call'])
    for (const span of ended) {
      expect(span.status.code).toBe(0)
      expect(span.attributes['error.type']).toBeUndefined()
      expect(span.attributes['agw.error.answer']).toBe(true)
      expect(span.attributes['agw.error.kind']).toBe('step_failed')
    }
    await t.shutdown()
  })

  test('a failed run span carries error.type, the class the error-class standing query reads', async () => {
    const { t, mw, spans } = telemetry()
    await mw.runPre?.(run('r-kind'))
    const { resume: _, ...info } = run('r-kind')
    await mw.runPost?.({
      ...info,
      status: 'failed',
      output: null,
      error: { kind: 'invalid_output', message: 'bad json' },
      startedAt: new Date(),
      finishedAt: new Date(),
    })
    await t.flush()
    const runSpan = spans.getFinishedSpans().find((s) => s.name === 'agw.run t.wf')
    expect(runSpan?.status.code).toBe(2)
    expect(runSpan?.attributes['error.type']).toBe('invalid_output')
    await t.shutdown()
  })

  test('opencode.session.id comes from the step handle; error text is redacted and capped', async () => {
    const { t, mw, spans } = telemetry()
    await mw.runPre?.(run('r1'))
    await mw.stepPre?.({ ...step('r1', 'ask'), status: 'running', replay: false })
    await mw.toolPre?.({ runId: 'r1', stepId: 'ask', callId: 'c1', tool: 'curl', error: 'auth Bearer abc.def-123' })
    await mw.stepPost?.({
      ...step('r1', 'ask'),
      status: 'failed',
      finishedAt: new Date(),
      usage,
      handle: { sessionId: 'ses_42' },
      output: null,
      error: { kind: 'error', message: `call failed: key=supersecret sk-abcdef123456 ${'x'.repeat(1000)}` },
    })
    await t.flush()
    const ask = spans.getFinishedSpans().find((s) => s.name === 'agw.step ask')
    expect(ask?.attributes['opencode.session.id']).toBe('ses_42')
    expect(ask?.attributes['error.type']).toBe('error')
    const message = String(ask?.attributes['agw.error.message'])
    expect(message).toStartWith('call failed: key=[redacted] sk-[redacted] ')
    expect(message.length).toBeLessThanOrEqual(501)
    expect(String(ask?.events[0]?.attributes?.['agw.tool.error'])).toBe('auth Bearer [redacted]')
    await t.shutdown()
  })

  test('flush waits for an export the batch timer already started, and reports no loss', async () => {
    const started = Promise.withResolvers<void>()
    const exported: string[] = []
    const logger = captureLogger()
    const t = new Telemetry({
      logger,
      scheduledDelayMillis: 10,
      exporter: {
        export(spans, done) {
          started.resolve()
          setTimeout(() => {
            exported.push(...spans.map((s) => s.name))
            done({ code: 0 })
          }, 50)
        },
        shutdown: () => Promise.resolve(),
      },
    })
    const mw = t.middleware()
    await mw.runPre?.(run('r-slow'))
    const { resume: _, ...info } = run('r-slow')
    const at = new Date()
    await mw.runPost?.({ ...info, status: 'done', output: null, error: null, startedAt: at, finishedAt: at })
    await started.promise
    expect(await t.flush()).toBe(true)
    expect(exported).toEqual(['agw.run t.wf'])
    expect(logger.lines).toEqual([])
    await t.shutdown()
  })

  test('a stopped exporter target holds no run: the runs end at once, and the loss is logged, never silent', async () => {
    const logger = captureLogger()
    const t = new Telemetry({
      logger,
      scheduledDelayMillis: 10,
      flushTimeoutMs: 1000,
      exporter: new OTLPTraceExporter({ url: 'http://127.0.0.1:9/v1/traces', timeoutMillis: 500 }),
    })
    const mw = t.middleware()
    const began = performance.now()
    for (let i = 0; i < 20; i++) {
      const runId = `r-dead-${i}`
      await mw.runPre?.(run(runId))
      const { resume: _, ...info } = run(runId)
      const at = new Date()
      await mw.runPost?.({ ...info, status: 'done', output: null, error: null, startedAt: at, finishedAt: at })
    }
    expect(performance.now() - began).toBeLessThan(250)
    await t.flush()
    expect(logger.lines.some((line) => line.message.includes('span export failed'))).toBe(true)
    await t.shutdown()
  })

  test('serverSpan is a child of the caller span, else a root; only a status from 500 makes it an error', async () => {
    const { t, spans } = telemetry()
    const traceId = 'a'.repeat(32)
    const spanId = 'b'.repeat(16)
    const measured = t.serverSpan({ method: 'POST', route: '/llm/title', traceparent: `00-${traceId}-${spanId}-01` })
    measured.setAttributes({ 'agw.review.commits': 2 })
    measured.end(200)
    t.serverSpan({ method: 'GET', route: '/runs/{runId}', traceparent: null }).end(404)
    t.serverSpan({ method: 'GET', route: 'unmatched', traceparent: 'garbage' }).end(500)
    await t.flush()
    const [child, root, failed] = spans.getFinishedSpans()
    expect(child?.name).toBe('POST /llm/title')
    expect(child?.kind).toBe(SpanKind.SERVER)
    expect(child?.spanContext().traceId).toBe(traceId)
    expect(child?.parentSpanContext?.spanId).toBe(spanId)
    expect(child?.attributes).toEqual({
      'http.request.method': 'POST',
      'http.route': '/llm/title',
      'http.response.status_code': 200,
      'agw.review.commits': 2,
    })
    expect(root?.parentSpanContext).toBeUndefined()
    expect(root?.spanContext().traceId).not.toBe(traceId)
    expect(root?.status.code).toBe(SpanStatusCode.UNSET)
    expect(failed?.parentSpanContext).toBeUndefined()
    expect(failed?.status.code).toBe(SpanStatusCode.ERROR)
    expect(failed?.attributes['error.type']).toBe('500')
    await t.shutdown()
  })

  test('redactForSpan', () => {
    expect(redactForSpan('Authorization: Bearer eyJhbGciOi.x_y')).toBe('Authorization: Bearer [redacted]')
    expect(redactForSpan('https://x.example.com/?api_key=abc&token=def&q=1')).toBe(
      'https://x.example.com/?api_key=[redacted]&token=[redacted]&q=1',
    )
    expect(redactForSpan('plain failure')).toBe('plain failure')
    expect(redactForSpan('env: IU_API_KEY=abc123 ARGO_API_SECRET=s3cr3t GITHUB_TOKEN=ghp_xyz OK=1')).toBe(
      'env: IU_API_KEY=[redacted] ARGO_API_SECRET=[redacted] GITHUB_TOKEN=[redacted] OK=1',
    )
    expect(redactForSpan('{"token": "abc", "api_key":"k\\"q", "authorization": "Bearer x", "model": "m"}')).toBe(
      '{"token": "[redacted]", "api_key":"[redacted]", "authorization": "[redacted]", "model": "m"}',
    )
  })

  test('OTel diagnostics go to the live instance, never a stale first one', async () => {
    const first = telemetry()
    diag.warn('to first')
    await first.t.shutdown()
    const second = telemetry()
    diag.warn('to second')
    expect(first.logger.lines.map((l) => l.message)).toEqual(['telemetry: to first'])
    expect(second.logger.lines.map((l) => l.message)).toEqual(['telemetry: to second'])
    await second.t.shutdown()
    diag.warn('to nobody')
    expect(second.logger.lines).toHaveLength(1)
  })
})
