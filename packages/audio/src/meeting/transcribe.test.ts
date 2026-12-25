import { afterEach, describe, expect, test } from 'bun:test'
import { type FakeGateway, startFakeGateway } from '@agent-workflows/testing/gateway'
import { halfBody } from '../../test/half-body.ts'
import { caught, fakeMedia, testDeps } from '../../test/support.ts'
import type { MediaPort } from '../media/audio.ts'
import { audioRoutes } from '../routes.ts'
import { createAudioScope } from '../scope.ts'
import type { CallEvent } from '../usage.ts'
import { MEETING_STT_ROUTE, transcribeTrack } from './transcribe.ts'
import { mergeTurns } from './turns.ts'

const TRACK = new Uint8Array(1000)
const VOXTRAL = audioRoutes()[MEETING_STT_ROUTE].model

/**
 * A 7000 s track (three chunks when diarized); anything smaller than the track probes as 100 s, so a fallback needs one
 * part. 1800 s is three chunks of a track that is not diarized.
 */
const media = (sliced: { start: number; seconds: number }[] = [], total = 7000): MediaPort => ({
  ...fakeMedia,
  compressForStt: async () => new Uint8Array(1000).buffer,
  duration: async (data) => (('byteLength' in data ? data.byteLength : data.size) === 1000 ? total : 100),
  slice: async (_input, start, seconds) => {
    sliced.push({ start, seconds })
    return new Uint8Array(10).buffer
  },
})

const reply = (segments: object[], seconds = 60) =>
  Response.json({ text: 'x', segments, usage: { prompt_audio_seconds: seconds } })

const s = (text: string, start: number, end: number, speaker_id?: string) => ({
  type: 'transcription_segment',
  text: ` ${text}`,
  start,
  end,
  ...(speaker_id ? { speaker_id } : {}),
})

let gw: FakeGateway
afterEach(() => gw.stop())

function setup(handler: Parameters<FakeGateway['on']>[1], port = media()) {
  gw = startFakeGateway({ transcriptions: handler })
  const deps = testDeps(gw, { media: port })
  const scope = createAudioScope(deps, { requestId: 'req', caller: 'meeting' })
  const calls = () => deps.usage.events.filter((e): e is CallEvent => e.kind === 'call')
  return { scope, calls }
}

/** For a track that is not diarized: three chunks of 600 s. */
const short = () => media([], 1800)

const refs = [
  { name: 'Ada', wav: new Uint8Array([1, 2, 3]) },
  { name: 'Bob', wav: new Uint8Array([4, 5]) },
]

describe('transcribeTrack', () => {
  test('the app track sends diarize and the same references on every chunk; the mic track sends neither', async () => {
    const { scope } = setup(() => reply([s('hi', 0, 1, 'Ada')]))
    await transcribeTrack(scope, { file: TRACK, name: 'app', diarize: true, references: refs, label: 'Me' })
    await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: refs, label: 'Me' })
    const [app, mic] = [gw.requests.slice(0, 3), gw.requests.slice(3)]
    expect(app).toHaveLength(3)
    expect(mic).toHaveLength(12)
    const expected = JSON.stringify({ Ada: 'AQID', Bob: 'BAU=' })
    for (const r of app) {
      expect(r.form?.get('diarize')).toBe('true')
      expect(r.form?.get('speaker_references')).toBe(expected)
      expect(r.form?.get('model')).toBe(VOXTRAL)
      expect(r.form?.get('response_format')).toBe('json')
      expect(r.form?.get('timestamp_granularities')).toBe('segment')
    }
    for (const r of mic) {
      expect(r.form?.has('diarize')).toBe(false)
      expect(r.form?.has('speaker_references')).toBe(false)
      expect(r.form?.get('timestamp_granularities')).toBe('segment')
    }
  })

  test('a 7000 s track is three chunks of equal share; times are offset, anonymous labels numbered across chunks', async () => {
    const sliced: { start: number; seconds: number }[] = []
    const answers = [
      [s('one', 1, 2, 'Ada'), s('two', 3, 4, 'speaker_0')],
      [s('three', 5, 6, 'speaker_0'), s('four', 7, 8, 'speaker_1')],
      [s('five', 9, 10, 'speaker_1'), s('six', 11, 12, 'speaker_0')],
    ]
    const { scope } = setup((_req, attempt) => reply(answers[attempt] ?? []), media(sliced))
    const done = await transcribeTrack(scope, {
      file: TRACK,
      name: 'app',
      diarize: true,
      references: refs,
      label: 'Me',
    })
    expect(done.segments.map((x) => [x.speaker, x.start, x.text])).toEqual([
      ['Ada', 1, 'one'],
      ['Speaker 1', 3, 'two'],
      ['Speaker 2', 2333.3333333333335 + 5, 'three'],
      ['Speaker 3', 2333.3333333333335 + 7, 'four'],
      ['Speaker 4', 4666.666666666667 + 9, 'five'],
      ['Speaker 5', 4666.666666666667 + 11, 'six'],
    ])
    expect(done.chunks.map((c) => [c.index, c.start, c.end, c.attempts, c.fallback, c.segments])).toEqual([
      [0, 0, 2333.33, 1, false, 2],
      [1, 2333.33, 4666.67, 1, false, 2],
      [2, 4666.67, 7000, 1, false, 2],
    ])
    // the last chunk overshoots the end by 2 s
    expect(sliced.map((x) => Math.round(x.seconds))).toEqual([2333, 2333, 2335])
  })

  test('a track that is not diarized is cut every 600 s, a diarized one of the same length is sent whole', async () => {
    const { scope } = setup(() => reply([s('hi', 0, 1, 'Ada')]), media([], 1960))
    const app = await transcribeTrack(scope, { file: TRACK, name: 'app', diarize: true, references: refs, label: 'Me' })
    const own = await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(app.chunks.map((c) => [c.start, c.end])).toEqual([[0, 1960]])
    expect(own.chunks.map((c) => [c.start, c.end])).toEqual([
      [0, 490],
      [490, 980],
      [980, 1470],
      [1470, 1960],
    ])
  })

  test('the mic track labels every segment with the owner', async () => {
    const { scope } = setup(() => reply([s('hi', 0, 1, 'speaker_0'), s('there', 2, 3)]))
    const done = await transcribeTrack(scope, {
      file: TRACK,
      name: 'mic',
      diarize: false,
      references: [],
      label: 'Owner',
    })
    expect(new Set(done.segments.map((x) => x.speaker))).toEqual(new Set(['Owner']))
  })

  test('a cancel during a request ends as cancelled: one call of unknown cost, no further request', async () => {
    const abort = new AbortController()
    gw = startFakeGateway({
      transcriptions: () => {
        abort.abort(new Error('cancelled'))
        return reply([s('late', 0, 1)])
      },
    })
    const deps = testDeps(gw, { media: short() })
    const scope = createAudioScope(deps, { requestId: 'req', caller: 'meeting', signal: abort.signal })
    const error = await caught(
      transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' }),
    )
    expect(error.name).toBe('AbortError')
    expect(gw.requests).toHaveLength(1)
    expect(deps.usage.events).toMatchObject([{ kind: 'call', costUsd: null, costSource: 'unknown' }])
  })

  test('one retry on a 5xx, then success: two attempts, two priced calls', async () => {
    const { scope, calls } = setup(
      (_req, attempt) => (attempt === 0 ? new Response('boom', { status: 503 }) : reply([s('ok', 0, 1)])),
      short(),
    )
    const done = await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(done.chunks[0]).toMatchObject({ attempts: 2, fallback: false })
    expect(calls().map((c) => c.status)).toEqual([503, 200, 200, 200])
  })

  test('a failed second attempt takes the OpenAI route: one Unknown segment per part', async () => {
    const { scope, calls } = setup((req) =>
      req.form?.get('model') === VOXTRAL
        ? new Response('down', { status: 500 })
        : Response.json({ text: 'fallback text', usage: { type: 'duration', seconds: 100 } }),
    )
    const done = await transcribeTrack(scope, {
      file: TRACK,
      name: 'app',
      diarize: true,
      references: refs,
      label: 'Me',
    })
    expect(done.chunks.every((c) => c.attempts === 2 && c.fallback)).toBe(true)
    expect(done.segments).toHaveLength(3)
    expect(done.segments[0]).toEqual({
      speaker: 'Unknown',
      start: 0,
      end: 7000 / 3,
      text: 'fallback text',
      fallback: true,
    })
    // per chunk: two Voxtral calls (not billed) and one OpenAI call
    expect(calls().filter((c) => c.routeId === MEETING_STT_ROUTE)).toHaveLength(6)
    expect(calls().filter((c) => c.routeId === 'audio.stt.openai')).toHaveLength(3)
  })

  test('a 4xx is not retried: straight to the fallback', async () => {
    const { scope } = setup(
      (req) =>
        req.form?.get('model') === VOXTRAL ? new Response('bad', { status: 400 }) : Response.json({ text: 't' }),
      short(),
    )
    const done = await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(done.chunks.map((c) => c.attempts)).toEqual([1, 1, 1])
    expect(done.segments[0]?.speaker).toBe('Me')
  })

  test('a 2xx without segments is recorded, then fails the attempt without a retry', async () => {
    const { scope, calls } = setup(
      (req) => (req.form?.get('model') === VOXTRAL ? Response.json({ text: 'x' }) : Response.json({ text: 't' })),
      short(),
    )
    const done = await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(done.chunks.map((c) => [c.attempts, c.fallback])).toEqual([
      [1, true],
      [1, true],
      [1, true],
    ])
    expect(calls().find((c) => c.errorText?.includes('unreadable body'))).toBeDefined()
  })

  const looping = (words: number) => [
    s('before', 0, 1),
    ...Array.from({ length: words }, (_, i) => s(i % 2 ? 'so.' : 'So', 2 + i / 10, 2.1 + i / 10)),
  ]
  const mic = { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' }

  test('a looping reply is a failed attempt, still billed, and the chunk is sent again', async () => {
    const { scope, calls } = setup((_req, attempt) => reply(attempt === 0 ? looping(20) : [s('ok', 0, 1)]), short())
    const done = await transcribeTrack(scope, mic)
    expect(done.chunks[0]).toMatchObject({ attempts: 2, fallback: false, segments: 1 })
    expect(done.segments[0]?.text).toBe('ok')
    expect(calls()[0]).toMatchObject({ status: 200, errorText: 'the reply repeated one segment 20 times in a row' })
    expect(calls()[0]?.costUsd).toBeGreaterThan(0)
  })

  test('two looping replies: the fullest is kept, its run cut to one segment, and no fallback', async () => {
    const { scope, calls } = setup(
      (_req, attempt) => reply(attempt % 2 === 0 ? [...looping(30), s('after', 6, 7)] : looping(30)),
      short(),
    )
    const done = await transcribeTrack(scope, mic)
    expect(done.chunks[0]).toMatchObject({ attempts: 2, fallback: false, segments: 3 })
    expect(done.segments.slice(0, 3).map((x) => x.text)).toEqual(['before', 'So', 'after'])
    expect(calls().every((c) => c.routeId === MEETING_STT_ROUTE)).toBe(true)
  })

  test('19 repeats are speech', async () => {
    const { scope } = setup(() => reply(looping(19)), short())
    const done = await transcribeTrack(scope, mic)
    expect(done.chunks[0]).toMatchObject({ attempts: 1, segments: 20 })
  })

  test("a segment that starts after the chunk's end is dropped", async () => {
    const { scope } = setup(() => reply([s('in', 0, 1), s('past the end', 2400, 2401)]), short())
    const done = await transcribeTrack(scope, mic)
    expect(done.chunks.map((c) => c.segments)).toEqual([1, 1, 1])
  })

  test('a failed attempt carries the chunk length and its status', async () => {
    const { scope, calls } = setup(
      (_req, attempt) => (attempt === 0 ? new Response('boom', { status: 503 }) : reply([s('ok', 0, 1)])),
      short(),
    )
    await transcribeTrack(scope, mic)
    expect(calls()[0]).toMatchObject({ status: 503, costUsd: 0, routeId: MEETING_STT_ROUTE })
    expect(Math.round(calls()[0]?.audioSeconds ?? 0)).toBe(600)
    expect(calls()[0]?.errorText).toBe('boom')
  })

  test('a request that never answers ends at its deadline, unpriced, and the fallback keeps one segment per part', async () => {
    gw = startFakeGateway({
      transcriptions: (req) =>
        req.form?.get('model') === VOXTRAL ? new Promise<Response>(() => {}) : Response.json({ text: 'part' }),
    })
    // One 2 s chunk, which the fallback's preparation cuts into two parts of 240 s.
    const port: MediaPort = {
      ...media([], 2),
      // The track is 2 s; the chunk the fallback gets, and its compressed form, read as 480 s.
      duration: async (data) => (data instanceof Uint8Array && data.byteLength === 1000 ? 2 : 480),
      compressForStt: async (input) => new Uint8Array(input === TRACK ? 1000 : 100).buffer,
      detectSilence: async () => [],
    }
    const deps = testDeps(gw, { media: port, config: { sttDeadlineMinSeconds: 0.05 } })
    const scope = createAudioScope(deps, { requestId: 'req', caller: 'meeting' })
    const done = await transcribeTrack(scope, { file: TRACK, name: 'app', diarize: true, references: [], label: 'Me' })
    const calls = deps.usage.events.filter((e): e is CallEvent => e.kind === 'call')
    const cut = calls.filter((c) => c.routeId === MEETING_STT_ROUTE)
    expect(cut.map((c) => [c.status, c.costUsd, c.costSource])).toEqual([
      [504, null, 'unknown'],
      [504, null, 'unknown'],
    ])
    expect(done.chunks[0]).toMatchObject({ attempts: 2, fallback: true, segments: 2 })
    expect(done.segments.map((x) => [x.start, x.end, x.fallback])).toEqual([
      [0, 2, true],
      [2, 2, true],
    ])
  })

  test("another speaker inside one fallback part leaves the parts' turns apart", () => {
    const part = (start: number, text: string) => ({
      track: 'app' as const,
      speaker: 'Unknown',
      start,
      end: start + 240,
      text,
      fallback: true,
    })
    const other = { track: 'mic' as const, speaker: 'Me', start: 100, end: 105, text: 'mine' }
    expect(mergeTurns([part(0, 'one'), part(240, 'two'), other]).map((t) => t.text)).toEqual(['one', 'mine', 'two'])
  })

  test('a 200 whose body breaks off is recorded with unknown cost', async () => {
    gw = startFakeGateway({ transcriptions: () => reply([s('ok', 0, 1)]) })
    const deps = testDeps(gw, { media: short() })
    let sent = 0
    const fetch = deps.fetch
    const scope = createAudioScope(
      { ...deps, fetch: (url, init) => (sent++ === 0 ? halfBody() : fetch!(url, init)) },
      { requestId: 'req', caller: 'meeting' },
    )
    const calls = () => deps.usage.events.filter((e): e is CallEvent => e.kind === 'call')
    await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(calls()[0]).toMatchObject({ status: 0, costUsd: null, costSource: 'unknown' })
  })

  test('every HTTP call is one usage event at the per-minute price, from the reply duration', async () => {
    const { scope, calls } = setup(() => reply([s('hi', 0, 1)], 120), short())
    await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(calls()).toHaveLength(3)
    for (const call of calls()) {
      expect(call).toMatchObject({
        endpoint: 'transcriptions',
        routeId: MEETING_STT_ROUTE,
        model: VOXTRAL,
        audioSeconds: 120,
      })
      expect(call.costUsd).toBeCloseTo(0.008, 8)
    }
  })

  test('a reply without a duration is priced from the chunk length', async () => {
    const { scope, calls } = setup(() => Response.json({ text: 'x', segments: [] }), short())
    await transcribeTrack(scope, { file: TRACK, name: 'mic', diarize: false, references: [], label: 'Me' })
    expect(calls().map((c) => Math.round(c.audioSeconds ?? 0))).toEqual([600, 600, 600])
    expect(calls()[0]?.costUsd).toBeCloseTo((600 / 60) * 0.004, 6)
  })
})
