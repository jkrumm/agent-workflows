import { CALLER_USAGE, type CallHeaders, gatewayHeaders } from './gateway.ts'
import type { AudioScope } from './scope.ts'

export interface RawResponse {
  status: number
  body: string
  /** The gateway's `x-agw-request-id` of this response; a balance refusal's names the call a route fallback replaces. */
  requestId?: string
}

const requestIdOf = (res: Response): { requestId?: string } => {
  const requestId = res.headers.get('x-agw-request-id')
  return requestId ? { requestId } : {}
}

/** Upper bound on a server-requested retry delay, so a bogus hint cannot stall a caller. */
const MAX_RETRY_DELAY_MS = 15_000

/** A delay in seconds as non-negative ms, or null when it is blank, not a number, or overflows. */
function secondsToMs(value: unknown): number | null {
  if (typeof value === 'string' ? value.trim() === '' : typeof value !== 'number') return null
  const ms = Number(value) * 1000
  return Number.isFinite(ms) ? Math.max(0, ms) : null
}

/** An RFC 9110 Retry-After value: delay-seconds or an HTTP-date. Blank is absent. */
function parseRetryAfter(value: string, now: number): number | null {
  if (value.trim() === '') return null
  const seconds = secondsToMs(value)
  if (seconds !== null) return seconds
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

/** The server's retry hint from the `Retry-After` header alone, in ms, or null. */
function retryHintFromHeaders(headers: Headers, now = Date.now()): number | null {
  const header = headers.get('retry-after')
  return header === null ? null : parseRetryAfter(header, now)
}

/** The hint from a 429/503 body: a `retry_after` JSON field, else Replicate's "resets in ~30s" prose. */
export function retryHintFromBody(body: string): number | null {
  try {
    const field = (JSON.parse(body) as { retry_after?: unknown } | null)?.retry_after
    if (field !== undefined && field !== null && field !== '') {
      const ms = secondsToMs(field)
      if (ms !== null) return ms
    }
  } catch {
    // not JSON: the prose form below
  }
  const prose = /resets in\s*~?\s*([\d.]+)\s*s/i.exec(body)
  return secondsToMs(prose?.[1])
}

/** Header first, then the body. */
export function retryHintMs(headers: Headers, body: string): number | null {
  return retryHintFromHeaders(headers) ?? retryHintFromBody(body)
}

const RETRY_HINT_BODY_TIMEOUT_MS = 2_000
const RETRY_HINT_BODY_MAX_BYTES = 65_536

/**
 * Read a 429/503 body for its retry hint, bounded in time and bytes. Only a body read to its end within both bounds
 * is parsed (a fragment's `retry_after` could be cut mid-token); otherwise the stream is cancelled and the result is
 * null. Never throws.
 */
export async function readBodyHint(
  res: Response,
  timeoutMs = RETRY_HINT_BODY_TIMEOUT_MS,
  maxBytes = RETRY_HINT_BODY_MAX_BYTES,
): Promise<number | null> {
  const body = res.body
  if (!body) return null
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    body.cancel().catch(() => {})
    return null
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = body.getReader()
  } catch {
    return null
  }
  const decoder = new TextDecoder()
  const timedOut = Symbol('timeout')
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof timedOut>((resolve) => {
    timer = setTimeout(() => resolve(timedOut), timeoutMs)
  })
  const deadlineAt = Date.now() + timeoutMs
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      // A source answering every read with an empty chunk could starve the timer, so the clock is checked too.
      if (Date.now() >= deadlineAt) break
      const result = await Promise.race([reader.read(), deadline])
      if (result === timedOut || Date.now() >= deadlineAt) break
      if (result.done) {
        text += decoder.decode()
        return retryHintFromBody(text)
      }
      bytes += result.value.byteLength
      if (bytes > maxBytes) break
      text += decoder.decode(result.value, { stream: true })
    }
  } catch {
    // unreadable body: the fixed backoff
  } finally {
    clearTimeout(timer)
  }
  // Fire and forget: a stream whose cancel() never settles must not hold the retry.
  reader.cancel().catch(() => {})
  return null
}

/** The wait before retrying a 429/503: the server's hint (header first; the body only without one), capped. */
export async function throttleDelay(res: Response, attempt: number): Promise<number> {
  const headerHint = retryHintFromHeaders(res.headers)
  if (headerHint !== null) res.body?.cancel().catch(() => {})
  const hint = headerHint ?? (await readBodyHint(res))
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(500 * attempt, hint ?? 0))
}

/**
 * An abort is final, whoever's signal it was: the caller's `init.signal`, or one the fetch port merged in (the door
 * binds every upstream call to its client's connection). Retrying it would bill calls nobody waits for.
 */
export const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'

/** A refused connection is the one transport failure that proves the request never left. */
export const isRefused = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED'
}

/**
 * fetch with backoff on 503/429 (honouring the server's hint) and on transport failures (a reset or a socket closed
 * mid-body is as transient as a 503). The last attempt's error propagates; an abort is never retried.
 * `repeatable` says which transport failures may be sent again (default: all). A create that bills passes
 * `isRefused`: any other failure may have reached the vendor.
 *
 * `final` sees a 503/429 reply before it is retried: when it says so, the reply is returned at once. A 503 whose body
 * names an exhausted balance is not transient, and sending it again three times would only delay the fallback.
 */
export async function rawFetch(
  scope: AudioScope,
  url: string,
  init: RequestInit,
  attempts = 3,
  final?: (reply: RawResponse) => boolean,
  repeatable: (error: unknown) => boolean = () => true,
): Promise<RawResponse> {
  const { fetch, clock } = scope.deps
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (scope.signal?.aborted) throw scope.signal.reason
    let answered = false
    try {
      const res = await fetch(url, init)
      answered = res.ok
      if ((res.status === 503 || res.status === 429) && attempt < attempts) {
        if (final) {
          const reply = { status: res.status, body: await res.text(), ...requestIdOf(res) }
          if (final(reply)) return reply
          scope.retried()
          const hint = retryHintFromHeaders(res.headers) ?? retryHintFromBody(reply.body)
          await clock.sleep(Math.min(MAX_RETRY_DELAY_MS, Math.max(500 * attempt, hint ?? 0)))
          continue
        }
        scope.retried()
        await clock.sleep(await throttleDelay(res, attempt))
        continue
      }
      return { status: res.status, body: await res.text(), ...requestIdOf(res) }
    } catch (error) {
      if (attempt >= attempts || init.signal?.aborted || isAbort(error) || !repeatable(error)) {
        // A call cut off, or a 2xx whose body never arrived, may be billed, so the request reads unknown. An answered
        // failure counts only when repeatable: a create that must not be sent again is recorded by its caller.
        if (init.signal?.aborted || isAbort(error) || (answered && repeatable(error))) scope.cutOff()
        throw error
      }
      // The abandoned 2xx may be billed; a GET is a poll of a prediction its create already accounts for.
      if (answered && init.method !== 'GET') scope.cutOff()
      scope.retried()
      await clock.sleep(1000 * attempt)
    }
  }
  throw new Error('unreachable')
}

/**
 * Headers for a text call on the gateway: the bearer and the step's attribution. The gateway writes the usage row of
 * these calls itself. `refused`: on a route-fallback call, the request id of the balance refusal it replaces
 * (`x-agw-route-fallback`). `call`: the route id and effort of the call (`x-agw-route`, `x-agw-effort`).
 */
export const gatewayTextHeaders = (
  scope: AudioScope,
  extra: Record<string, string> = {},
  refused?: string,
  call: CallHeaders = {},
): Record<string, string> => ({
  ...gatewayHeaders(
    refused && scope.attribution ? { ...scope.attribution, routeFallback: refused } : scope.attribution,
    call,
  ),
  ...extra,
  authorization: `Bearer ${scope.config.transports.token}`,
})

/**
 * Headers for a media call (TTS, ElevenLabs predictions and polls, transcriptions): the same, plus `x-agw-usage:
 * caller`, since these are priced per minute, per character or per image and only agw can price them.
 */
export const gatewayMediaHeaders = (
  scope: AudioScope,
  extra: Record<string, string> = {},
  call: CallHeaders = {},
): Record<string, string> => ({
  ...gatewayTextHeaders(scope, extra, undefined, call),
  ...CALLER_USAGE,
})

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
