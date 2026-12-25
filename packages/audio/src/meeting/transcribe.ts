import type { AudioScope } from '../scope.ts'
import {
  PartFailure,
  postTranscription,
  record,
  recordNoReply,
  transcribeParts,
  type UpstreamReply,
} from '../transcriptions/dispatch.ts'
import { prepareSttInput, signalOf, snapBoundaries } from '../transcriptions/input.ts'
import { UNKNOWN_LABEL_RE } from '../voices/library.ts'

// One meeting track through Voxtral: compressed once, cut at silence into requests of at most 55 minutes (Voxtral v3
// takes 60), 10 minutes for a track that is not diarized, each chunk sent on its own with the reply's segments kept. The
// door's transcription path cannot serve this: it answers `{text}` only and cuts every upload into 240 s parts, and
// diarization cannot span parts.

export const MEETING_STT_ROUTE = 'audio.stt.voxtral-small'
const FALLBACK_ROUTE = 'audio.stt.openai'
/** The longest chunk in seconds: Voxtral v3 caps a request at 60 minutes. */
const MAX_CHUNK_SECONDS = 3300
/**
 * The longest chunk of a track that is not diarized. Nothing has to span it, and on long, mostly silent microphone
 * audio the model falls into loops and the upstream times out.
 */
const MAX_UNDIARIZED_CHUNK_SECONDS = 600
/** The final chunk's `-t` overshoots the end, so float rounding never clips the tail (as the door's prep does). */
const TAIL_OVERSHOOT_SEC = 2
const RETRY_DELAY_MS = 2000
const UNKNOWN_SPEAKER = 'Unknown'
/** This many segments with the same words in a row are the model looping, not speech. */
const LOOP_RUN = 20

export type VoiceReference = {
  name: string
  wav: Uint8Array
}

export type TrackSegment = {
  speaker: string
  /** Seconds from the start of the track. */
  start: number
  end: number
  text: string
  /** The whole text of one fallback part, not one utterance: never joined to a neighbour within its track. */
  fallback?: boolean
}

export type ChunkReport = {
  index: number
  start: number
  end: number
  /** Requests made to Voxtral for this chunk (0 when it was too large to send); each one is a recorded call. */
  attempts: number
  /** The chunk's text came from the OpenAI route as one unnamed segment. */
  fallback: boolean
  segments: number
}

export interface TranscribeTrackOptions {
  /** The track as the recorder wrote it. */
  file: Uint8Array
  /** A base for the chunk files' names. */
  name: string
  /** Label speakers (the attendee track); otherwise every segment carries `label`. */
  diarize: boolean
  /** Named clips sent on every chunk of a diarized track; the same ones each time, so names stay stable. */
  references: readonly VoiceReference[]
  /** The speaker of a track that is not diarized, and of its fallback text. */
  label: string
  /** Called after each request, so a long step shows progress. */
  onProgress?: () => void
}

export interface TranscribedTrack {
  segments: TrackSegment[]
  chunks: ChunkReport[]
  totalSeconds: number
}

interface VoxtralSegment {
  text: string
  start: number
  end: number
  speakerId: string | null
}

/** `salvage`: what a looping reply held besides its loop, kept when no attempt does better. */
type Attempt = { ok: true; segments: VoxtralSegment[] } | { ok: false; retryable: boolean; salvage?: VoxtralSegment[] }

const round2 = (n: number): number => Math.round(n * 100) / 100

/** Network errors, 429, 404 (IU's "no suitable backend") and 5xx are worth one more try; the rest are final. */
const worthRetry = (status: number): boolean => status === 429 || status === 404 || status >= 500

const isAbort = (scope: AudioScope, error: unknown): boolean =>
  scope.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')

/** `{text, segments, usage}` of a Voxtral reply; throws on a body without a segments array. */
function readVoxtral(body: string): { segments: VoxtralSegment[]; usage: unknown } {
  const json = JSON.parse(body) as Record<string, unknown> | null
  const raw = json?.segments
  if (typeof json !== 'object' || json === null || !Array.isArray(raw)) throw new Error('the reply has no segments')
  const segments = raw.map((item: unknown): VoxtralSegment => {
    const s = item as Record<string, unknown> | null
    if (
      typeof s !== 'object' ||
      s === null ||
      typeof s.text !== 'string' ||
      typeof s.start !== 'number' ||
      typeof s.end !== 'number' ||
      !Number.isFinite(s.start) ||
      !Number.isFinite(s.end)
    )
      throw new Error('a segment has no text, start or end')
    return {
      text: s.text,
      start: s.start,
      end: s.end,
      speakerId: typeof s.speaker_id === 'string' ? s.speaker_id : null,
    }
  })
  return { segments, usage: json.usage ?? null }
}

const wordsOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/**
 * A reply without what a looping decode made up. Voxtral can fall into repeating one word for the rest of a request,
 * with times running past the audio: a run of 20 or more segments with the same words keeps its first one, and nothing
 * starts after the chunk's end. `loop` is the length of the longest such run, 0 when there is none.
 */
function cutLoops(segments: readonly VoxtralSegment[], chunkSeconds: number | null) {
  const spoken = segments.filter((s) => s.text.trim() !== '')
  const kept: VoxtralSegment[] = []
  let loop = 0
  for (let i = 0; i < spoken.length;) {
    const words = wordsOf((spoken[i] as VoxtralSegment).text)
    let next = i + 1
    while (next < spoken.length && wordsOf((spoken[next] as VoxtralSegment).text) === words) next++
    const run = spoken.slice(i, next)
    if (run.length >= LOOP_RUN) loop = Math.max(loop, run.length)
    kept.push(...(run.length >= LOOP_RUN ? run.slice(0, 1) : run))
    i = next
  }
  const limit = chunkSeconds === null ? Infinity : chunkSeconds + TAIL_OVERSHOOT_SEC
  return { segments: kept.filter((s) => s.start <= limit), loop }
}

/**
 * One HTTP request, recorded as one usage event whatever came back (a network error as a call that was not billed, one
 * cut off at the deadline or in its body as one of unknown cost).
 * A 2xx whose body does not parse is recorded first, then counts as a failed attempt that is not retried. A 2xx that
 * looped (`cutLoops`) is billed, recorded as failed and worth one more try.
 */
async function attempt(scope: AudioScope, form: FormData, chunkSeconds: number | null): Promise<Attempt> {
  let reply: UpstreamReply
  try {
    reply = await postTranscription(scope, form, {
      routeId: MEETING_STT_ROUTE,
      seconds: chunkSeconds,
      recordsFailures: true,
    })
  } catch (error) {
    if (isAbort(scope, error)) throw error
    recordNoReply(scope, MEETING_STT_ROUTE, error, chunkSeconds)
    return { ok: false, retryable: true }
  }
  if (reply.status < 200 || reply.status >= 300) {
    record(scope, MEETING_STT_ROUTE, reply, null, null, chunkSeconds)
    return { ok: false, retryable: worthRetry(reply.status) }
  }
  try {
    const { segments, usage } = readVoxtral(reply.body)
    const cut = cutLoops(segments, chunkSeconds)
    const looped = cut.loop > 0 ? `the reply repeated one segment ${cut.loop} times in a row` : null
    record(scope, MEETING_STT_ROUTE, reply, usage, null, chunkSeconds, looped)
    if (looped !== null) return { ok: false, retryable: true, salvage: cut.segments }
    return { ok: true, segments: cut.segments }
  } catch (error) {
    const message = `upstream ${scope.route(MEETING_STT_ROUTE).model} answered ${reply.status} with an unreadable body`
    const detail = error instanceof Error ? error.message : String(error)
    record(scope, MEETING_STT_ROUTE, reply, null, null, chunkSeconds, `${message}: ${detail}`)
    return { ok: false, retryable: false }
  }
}

/**
 * The text of `chunk` from the OpenAI route, through the door's own part splitting (its model refuses a long upload):
 * one entry per part, its times counted from the chunk's start.
 */
async function fallbackParts(scope: AudioScope, chunk: File, seconds: number) {
  const prepared = await prepareSttInput(scope, chunk)
  const { config } = scope
  try {
    const { texts } = await transcribeParts(scope, {
      parts: prepared.parts,
      routeId: FALLBACK_ROUTE,
      fallbackRouteId: null,
      isModelUnavailable: () => false,
      buildUpstream: (routeId, part) => {
        const form = new FormData()
        form.append('file', part)
        form.append('model', scope.route(routeId).model)
        form.append('response_format', 'json')
        if (config.sttLanguage) form.append('language', config.sttLanguage)
        return form
      },
      partSeconds: (index) => prepared.partSeconds[index] ?? null,
      recordNoReply: true,
    })
    let offset = 0
    return texts.map((text, i) => {
      const start = Math.min(offset, seconds)
      offset += prepared.partSeconds[i] ?? 0
      // The last part runs to the chunk's end: its cut overshoots it.
      return { text: text.trim(), start, end: i === texts.length - 1 ? seconds : Math.min(offset, seconds) }
    })
  } catch (error) {
    if (error instanceof PartFailure)
      throw new Error(`the OpenAI fallback failed: ${error.status} ${error.body.slice(0, 200)}`, { cause: error })
    throw error
  }
}

/**
 * The chunks of a `total`-second track: one up to `maxSeconds`, else equal shares cut at the silence nearest each mark.
 * Returns the cut points, starting with 0 and ending with `total`.
 */
async function cutPoints(scope: AudioScope, compressed: Uint8Array, total: number, maxSeconds: number) {
  const count = Math.max(1, Math.ceil(total / maxSeconds))
  if (count === 1) return [0, total]
  const { config } = scope
  const targets = Array.from({ length: count - 1 }, (_, i) => ((i + 1) * total) / count)
  const silences = await scope.deps.media.detectSilence(compressed, {
    noiseDb: config.sttSilenceNoiseDb,
    minDurationSec: config.sttSilenceMinSec,
    ...signalOf(scope),
  })
  const boundaries = snapBoundaries(targets, silences, {
    windowSec: config.sttSilenceWindowSec,
    totalSeconds: total,
    maxChunkSeconds: maxSeconds,
  })
  return [0, ...boundaries, total]
}

/**
 * Transcribes one track on `audio.stt.voxtral-small`, one request at a time, in order. Each request is one priced usage
 * event. A chunk is retried once on a network error, 429, 404, 5xx or a looping reply. When no attempt succeeds, the
 * fullest looping reply is used without its loop; without one, the chunk goes to the OpenAI route, which returns one
 * segment per 240 s part (the owner's label, or `Unknown` on a diarized track). A chunk that fails there too throws.
 *
 * Diarized labels: a `speaker_id` that is not `speaker_<n>` is an enrolled name and is kept; each distinct (chunk,
 * `speaker_<n>`) pair becomes `Speaker <k>`, `k` counting from 1 in order of first appearance across the chunks. The
 * model's anonymous ids restart in every chunk, so they are never merged across chunks.
 */
export async function transcribeTrack(scope: AudioScope, options: TranscribeTrackOptions): Promise<TranscribedTrack> {
  const { config } = scope
  const { media } = scope.deps
  const model = scope.route(MEETING_STT_ROUTE).model
  const compressed = new Uint8Array(
    await media.compressForStt(options.file, { bitrateKbps: config.sttCompressBitrateKbps, ...signalOf(scope) }),
  )
  const total = await media.duration(compressed, signalOf(scope))
  const maxSeconds = options.diarize ? MAX_CHUNK_SECONDS : MAX_UNDIARIZED_CHUNK_SECONDS
  const cuts = await cutPoints(scope, compressed, total, maxSeconds)
  const references =
    options.diarize && options.references.length > 0
      ? JSON.stringify(
          Object.fromEntries(options.references.map((r) => [r.name, Buffer.from(r.wav).toString('base64')])),
        )
      : null

  const anonymous = new Map<string, number>()
  const labelOf = (chunk: number, speakerId: string | null): string => {
    if (!options.diarize) return options.label
    if (speakerId !== null && !UNKNOWN_LABEL_RE.test(speakerId)) return speakerId
    const key = `${chunk}:${speakerId ?? ''}`
    let k = anonymous.get(key)
    if (k === undefined) {
      k = anonymous.size + 1
      anonymous.set(key, k)
    }
    return `Speaker ${k}`
  }

  const segments: TrackSegment[] = []
  const chunks: ChunkReport[] = []
  const chunkCount = cuts.length - 1
  for (let index = 0; index < chunkCount; index++) {
    const start = cuts[index] as number
    const end = cuts[index + 1] as number
    const last = index === chunkCount - 1
    const bytes =
      chunkCount === 1
        ? compressed
        : new Uint8Array(
            await media.slice(compressed, start, end - start + (last ? TAIL_OVERSHOOT_SEC : 0), {
              bitrateKbps: config.sttCompressBitrateKbps,
              ...signalOf(scope),
            }),
          )
    const file = new File([bytes], `${options.name}.chunk${index + 1}.mp3`, { type: 'audio/mpeg' })
    const chunkSeconds = end > start ? end - start : null

    const form = (): FormData => {
      const upstream = new FormData()
      upstream.append('file', file)
      upstream.append('model', model)
      upstream.append('response_format', 'json')
      upstream.append('timestamp_granularities', 'segment')
      if (config.sttLanguage) upstream.append('language', config.sttLanguage)
      if (options.diarize) upstream.append('diarize', 'true')
      if (references !== null) upstream.append('speaker_references', references)
      return upstream
    }

    let attempts = 0
    let heard: VoxtralSegment[] | null = null
    let salvage: VoxtralSegment[] | null = null
    // IU's body limit: a chunk with its references over it would fail the same way every time.
    const fits = file.size + (references?.length ?? 0) <= config.sttMaxUploadBytes
    while (fits) {
      attempts++
      const result = await attempt(scope, form(), chunkSeconds)
      options.onProgress?.()
      if (result.ok) {
        heard = result.segments
        break
      }
      if (result.salvage && result.salvage.length > (salvage?.length ?? 0)) salvage = result.salvage
      if (!result.retryable || attempts >= 2) break
      await scope.deps.clock.sleep(RETRY_DELAY_MS)
    }

    if (heard === null && salvage !== null) {
      scope.log.warn('meeting chunk keeps a looping reply without its loop', { chunk: index, caller: scope.caller })
      heard = salvage
    }

    const found: TrackSegment[] = []
    if (heard !== null) {
      for (const s of heard) {
        const text = s.text.trim()
        if (text === '') continue
        found.push({ speaker: labelOf(index, s.speakerId), start: start + s.start, end: start + s.end, text })
      }
    } else {
      scope.log.warn('meeting chunk takes the fallback route', { chunk: index, attempts, caller: scope.caller })
      const parts = await fallbackParts(scope, file, end - start)
      options.onProgress?.()
      const speaker = options.diarize ? UNKNOWN_SPEAKER : options.label
      for (const part of parts) {
        if (part.text === '') continue
        found.push({ speaker, start: start + part.start, end: start + part.end, text: part.text, fallback: true })
      }
    }
    segments.push(...found)
    chunks.push({
      index,
      start: round2(start),
      end: round2(end),
      attempts,
      fallback: heard === null,
      segments: found.length,
    })
  }
  return { segments, chunks, totalSeconds: total }
}
