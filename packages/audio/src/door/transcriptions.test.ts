import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { type AudioConfig, audioConfig } from '../config.ts'
import { ffmpegMedia, type MediaPort } from '../media/audio.ts'
import { audioRoutes } from '../routes.ts'

const ROUTES = audioRoutes()
import { type FakeGateway, type RecordedRequest, startFakeGateway } from '@agent-workflows/testing/gateway'
import { halfBody } from '../../test/half-body.ts'
import { fakeMedia, hasFfmpeg, testDeps, toneFile } from '../../test/support.ts'
import type { CallEvent, RequestEvent, UsageEvent } from '../usage.ts'
import { createTranscriptionsHandler } from './transcriptions.ts'

const VOXTRAL = ROUTES['audio.stt.voxtral-mini'].model
const GPT_TRANSCRIBE = ROUTES['audio.stt.openai'].model
const GPT_4O = ROUTES['audio.stt.openai-4o'].model
const WHISPER = ROUTES['audio.stt.openai-legacy'].model
const PROMPT = 'Die Aufnahme ist auf Deutsch oder Englisch.'

let tenSeconds: Uint8Array<ArrayBuffer>
let twoSeconds: Uint8Array<ArrayBuffer>
beforeAll(async () => {
  if (!hasFfmpeg) return
  tenSeconds = await toneFile(10)
  twoSeconds = await toneFile(2)
})

let iu: FakeGateway
afterEach(() => iu?.stop())

const media = ffmpegMedia({ mp3BitrateKbps: 48, opusBitrateKbps: 32 })

function setup(
  transcriptions: (r: RecordedRequest, attempt: number) => Response | Promise<Response>,
  opts: { config?: Partial<AudioConfig>; media?: MediaPort } = {},
) {
  iu = startFakeGateway({ transcriptions })
  const deps = testDeps(iu, { media: opts.media ?? media, ...(opts.config && { config: opts.config }) })
  return { deps, transcribe: createTranscriptionsHandler(deps) }
}

function post(audio: Uint8Array<ArrayBuffer>, fields: Record<string, string> = {}, name = 'clip.wav') {
  const form = new FormData()
  form.append('file', new File([audio], name, { type: 'audio/wav' }))
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  return new Request('http://door/v1/audio/transcriptions', { method: 'POST', body: form })
}

const calls = (events: UsageEvent[]) => events.filter((e): e is CallEvent => e.kind === 'call')
const summary = (events: UsageEvent[]) => events.find((e): e is RequestEvent => e.kind === 'request')
const fileName = (r: RecordedRequest) => (r.form?.get('file') as File | null)?.name ?? ''
const sentModels = () => iu.requests.map((r) => r.form?.get('model'))
const voxtralBody = (text = 'Hallo Welt') =>
  Response.json({ model: VOXTRAL, text, language: null, segments: [], usage: { prompt_audio_seconds: 6 } })

describe.skipIf(!hasFfmpeg)('transcriptions door', () => {
  test('an empty-bodied upstream 5xx is a JSON error naming the model, after the fallback chain ran', async () => {
    const { deps, transcribe } = setup(() => new Response('', { status: 500 }))
    const res = await transcribe(post(twoSeconds))
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = (await res.json()) as { error: { type: string; message: string } }
    expect(body.error.type).toBe('upstream_error')
    expect(body.error.message).toBe(`upstream ${GPT_TRANSCRIBE} returned 500 with an empty body`)
    expect(sentModels()).toEqual([VOXTRAL, GPT_TRANSCRIBE])
    expect(calls(deps.usage.events).map((e) => e.costSource)).toEqual(['not-billed', 'not-billed'])
    expect(summary(deps.usage.events)).toMatchObject({ status: 500, model: GPT_TRANSCRIBE, requestedModel: '' })
  })

  test('a body that is not multipart is a 400; a later throw records a 500 summary and stays thrown', async () => {
    const { deps, transcribe } = setup(() => voxtralBody())
    const res = await transcribe(new Request('http://door/v1/audio/transcriptions', { method: 'POST', body: '{}' }))
    expect(res.status).toBe(400)
    iu.on('transcriptions', () => new Response('ok'))
    const broken = createTranscriptionsHandler({
      ...deps,
      fetch: () => Promise.reject(new Error('socket gone')),
    })
    expect((await broken(post(twoSeconds))).status).toBe(500)
    expect(summary(deps.usage.events)).toMatchObject({ status: 500, errorText: 'socket gone' })
  })

  test('the fallback chain: the OpenAI model falls back to Whisper; Whisper is terminal; a 4xx never falls back', async () => {
    const { transcribe } = setup((r) =>
      r.form?.get('model') === WHISPER ? Response.json({ text: 'ok' }) : new Response('down', { status: 404 }),
    )
    expect((await transcribe(post(twoSeconds, { model: GPT_TRANSCRIBE }))).status).toBe(200)
    expect(sentModels()).toEqual([GPT_TRANSCRIBE, WHISPER])
    iu.on('transcriptions', () => new Response('bad', { status: 400 }))
    iu.requests.length = 0
    expect((await transcribe(post(twoSeconds))).status).toBe(400)
    expect(sentModels()).toEqual([VOXTRAL])
  })

  test('an unknown or OpenAI-only model is remapped to the default', async () => {
    const { deps, transcribe } = setup(() => voxtralBody())
    await transcribe(post(twoSeconds, { model: 'tts-1-hd-transcribe' }))
    expect(sentModels()).toEqual([VOXTRAL])
    expect(summary(deps.usage.events)?.requestedModel).toBe('tts-1-hd-transcribe')
  })

  test('a route id in model picks that route, as the literal model id does', async () => {
    const { deps, transcribe } = setup(() => Response.json({ text: 'ok' }))
    await transcribe(post(twoSeconds, { model: 'audio.stt.openai' }))
    expect(sentModels()[0]).toBe(GPT_TRANSCRIBE)
    expect(summary(deps.usage.events)?.requestedModel).toBe('audio.stt.openai')
    iu.requests.length = 0
    const other = setup(() => voxtralBody())
    await other.transcribe(post(twoSeconds, { model: 'audio.tts.gemini-flash' }))
    expect(sentModels()).toEqual([VOXTRAL])
  })

  test('per-minute models are priced from the probed duration, which wins over the reply seconds', async () => {
    for (const [model, perMinute] of [
      [VOXTRAL, 0.0035],
      [GPT_TRANSCRIBE, 0.0045],
      [WHISPER, 0.006],
    ] as const) {
      const { deps, transcribe } = setup(() => voxtralBody())
      expect((await transcribe(post(twoSeconds, { model }))).status).toBe(200)
      const [call] = calls(deps.usage.events)
      expect(call?.units).toBe('audio-seconds')
      expect(Math.abs((call?.quantity ?? 0) - 2)).toBeLessThan(0.2)
      expect(call?.costUsd).toBeCloseTo(((call?.quantity ?? 0) / 60) * perMinute, 12)
      expect(call?.priceVerified).toBe(false)
      iu.stop()
    }
  })

  test('a token-billed model is priced by its audio and output tokens', async () => {
    const { deps, transcribe } = setup(() =>
      Response.json({
        text: 'hi',
        usage: { input_tokens: 1000, output_tokens: 100, input_token_details: { audio_tokens: 1000 } },
      }),
    )
    await transcribe(post(twoSeconds, { model: GPT_4O }))
    expect(calls(deps.usage.events)[0]?.costUsd).toBeCloseTo((1000 * 6 + 100 * 10) / 1_000_000, 12)
  })

  test('voxtral JSON is synthesized into verbose_json with the requested language; upstream is asked for json', async () => {
    const { transcribe } = setup(() => voxtralBody())
    const res = await transcribe(post(twoSeconds, { response_format: 'verbose_json', language: 'de' }))
    expect(res.status).toBe(200)
    expect(iu.requests[0]?.form?.get('response_format')).toBe('json')
    const json = (await res.json()) as { text: string; task: string; language: string; duration: number }
    expect(json).toMatchObject({ text: 'Hallo Welt', task: 'transcribe', language: 'de' })
    expect(Math.abs(json.duration - 2)).toBeLessThan(0.2)
  })

  test('srt and vtt envelopes; text answers plain text, not the raw JSON', async () => {
    const { transcribe } = setup(() => voxtralBody())
    expect(await (await transcribe(post(twoSeconds, { response_format: 'srt' }))).text()).toMatch(
      /^1\n00:00:00,000 --> 00:00:0\d,\d{3}\nHallo Welt\n$/,
    )
    const vtt = await transcribe(post(twoSeconds, { response_format: 'vtt' }))
    expect(vtt.headers.get('content-type')).toContain('text/vtt')
    expect(await vtt.text()).toMatch(/^WEBVTT\n\n00:00:00\.000 --> /)
    const text = await transcribe(post(twoSeconds, { response_format: 'text' }))
    expect(text.headers.get('content-type')).toContain('text/plain')
    expect(await text.text()).toBe('Hallo Welt')
  })

  test('Whisper rich formats pass through raw and untouched by prompt stripping', async () => {
    const raw = `1\n00:00:00,000 --> 00:00:02,000\n${PROMPT} Hallo\n`
    const { transcribe } = setup(() => new Response(raw, { headers: { 'content-type': 'text/plain' } }), {
      config: { sttPrompt: PROMPT },
    })
    const res = await transcribe(post(twoSeconds, { model: WHISPER, response_format: 'srt' }))
    expect(iu.requests[0]?.form?.get('response_format')).toBe('srt')
    expect(await res.text()).toBe(raw)
  })

  test('a verbatim echoed prompt is stripped from a json answer; the default prompt and language are injected', async () => {
    const { transcribe } = setup(() => voxtralBody(`${PROMPT} Hallo Welt.`), {
      config: { sttPrompt: PROMPT, sttLanguage: 'de' },
    })
    const res = await transcribe(post(twoSeconds))
    expect(await res.json()).toEqual({ text: 'Hallo Welt.' })
    expect(iu.requests[0]?.form?.get('prompt')).toBe(PROMPT)
    expect(iu.requests[0]?.form?.get('language')).toBe('de')
  })

  test('context_bias: a client value passes to voxtral, the default is injected, and other models never get it', async () => {
    const { transcribe } = setup(() => voxtralBody(), { config: { sttContextBias: ['Hermes'] } })
    await transcribe(post(twoSeconds, { context_bias: 'Agw' }))
    await transcribe(post(twoSeconds))
    await transcribe(post(twoSeconds, { model: WHISPER, context_bias: 'Agw' }))
    expect(iu.requests.map((r) => r.form?.get('context_bias') ?? null)).toEqual(['Agw', 'Hermes', null])
  })

  test('context_bias: each name of STT_CONTEXT_BIAS is its own field on voxtral, none on the OpenAI fallback', async () => {
    const env = { AGW_API_SECRET: 'k', AGW_GATEWAY_URL: 'https://gateway.example.com' }
    const { sttContextBias } = audioConfig({ ...env, STT_CONTEXT_BIAS: 'Herdr, Claude Code,Codex,' })
    const { transcribe } = setup(
      (r) => (r.form?.get('model') === VOXTRAL ? new Response('busy', { status: 503 }) : Response.json({ text: 'ok' })),
      { config: { sttContextBias } },
    )
    expect((await transcribe(post(twoSeconds))).status).toBe(200)
    expect(sentModels()).toEqual([VOXTRAL, GPT_TRANSCRIBE])
    expect(iu.requests.map((r) => r.form?.getAll('context_bias'))).toEqual([['Herdr', 'Claude Code', 'Codex'], []])
  })

  test('context_bias: the diary names follow STT_CONTEXT_BIAS on voxtral only, and a client value still wins', async () => {
    const { deps } = setup(
      (r) => (r.form?.get('model') === VOXTRAL ? new Response('busy', { status: 503 }) : Response.json({ text: 'ok' })),
      { config: { sttContextBias: ['Hermes'] } },
    )
    const transcribe = createTranscriptionsHandler({ ...deps, contextNames: async () => ['Jorunn', 'Hermes', 'Thees'] })
    await transcribe(post(twoSeconds))
    await transcribe(post(twoSeconds, { context_bias: 'Agw' }))
    expect(iu.requests.map((r) => r.form?.getAll('context_bias'))).toEqual([
      ['Hermes', 'Jorunn', 'Thees'],
      [],
      ['Agw'],
      [],
    ])
  })

  test('context_bias: a refusal that quotes a name is recorded and answered without it', async () => {
    const { deps } = setup(() => new Response('invalid entry "Jorunn" near Jorunnsen', { status: 422 }))
    const transcribe = createTranscriptionsHandler({ ...deps, contextNames: async () => ['Jorunn'] })
    const res = await transcribe(post(twoSeconds))
    expect(await res.text()).toBe('invalid entry "[name]" near Jorunnsen')
    expect(calls(deps.usage.events).map((e) => e.errorText)).toEqual(['invalid entry "[name]" near Jorunnsen'])
  })

  describe('oversize uploads', () => {
    // A 10 s tone compresses to ~40 KB: an 18 KB limit forces three parts.
    const chunked = { sttMaxUploadBytes: 18_000 }

    test('parts are transcribed concurrently, joined in order, and verbose_json is synthesized over the original', async () => {
      const { deps, transcribe } = setup((r) => Response.json({ text: `part${/part(\d+)/.exec(fileName(r))?.[1]}` }), {
        config: chunked,
      })
      const res = await transcribe(post(tenSeconds, { response_format: 'verbose_json' }))
      expect(res.status).toBe(200)
      const n = iu.requests.length
      expect(n).toBeGreaterThan(1)
      for (const r of iu.requests) expect(r.form?.get('response_format')).toBe('json')
      const json = (await res.json()) as { text: string; duration: number }
      expect(json.text).toBe(Array.from({ length: n }, (_, i) => `part${i + 1}`).join(' '))
      expect(Math.abs(json.duration - 10)).toBeLessThan(1)
      // Each part is priced from its cut length when the reply carries no seconds; together they cover the clip.
      const priced = calls(deps.usage.events)
      expect(priced).toHaveLength(n)
      expect(Math.abs(priced.reduce((s, e) => s + (e.quantity ?? 0), 0) - 10)).toBeLessThan(1)
      expect(summary(deps.usage.events)).toMatchObject({ chunks: n, calls: n, unpricedCalls: 0 })
    })

    test('a part that hits an outage retries alone on the fallback; every call is one event', async () => {
      const { deps, transcribe } = setup(
        (r) => {
          const name = fileName(r)
          if (name.includes('part2') && r.form?.get('model') === GPT_4O) return new Response('busy', { status: 503 })
          return Response.json({ text: name })
        },
        { config: chunked },
      )
      const res = await transcribe(post(tenSeconds, { model: GPT_4O }))
      expect(res.status).toBe(200)
      const byPart = new Map<string, unknown[]>()
      for (const r of iu.requests) {
        const name = fileName(r)
        byPart.set(name, [...(byPart.get(name) ?? []), r.form?.get('model')])
      }
      for (const [name, models] of byPart) {
        expect(models).toEqual(name.includes('part2') ? [GPT_4O, GPT_TRANSCRIBE] : [GPT_4O])
      }
      expect(calls(deps.usage.events)).toHaveLength(iu.requests.length)
      expect(summary(deps.usage.events)?.model).toBe(GPT_TRANSCRIBE)
    })

    test('a part failing with a client error surfaces as is, without a fallback', async () => {
      const { transcribe } = setup(
        (r) =>
          fileName(r).includes('part2')
            ? new Response('unsupported codec', { status: 415 })
            : Response.json({ text: 'ok' }),
        { config: chunked },
      )
      const res = await transcribe(post(tenSeconds))
      expect(res.status).toBe(415)
      expect(await res.text()).toContain('unsupported codec')
    })

    test('a slice still over the limit is a 413 and nothing is sent upstream', async () => {
      const { transcribe } = setup(() => Response.json({ text: 'never' }), {
        config: chunked,
        media: { ...media, slice: async () => new ArrayBuffer(20_000) },
      })
      const res = await transcribe(post(tenSeconds))
      expect(res.status).toBe(413)
      const body = (await res.json()) as { error: { type: string; message: string } }
      expect(body.error.type).toBe('invalid_request_error')
      expect(body.error.message).toContain('over the')
      expect(iu.requests).toHaveLength(0)
    })

    test('more chunks than allowed is a 413', async () => {
      const { transcribe } = setup(() => Response.json({ text: 'never' }), { config: { ...chunked, sttMaxChunks: 2 } })
      const res = await transcribe(post(tenSeconds))
      expect(res.status).toBe(413)
      expect(((await res.json()) as { error: { message: string } }).error.message).toContain('2-chunk limit')
    })

    test('a broken ffmpeg sends the original upload unchanged', async () => {
      const { transcribe } = setup(() => Response.json({ text: 'ok' }), {
        config: { sttMaxUploadBytes: 1000 },
        media: {
          ...media,
          compressForStt: async () => {
            throw new Error('ffmpeg exploded')
          },
        },
      })
      const res = await transcribe(post(twoSeconds))
      expect(res.status).toBe(200)
      expect(fileName(iu.requests[0] as RecordedRequest)).toBe('clip.wav')
    })

    test('an overlong clip under the byte limit is split on duration alone, at silence-snapped cuts', async () => {
      const { transcribe } = setup(() => Response.json({ text: 'x' }), { config: { sttMaxChunkSeconds: 4 } })
      expect((await transcribe(post(tenSeconds))).status).toBe(200)
      expect(iu.requests).toHaveLength(3)
    })
  })

  describe('billed means recorded', () => {
    test('a 2xx reply that is not readable JSON is recorded, answered 502 and never retried on the fallback', async () => {
      const { deps, transcribe } = setup(
        () => new Response('{"text": "cut', { headers: { 'content-type': 'application/json' } }),
      )
      const res = await transcribe(post(twoSeconds))
      expect(res.status).toBe(502)
      expect(((await res.json()) as { error: { type: string } }).error.type).toBe('upstream_error')
      expect(sentModels()).toEqual([VOXTRAL])
      const [call] = calls(deps.usage.events)
      expect(call).toMatchObject({ status: 200, costSource: 'rate' })
      expect(Math.abs((call?.quantity ?? 0) - 2)).toBeLessThan(0.2)
    })

    test('an unreadable part fails the joined request as 502 after recording it', async () => {
      const { deps, transcribe } = setup(
        (r) =>
          fileName(r).includes('part2')
            ? new Response('garbage', { headers: { 'content-type': 'application/json' } })
            : Response.json({ text: 'ok' }),
        { config: { sttMaxUploadBytes: 18_000 } },
      )
      expect((await transcribe(post(tenSeconds))).status).toBe(502)
      expect(calls(deps.usage.events)).toHaveLength(iu.requests.length)
    })

    test('a failed probe (0 s) is no measurement: the reply seconds price it, else the cost is unknown', async () => {
      const blind = { ...media, duration: async () => 0 }
      const { deps, transcribe } = setup(() => voxtralBody(), { media: blind })
      await transcribe(post(twoSeconds))
      expect(calls(deps.usage.events)[0]).toMatchObject({ quantity: 6, costSource: 'rate' })
      iu.stop()
      const second = setup(() => Response.json({ text: 'x' }), { media: blind })
      await second.transcribe(post(twoSeconds))
      expect(calls(second.deps.usage.events)[0]).toMatchObject({ costUsd: null, costSource: 'unknown' })
    })

    test('envelope synthesis reuses the measured duration instead of probing the upload again', async () => {
      let probes = 0
      const counting = {
        ...media,
        duration: (data: Blob | ArrayBuffer | Uint8Array) => {
          probes++
          return media.duration(data)
        },
      }
      const { transcribe } = setup(() => voxtralBody(), { media: counting })
      const res = await transcribe(post(twoSeconds, { response_format: 'verbose_json' }))
      expect(Math.abs(((await res.json()) as { duration: number }).duration - 2)).toBeLessThan(0.2)
      expect(probes).toBe(1)
    })
  })
})

/** Calls that may be billed and were cut: they read unpriced, never free. No ffmpeg: an in-process media port. */
describe('a cut transcription', () => {
  const clip = new Uint8Array(1024)
  /** A 480 s upload: two parts of 240 s. */
  const twoParts: MediaPort = {
    ...fakeMedia,
    duration: async () => 480,
    compressForStt: async () => new Uint8Array(100).buffer,
    slice: async () => new Uint8Array(10).buffer,
    detectSilence: async () => [],
  }
  const never = () => new Promise<Response>(() => {})

  test('a Voxtral request that never answers ends at its deadline, unpriced, and the fallback runs', async () => {
    const { deps, transcribe } = setup((r) => (r.form?.get('model') === VOXTRAL ? never() : voxtralBody('ok')), {
      media: fakeMedia,
      config: { sttDeadlineMinSeconds: 0.05 },
    })
    const res = await transcribe(post(clip))
    expect(await res.json()).toEqual({ text: 'ok' })
    expect(calls(deps.usage.events).map((c) => [c.status, c.costSource])).toEqual([
      [504, 'unknown'],
      [200, 'rate'],
    ])
    expect(summary(deps.usage.events)).toMatchObject({ costUsd: null, unpricedCalls: 1 })
  })

  test('a 200 with half a body reads unpriced', async () => {
    const { deps } = setup(() => voxtralBody(), { media: fakeMedia })
    const transcribe = createTranscriptionsHandler({ ...deps, fetch: halfBody })
    expect((await transcribe(post(clip))).status).toBe(500)
    expect(summary(deps.usage.events)).toMatchObject({ costUsd: null, unpricedCalls: 1 })
  })

  test('a client that leaves with one of two parts unanswered records an unpriced request', async () => {
    const abort = new AbortController()
    const { deps } = setup(
      (r) => {
        if (!fileName(r).includes('part2')) return voxtralBody('one')
        setTimeout(() => abort.abort(), 50)
        return never()
      },
      { media: twoParts },
    )
    const bound = createTranscriptionsHandler({
      ...deps,
      fetch: (url, init) => iu.fetch(url, { ...init, signal: abort.signal }),
    })
    await bound(new Request(post(clip), { signal: abort.signal }))
    expect(summary(deps.usage.events)).toMatchObject({ costUsd: null, unpricedCalls: 1 })
  })
})

describe('transcription concurrency', () => {
  const clip = new Uint8Array(1024)

  test('requests beyond the limit wait for a slot, and one aborted while queued is released', async () => {
    let inFlight = 0
    let peak = 0
    const releases: Array<() => void> = []
    const { transcribe } = setup(
      async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise<void>((resolve) => releases.push(resolve))
        inFlight--
        return voxtralBody()
      },
      { media: fakeMedia, config: { sttMaxConcurrentRequests: 2 } },
    )
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

    const first = transcribe(post(clip))
    const second = transcribe(post(clip))
    await settle()
    expect(inFlight).toBe(2)

    const abort = new AbortController()
    const queuedGone = transcribe(new Request(post(clip), { signal: abort.signal }))
    const third = transcribe(post(clip))
    await settle()
    expect(inFlight).toBe(2)
    abort.abort()
    expect((await queuedGone).status).toBe(499)

    releases.shift()?.()
    expect((await first).status).toBe(200)
    await settle()
    expect(inFlight).toBe(2)
    releases.shift()?.()
    releases.shift()?.()
    expect((await second).status).toBe(200)
    expect((await third).status).toBe(200)
    expect(peak).toBe(2)
  })
})
