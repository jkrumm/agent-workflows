// The audio process booted for real, its spans read off the wire: the tracing the host hands the process, its install, the
// door's `inStep` and the parent the process names (run-spans.test.ts covers the runner itself, in memory).
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freshSchema, inspector, PG_URL, until } from '@agent-workflows/testing/pg'
import { runProcess } from '../src/run/index.ts'
import { bootAudio, loadAudioProcessConfig } from '../src/process/index.ts'
import { testConfig } from './support.ts'

const SECRET = 'test-secret-0123456789abcdef-0123456789'
const db = freshSchema('audio_spans')
const sql = inspector(db.schema)
const stateDir = mkdtempSync(join(tmpdir(), 'agw-audio-spans-'))

const posts: Uint8Array[] = []
const collector = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname === '/v1/traces') posts.push(await request.bytes())
    return new Response(null)
  },
})
const endpoint = `http://127.0.0.1:${collector.port}`
const before = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
// The default exporter reads the process env; the boot's own switch reads the env it is given.
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint

afterAll(async () => {
  if (before === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = before
  await collector.stop(true)
  await sql.close()
  await db.drop()
  rmSync(stateDir, { recursive: true, force: true })
})

/** The length-delimited fields of one protobuf message; the other wire types are skipped. */
function fields(bytes: Uint8Array): [number, Uint8Array][] {
  let at = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++] ?? 0
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
  }
  const found: [number, Uint8Array][] = []
  while (at < bytes.length) {
    const key = varint()
    const wire = key % 8
    if (wire === 0) varint()
    else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else {
      const length = varint()
      found.push([Math.floor(key / 8), bytes.subarray(at, at + length)])
      at += length
    }
  }
  return found
}

const field = (bytes: Uint8Array, number: number) =>
  fields(bytes)
    .filter(([n]) => n === number)
    .map(([, v]) => v)

/** OTLP `ExportTraceServiceRequest` → its spans: resource_spans(1) → scope_spans(2) → spans(2). */
const spansOf = (body: Uint8Array) =>
  field(body, 1)
    .flatMap((resource) => field(resource, 2))
    .flatMap((scope) => field(scope, 2))
    .map((span) => ({
      id: Buffer.from(field(span, 2)[0] ?? []).toString('hex'),
      parent: Buffer.from(field(span, 4)[0] ?? []).toString('hex'),
      name: new TextDecoder().decode(field(span, 5)[0]),
      text: new TextDecoder().decode(span),
    }))

test('a door request exports audio.ffmpeg under its run step', async () => {
  const running = await bootAudio(
    {
      audio: { config: testConfig('https://gateway.example.com'), env: {} },
      config: loadAudioProcessConfig({
        HOME: tmpdir(),
        AGW_API_SECRET: SECRET,
        AGW_MACHINE: 'test-machine',
        AGW_PG_URL: PG_URL,
        AGW_PG_SCHEMA: db.schema,
        AGW_AUDIO_PORT: '0',
        AGW_AUDIO_STATE_DIR: stateDir,
        AGW_VERSION: 'test-sha',
      }),
      tokens: new Map(),
      handlers: {
        speech: (deps) => async (req) => {
          const runId = deps.attribution(req)?.runId as string
          // The record starts beside the handler: the step's span is open once its row is there.
          await until(() => sql.step(runId, 'request'), 'the request step')
          await runProcess(['sh', '-c', 'exit 0'], { inputBytes: 0 })
          return new Response(new Uint8Array([1]))
        },
        transcriptions: () => async () => Response.json({ text: '' }),
      },
      summaryGraceMs: 20,
    },
    { env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } },
  )
  let runId = ''
  try {
    const response = await fetch(`http://127.0.0.1:${running.port}/v1/audio/speech`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
      body: '{}',
    })
    await response.arrayBuffer()
    runId = response.headers.get('agw-run-id') as string
    await until(async () => (await sql.run(runId))?.status === 'done', `run ${runId} done`)
  } finally {
    await running.shutdown()
  }

  const spans = posts.flatMap(spansOf)
  const step = spans.find((span) => span.name === 'agw.step request')
  const ffmpeg = spans.find((span) => span.name === 'audio.ffmpeg')
  expect(step).toBeDefined()
  expect(ffmpeg?.parent).toBe(step?.id as string)
  expect(ffmpeg?.text).toContain(runId)
})
