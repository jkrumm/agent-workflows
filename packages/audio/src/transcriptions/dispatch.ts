import { errorMessage, gatewayMediaHeaders, isAbort } from '../http.ts'
import type { AudioScope } from '../scope.ts'
import { synthConcurrent } from '../speech/core.ts'
import { measureFromOpenAiUsage } from '../usage.ts'

/** Carries a failed part's upstream response through `synthConcurrent`'s fail-fast throw. */
export class PartFailure extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly contentType: string,
  ) {
    super(`stt chunk failed: ${status}`)
  }
}

/** `{ text, usage, language }` of an upstream body. Non-JSON bodies (Whisper's rich formats) pass through as text. */
export function extractTextAndUsage(
  body: string,
  contentType: string,
): { text: string; usage: unknown; language: string | null } {
  if (!contentType.includes('application/json')) return { text: body, usage: null, language: null }
  const json = JSON.parse(body) as Record<string, unknown>
  return {
    text: typeof json.text === 'string' ? json.text : '',
    usage: json.usage ?? null,
    language: (typeof json.language === 'string' ? json.language : null) ?? firstLanguageCode(json.languages),
  }
}

/** The OpenAI transcribe model reports `languages: [{code}]` instead of a `language` string. */
function firstLanguageCode(languages: unknown): string | null {
  const first: unknown = Array.isArray(languages) ? languages[0] : undefined
  if (typeof first !== 'object' || first === null || !('code' in first)) return null
  return typeof first.code === 'string' ? first.code : null
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Strip a verbatim echo of `prompt` from `text` (OpenAI treats `prompt` as a preceding segment, and a collapsed chunk
 * can echo it). Only where it stands as its own sentence; the same words mid-sentence stay. Case-sensitive, no fuzz.
 */
export function stripPromptEcho(text: string, prompt: string): string {
  const core = prompt.trim().replace(/[.!?]+$/, '')
  if (!core || !text.includes(core)) return text
  const pattern = new RegExp(`(^\\s*|[.!?]\\s+)${escapeRegExp(core)}[.!?]?(?=\\s|$)`, 'g')
  if (!pattern.test(text)) return text
  // Until stable: the pattern consumes the preceding terminator, so back-to-back echoes need a second pass. Bounded.
  let out = text
  for (let i = 0; i < 10; i++) {
    const next = out.replace(pattern, (_match, lead: string) => lead)
    if (next === out) break
    out = next
  }
  return out.replace(/\s+/g, ' ').trim()
}

export interface UpstreamReply {
  status: number
  body: string
  contentType: string
  latencyMs: number
  /** Cut off by us: the provider may have billed it, so it is recorded with no cost. */
  costUnknown?: boolean
}

/** A 2xx whose body never arrived whole: the call may be billed. */
class ReplyLost extends Error {}

const withoutNames = (body: string, names: ReadonlyArray<FormDataEntryValue>): string =>
  names.reduce<string>(
    (out, name) =>
      out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(String(name))}(?![\\p{L}\\p{N}])`, 'gu'), '[name]'),
    body,
  )

export interface PostOptions {
  routeId: string
  /** The audio's length, which stretches the deadline; null when unknown. */
  seconds: number | null
  /** The caller records a call that threw; otherwise one that may be billed counts as unpriced. */
  recordsFailures?: boolean
}

/**
 * One `POST /audio/transcriptions`. A Voxtral request (`contextBias`) has a deadline, since the provider can hang for
 * minutes and then answer 500: past it, the reply is a made-up 504 of unknown cost, so retry and fallback run as they
 * do for any outage.
 */
export async function postTranscription(
  scope: AudioScope,
  form: FormData,
  { routeId, seconds, recordsFailures }: PostOptions,
): Promise<UpstreamReply> {
  const start = scope.deps.clock.now()
  const waitSeconds = Math.max(scope.config.sttDeadlineMinSeconds, (seconds ?? 0) / 10)
  const deadline = scope.route(routeId).contextBias ? new AbortController() : null
  const timer = deadline ? setTimeout(() => deadline.abort(), waitSeconds * 1000) : undefined
  let answered = false
  try {
    const res = await scope.deps.fetch(`${scope.config.transports.openaiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: gatewayMediaHeaders(scope),
      body: form,
      ...(deadline && { signal: deadline.signal }),
    })
    answered = res.ok
    const text = await res.text()
    return {
      status: res.status,
      // A provider's refusal can quote the request, and an error body is logged and recorded.
      body: res.ok ? text : withoutNames(text, form.getAll('context_bias')),
      contentType: res.headers.get('content-type') ?? '',
      latencyMs: scope.deps.clock.now() - start,
    }
  } catch (error) {
    if (deadline?.signal.aborted && !scope.signal?.aborted) {
      const message = `no answer within ${Math.round(waitSeconds)} s`
      return {
        status: 504,
        body: JSON.stringify({ error: { message, type: 'upstream_error' } }),
        contentType: 'application/json',
        latencyMs: scope.deps.clock.now() - start,
        costUnknown: true,
      }
    }
    const aborted = scope.signal?.aborted === true || isAbort(error)
    if (!recordsFailures && (aborted || answered)) scope.cutOff()
    throw answered && !aborted ? new ReplyLost(errorMessage(error), { cause: error }) : error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Records a call that threw as a failed one: not billed, unless its answer had already started or a cancel cut it,
 * which leaves its cost unknown.
 */
export function recordNoReply(scope: AudioScope, routeId: string, error: unknown, cutSeconds: number | null): void {
  const costUnknown = error instanceof ReplyLost || scope.signal?.aborted === true || isAbort(error)
  const none = { status: 0, body: '', contentType: '', latencyMs: 0, costUnknown }
  record(scope, routeId, none, null, null, cutSeconds, errorMessage(error))
}

export interface TranscribePartsOptions {
  parts: File[]
  /** The requested route; each part tries it first. */
  routeId: string
  /** The route a part retries on alone when its own attempt hits `isModelUnavailable`. */
  fallbackRouteId: string | null
  isModelUnavailable: (status: number) => boolean
  /** The upstream form for one part attempt (always plain json). */
  buildUpstream: (routeId: string, part: File) => FormData
  /** Seconds of each part (from the cuts): per-minute pricing when the reply carries no duration. */
  partSeconds?: (index: number) => number | null
  /**
   * Record a request that got no answer as a failed call. Off for the door, whose run reads a call that threw without a
   * record as unpriced, since it may have been billed.
   */
  recordNoReply?: boolean
}

/**
 * Every part concurrently (`sttChunkConcurrency` wide). A part that hits an outage retries THAT PART ALONE on the
 * fallback: a whole-set retry would re-send and re-bill parts that already succeeded. Every HTTP call made is one usage
 * event. Throws `PartFailure` when a part (and its fallback) failed.
 */
export async function transcribeParts(
  scope: AudioScope,
  opts: TranscribePartsOptions,
): Promise<{ text: string; texts: string[]; usedFallback: boolean }> {
  let usedFallback = false
  const texts = await synthConcurrent(scope.config.sttChunkConcurrency, opts.parts, async (part, index) => {
    let routeId = opts.routeId
    const seconds = opts.partSeconds?.(index) ?? null
    const send = async (): Promise<UpstreamReply> => {
      try {
        return await postTranscription(scope, opts.buildUpstream(routeId, part), {
          routeId,
          seconds,
          ...(opts.recordNoReply && { recordsFailures: true }),
        })
      } catch (error) {
        if (opts.recordNoReply) recordNoReply(scope, routeId, error, seconds)
        throw error
      }
    }
    let reply = await send()
    const failed = (r: UpstreamReply) => r.status < 200 || r.status >= 300
    if (failed(reply) && opts.isModelUnavailable(reply.status) && opts.fallbackRouteId) {
      scope.log.warn('stt chunk upstream unavailable; retrying this part on fallback', {
        model: scope.route(routeId).model,
        fallback: scope.route(opts.fallbackRouteId).model,
        status: reply.status,
        caller: scope.caller,
      })
      record(scope, routeId, reply, null, null, seconds)
      routeId = opts.fallbackRouteId
      usedFallback = true
      reply = await send()
    }
    if (failed(reply)) {
      record(scope, routeId, reply, null, null, seconds)
      throw new PartFailure(reply.status, reply.body, reply.contentType)
    }
    const read = readReply(scope, routeId, reply, null, seconds)
    if ('failure' in read) throw new PartFailure(502, JSON.stringify(read.failure), 'application/json')
    return read.text
  })
  return { text: texts.join(' '), texts, usedFallback }
}

/**
 * One transcription usage event. Seconds for per-minute pricing: the probed duration of the whole upload wins (legacy),
 * then the reply's own (`prompt_audio_seconds`, `{type: duration}`), then the part's cut length.
 */
export function record(
  scope: AudioScope,
  routeId: string,
  reply: UpstreamReply,
  usage: unknown,
  probedSeconds: number | null = null,
  cutSeconds: number | null = null,
  errorText: string | null = null,
): void {
  const ok = reply.status >= 200 && reply.status < 300
  const measure = measureFromOpenAiUsage(usage)
  scope.call({
    endpoint: 'transcriptions',
    routeId,
    model: scope.route(routeId).model,
    status: reply.status,
    latencyMs: reply.latencyMs,
    ...measure,
    ...(reply.costUnknown && { costUnknown: true }),
    // A probe that failed reports 0: that is no measurement, never a free call.
    audioSeconds: positive(probedSeconds) ?? positive(measure.audioSeconds) ?? positive(cutSeconds),
    errorText: errorText ?? (ok ? null : reply.body.slice(0, 500)),
  })
}

const positive = (n: number | null | undefined): number | null => (typeof n === 'number' && n > 0 ? n : null)

export interface ReadFailure {
  error: { message: string; type: 'upstream_error' }
}

/**
 * A 2xx reply read into `{ text, language }` and recorded, billed or not. A body that cannot be read is still a billed
 * call: it is recorded first (priced from the duration we know, else unknown), then answered as a 502.
 */
export function readReply(
  scope: AudioScope,
  routeId: string,
  reply: UpstreamReply,
  probedSeconds: number | null,
  cutSeconds: number | null = null,
): { text: string; language: string | null } | { failure: ReadFailure } {
  try {
    const { text, usage, language } = extractTextAndUsage(reply.body, reply.contentType)
    record(scope, routeId, reply, usage, probedSeconds, cutSeconds)
    return { text, language }
  } catch {
    const message = `upstream ${scope.route(routeId).model} answered ${reply.status} with an unreadable body`
    record(scope, routeId, reply, null, probedSeconds, cutSeconds, `${message}: ${reply.body.slice(0, 300)}`)
    return { failure: { error: { message, type: 'upstream_error' } } }
  }
}
