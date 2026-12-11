import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { processTracing } from '@agent-workflows/host'
import { admissionSpanId, traceIdForRun } from '@agent-workflows/middleware'
import { defineWorkflow, type StepScope } from '@agent-workflows/runtime'
import { join } from 'node:path'
import { Glob } from 'bun'
import { freshSchema, testRuntime, until } from '@agent-workflows/testing/pg'
import { testPlatform } from '@agent-workflows/testing/platform'
import { SpanStatusCode } from '@opentelemetry/api'
import { z } from 'zod'
import { awaitPrediction, installTracing, type PredictionPoll, runProcess, stepsTraced } from '../src/run/index.ts'
import { createAudioScope } from '../src/scope.ts'
import { instantClock, recordingUsage, testConfig } from './support.ts'

// The runner's spans on agw's own tracer provider (src/run/telemetry.ts), read back from the in-memory exporter.

const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'

const db = freshSchema('run_spans')
const platform = testPlatform(db.schema)
const tracing = processTracing(platform.telemetry)
const uninstall = installTracing(tracing)

const poll = (scope: StepScope, ask: PredictionPoll<string>['ask']) =>
  awaitPrediction(
    createAudioScope(
      { config: testConfig('http://audio.invalid'), usage: recordingUsage(), clock: instantClock },
      { requestId: scope.key, caller: 'test', signal: scope.signal },
    ),
    'p1',
    { ask, cancel: async () => {}, timedOut: () => new Error('timed out'), billed: (error) => error },
  )

const workflow = defineWorkflow({
  id: 'test.run-spans',
  version: '1',
  input: z.object({}),
  output: z.object({ answer: z.string(), refused: z.string() }),
  run: stepsTraced(async (ctx) =>
    ctx.step('work', async (scope) => {
      await runProcess(['sh', '-c', 'exit 3'], { inputBytes: 0 })
      const answer = await poll(scope, async () => 'done')
      const refused = await poll(scope, async () => {
        throw new Error(`vendor said no to ${SECRET}`)
      }).catch((error: unknown) => (error instanceof Error ? error.message : 'not an error'))
      return { answer, refused }
    }),
  ),
})

const runtime = testRuntime({ schema: db.schema, workflows: [workflow], middleware: platform.middleware })
let runId = ''

beforeAll(async () => {
  await runtime.open()
  ;({ runId } = await runtime.start(workflow, {}, { purpose: 'build' }))
  await until(() => platform.spans.getFinishedSpans().some((span) => span.name.startsWith('agw.run ')), 'the run span')
  await platform.telemetry.flush()
})

afterAll(async () => {
  uninstall()
  await runtime.close()
  await platform.close()
  await db.drop()
})

const named = (name: string) => platform.spans.getFinishedSpans().filter((span) => span.name === name)

describe('the audio step runner spans', () => {
  test('audio.ffmpeg and audio.replicate.poll are children of the step span, with the run id', () => {
    const [step] = named('agw.step work')
    expect(step?.attributes['agw.step.status']).toBe('done')
    for (const name of ['audio.ffmpeg', 'audio.replicate.poll']) {
      const [span] = named(name)
      expect(span?.parentSpanContext?.spanId).toBe(step?.spanContext().spanId as string)
      expect(span?.spanContext().traceId).toBe(step?.spanContext().traceId as string)
      expect(span?.attributes).toMatchObject({ 'agw.run.id': runId, 'agw.step.id': 'work' })
    }
    expect(named('audio.ffmpeg')[0]?.attributes).toMatchObject({
      'process.executable.name': 'sh',
      'process.exit.code': 3,
    })
  })

  // A door request's handler can start ffmpeg before its run's step is open.
  test('with no step span open, the parent is the run admission span', () => {
    const run = { runId: 'not-started', rootId: 'not-started', step: 'request' }
    const traceId = traceIdForRun({ rootId: run.rootId, traceparent: null })
    expect(tracing.parentOf(run)).toBe(`00-${traceId}-${admissionSpanId(run.runId)}-01`)
  })

  test('a failed poll is an error span that exports no secret', () => {
    const failed = named('audio.replicate.poll')[1]
    expect(failed?.status.code).toBe(SpanStatusCode.ERROR)
    expect(failed?.attributes['error.type']).toBe('PredictionBilled')
    const exported = JSON.stringify([failed?.status, failed?.events, failed?.attributes])
    expect(exported).toContain('vendor said no')
    expect(exported).not.toContain(SECRET)
  })
})

// A step body that starts ffmpeg or the poll carries its step only inside `stepsTraced`: without it the spans have no
// parent and no run id, and every test with a fake media port still passes.
test('every audio workflow that reaches ffmpeg or the poll wraps its run in stepsTraced', async () => {
  const root = join(import.meta.dir, '../src/workflows')
  const reaches = /\b(createAudioScope|ffmpegMedia|createSpeechHandler|cutClip)\b|from '\.\/mux\.ts'/
  const unwrapped: string[] = []
  let found = 0
  for (const path of new Glob('*/{index,unit}.ts').scanSync({ cwd: root })) {
    const source = await Bun.file(join(root, path)).text()
    if (!source.includes('defineWorkflow(') || !reaches.test(source)) continue
    found++
    if (!source.includes('stepsTraced(')) unwrapped.push(path)
  }
  expect(unwrapped).toEqual([])
  expect(found).toBe(5)
})
