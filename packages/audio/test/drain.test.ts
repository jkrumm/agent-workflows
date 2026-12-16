// A deploy's SIGTERM on the real audio process (`src/main.ts`) with a door request in flight: the request is answered in
// full and its run ends `done`, a request sent meanwhile reads a retryable 503, and the process then exits 0.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeGateway } from '@agent-workflows/testing/gateway'
import { freshSchema, inspector, PG_URL, until } from '@agent-workflows/testing/pg'

const MAIN = new URL('../src/main.ts', import.meta.url).pathname
const SECRET = 'test-secret-0123456789abcdef-0123456789'
const HERMES = 'hermes-token-0123456789abcdef-0123456789'
/** Long enough that the SIGTERM and the second request land well inside it. */
const UPSTREAM_MS = 3000

const dir = mkdtempSync(join(tmpdir(), 'agw-audio-drain-'))
const tokensFile = join(dir, 'door-tokens')
writeFileSync(tokensFile, `hermes=${HERMES}\n`, { mode: 0o600 })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const transcription = (port: number) => {
  const form = new FormData()
  form.append('file', new File([new Uint8Array(64)], 'meeting.wav', { type: 'audio/wav' }))
  return fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${HERMES}` },
    body: form,
  })
}

async function listening(child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): Promise<number> {
  let text = ''
  for await (const chunk of child.stdout) {
    text += new TextDecoder().decode(chunk)
    const port = /listening on 127\.0\.0\.1:(\d+)/.exec(text)?.[1]
    if (port) return Number(port)
  }
  throw new Error(`the audio process did not start: ${await new Response(child.stderr).text()}`)
}

describe('the audio process on SIGTERM', () => {
  test('a door request in flight is answered in full and recorded; a new one gets a retryable 503', async () => {
    const db = freshSchema('drain')
    const sql = inspector(db.schema)
    let asked = false
    const gateway = startFakeGateway({
      transcriptions: async () => {
        asked = true
        await Bun.sleep(UPSTREAM_MS)
        return Response.json({ text: 'das ganze meeting' })
      },
    })
    const child = Bun.spawn([process.execPath, MAIN], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: dir,
        AGW_API_SECRET: SECRET,
        AGW_MACHINE: 'test-machine',
        AGW_PG_URL: PG_URL,
        AGW_PG_SCHEMA: db.schema,
        AGW_AUDIO_PORT: '0',
        AGW_AUDIO_STATE_DIR: dir,
        AGW_DOOR_CALLERS_FILE: tokensFile,
        AGW_GATEWAY_URL: gateway.url,
        AGW_VERSION: 'test-sha',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const port = await listening(child)
      const inFlight = transcription(port)
      await until(async () => (asked ? true : undefined), 'the upstream call')
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
      expect(health).toEqual({ status: 'ok', version: 'test-sha', inFlight: 1 })

      child.kill('SIGTERM')
      await until(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        return res.status === 503 ? true : undefined
      }, 'the shutdown')
      const refused = await transcription(port)
      expect(refused.status).toBe(503)
      expect(refused.headers.get('retry-after')).toBe('5')

      const answered = await inFlight
      expect(answered.status).toBe(200)
      expect(await answered.json()).toMatchObject({ text: 'das ganze meeting' })
      expect(await child.exited).toBe(0)
      const run = await sql.run(answered.headers.get('agw-run-id') ?? '')
      expect(run?.status).toBe('done')
    } finally {
      child.kill('SIGKILL')
      gateway.stop()
      await sql.close()
      await db.drop()
    }
  }, 60_000)
})
