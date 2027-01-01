// The host booted with the doors and a stand-in for `video.summary`: the YouTube door's auth, its answers and the one
// run per request.
import { tmpdir } from 'node:os'
import { CapabilityCallError } from '@agent-workflows/capabilities'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { boot, type RunningHost } from '../src/boot.ts'
import { loadConfig } from '../src/config.ts'
import type { VideoSummary } from '../src/youtube-door.ts'
import { freshSchema, inspector, PG_URL, SECRET, until } from './support.ts'

const TOKEN = 'youtube-token-0123456789abcdef-012345678'
const PATH = '/door/youtube/summary'
const URL_OF_VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const SUMMARY = {
  videoId: 'dQw4w9WgXcQ',
  title: 'T',
  tldr: 'Short.',
  points: [{ emoji: '💡', heading: 'H', text: 'P', seconds: 5 }],
  truncated: false,
}

const db = freshSchema('ytdoor')
const sql = inspector(db.schema)

let videoSummary: VideoSummary = async () => SUMMARY
let host: RunningHost
let base = ''
const seams = { headersByMs: 5_000 }

const config = loadConfig({
  AGW_API_SECRET: SECRET,
  AGW_MACHINE: 'test-machine',
  AGW_PG_URL: PG_URL,
  AGW_PG_SCHEMA: db.schema,
  AGW_PORT: '0',
  HOME: tmpdir(),
})

const started = (async () => {
  host = await boot(config, {
    door: {
      tokens: new Map([['youtube-extension', TOKEN]]),
      youtube: {
        videoSummary: (input, context) => videoSummary(input, context),
        get headersByMs() {
          return seams.headersByMs
        },
      },
    },
  })
  base = `http://127.0.0.1:${host.port}`
})()

afterAll(async () => {
  await started.catch(() => undefined)
  await host?.shutdown()
  await sql.close()
  await db.drop()
})

beforeEach(async () => {
  await started
  videoSummary = async () => SUMMARY
})

const post = (body: unknown = { url: URL_OF_VIDEO }, token = TOKEN, path = PATH) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const noCaptions: VideoSummary = async () => {
  throw new CapabilityCallError('NOT_FOUND', 404, 'video.summary: this video has no captions', true)
}

describe('the YouTube door', () => {
  test('refuses a missing or wrong token, another path and another method', async () => {
    expect((await fetch(`${base}${PATH}`, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await post({}, 'wrong-token-0123456789abcdef-0123456789')).status).toBe(401)
    expect((await post({}, TOKEN, '/door/youtube/other')).status).toBe(404)
    expect((await fetch(`${base}${PATH}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405)
    expect((await post({ nope: 1 })).status).toBe(400)
  })

  test('answers the summary from one run that carries the caller', async () => {
    const response = await post()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(SUMMARY)
    const runId = response.headers.get('agw-run-id') as string
    const run = await until(async () => {
      const found = await sql.run(runId)
      return found?.status === 'done' ? found : undefined
    }, 'run done')
    expect(run).toMatchObject({ workflow: 'door.youtube.summary', caller: 'youtube-extension' })
  })

  test('a video without captions is its own named error', async () => {
    videoSummary = noCaptions
    const response = await post()
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { type: 'no_captions' } })
  })

  test('a slow run sends headers first and the result, or the error, in the body', async () => {
    seams.headersByMs = 10
    try {
      for (const slow of [
        { run: async () => SUMMARY, body: SUMMARY },
        { run: noCaptions, body: { error: { type: 'no_captions' } } },
      ]) {
        videoSummary = async (input, context) => {
          await Bun.sleep(200)
          return slow.run(input, context)
        }
        const response = await post()
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject(slow.body)
      }
    } finally {
      seams.headersByMs = 5_000
    }
  })
})
