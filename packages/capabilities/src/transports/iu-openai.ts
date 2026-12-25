import { z } from 'zod'
import { splitAtBreaks } from './cache-breaks.ts'
import { type Env, gatewayConfig } from './config.ts'
import { gatewayHeaders } from './headers.ts'
import { Attempt, DEFAULTS, failedResponse, type HttpOptions, requestFailure, withRetries } from './http.ts'
import { isStrictCompatible } from './json-schema.ts'
import type { AttemptUsage, ChatPort, ChatRequest, ChatResult, OnUsage, Tokens } from './port.ts'

const chunkSchema = z.object({
  model: z.string().nullish(),
  choices: z
    .array(
      z.object({ delta: z.object({ content: z.string().nullish() }).nullish(), finish_reason: z.string().nullish() }),
    )
    .nullish(),
  usage: z.unknown().nullish(),
})

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}

/**
 * `prompt_tokens` includes cached tokens and writes, and `completion_tokens` includes reasoning, as the wire reports them.
 * `cache_write_tokens` is the prefix a breakpoint wrote to the cache this call (priced at the rate's `cacheWritePerM`).
 */
function readUsage(raw: unknown): { tokens: Tokens; cost: number | null } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const cacheWrite = count(obj(u.prompt_tokens_details).cache_write_tokens)
  return {
    tokens: {
      input: count(u.prompt_tokens),
      output: count(u.completion_tokens),
      cacheRead: count(obj(u.prompt_tokens_details).cached_tokens),
      ...(cacheWrite > 0 ? { cacheWrite } : {}),
      reasoning: count(obj(u.completion_tokens_details).reasoning_tokens),
    },
    cost: typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null,
  }
}

/**
 * IU's OpenAI-compatible chat completions through the gateway, streamed with `include_usage`. Idle watchdog only: the call
 * is aborted after `idleTimeoutMs` without a chunk, never for taking long. `reasoning_effort` is sent
 * only when the route has an effort other than `none`; no `temperature` is ever sent (reasoning models
 * reject it and IU relays that as a retryable 503).
 */
export function iuOpenai(options: HttpOptions & { env?: Env } = {}): ChatPort {
  const doFetch = options.fetch ?? fetch
  return {
    complete: async (request, signal, onUsage) => {
      const { token, openaiBase } = gatewayConfig(options.env ?? process.env)
      return withRetries(options, signal, async () => {
        const payload = JSON.stringify(body(request))
        const idle = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const arm = () => {
          clearTimeout(timer)
          timer = setTimeout(() => idle.abort(), options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs)
        }
        let responded = false
        try {
          arm()
          const res = await doFetch(`${openaiBase}/chat/completions`, {
            method: 'POST',
            headers: {
              ...gatewayHeaders(request.attribution, { route: request.route, effort: request.effort }),
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: payload,
            signal: AbortSignal.any([signal, idle.signal]),
          })
          responded = true
          if (!res.ok) throw await failedResponse(res, 'iu-openai')
          return await readStream(res, request.model, arm, onUsage)
        } catch (error) {
          if (idle.signal.aborted && !signal.aborted) {
            throw new Attempt(
              `iu-openai stream idle for ${options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs}ms with no token`,
              false,
            )
          }
          if (error instanceof Attempt) throw error
          throw requestFailure(error, responded)
        } finally {
          clearTimeout(timer)
        }
      })
    },
  }
}

/**
 * The models proven to take a strict `json_schema` on IU's chat endpoint: the GPT models (measured 2026-11-02: Luna and
 * Terra enforce it). The DeepSeek model behind Requesty answers 503 "response_format type is unavailable". A model is
 * added here after a live probe, never by family.
 */
const takesJsonSchema = (model: string) => model.startsWith('gpt-')

/**
 * Strict `json_schema` where the model takes it (`takesJsonSchema`) and the schema's every property is required (strict
 * mode answers 400 to an optional one). Anything else asks for JSON syntax only.
 */
function responseFormat(request: ChatRequest) {
  const { jsonSchema } = request
  if (jsonSchema && takesJsonSchema(request.model) && isStrictCompatible(jsonSchema)) {
    return {
      response_format: { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: jsonSchema } },
    }
  }
  return jsonSchema || request.json ? { response_format: { type: 'json_object' } } : {}
}

/**
 * The models that take explicit cache breakpoints on IU's chat endpoint: the GPT-6 family (probed 2026-12-18 on its two
 * text models: the prefix was written at the marked part and read on the next calls). GPT-5.6 and later cache only at a
 * breakpoint: the end of the latest user message, the end of the initial system block when it is 1,024 tokens or more, or
 * one marked here. A prefix that ends mid-message, such as a fixed rulebook and case file ahead of a per-request tail, reads
 * nothing without one. A family is added here after a live probe of its models.
 */
const takesCacheBreakpoints = (model: string) => model.startsWith('gpt-6')

const EXPLICIT = { mode: 'explicit' } as const

/**
 * The user turn. With `cacheBreaks` (no pictures, a model that takes them) the prompt goes as text parts cut at the offsets,
 * each ahead of a breakpoint marked `explicit`, and the request switches the cache to explicit-only: only the marked
 * prefixes are written, so the per-request tail after the last one is never charged a cache write.
 */
function body(request: ChatRequest) {
  const breaks = !request.images?.length && takesCacheBreakpoints(request.model) ? request.cacheBreaks : undefined
  const pieces = breaks?.length ? splitAtBreaks(request.prompt, breaks) : null
  const content = request.images?.length
    ? [
        ...request.images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.mime};base64,${image.base64}` },
        })),
        { type: 'text', text: request.prompt },
      ]
    : pieces
      ? pieces.map((text, i) => ({
          type: 'text',
          text,
          ...(i < pieces.length - 1 ? { prompt_cache_breakpoint: EXPLICIT } : {}),
        }))
      : request.prompt
  return {
    model: request.model,
    messages: [...(request.system ? [{ role: 'system', content: request.system }] : []), { role: 'user', content }],
    ...(pieces ? { prompt_cache_options: EXPLICIT } : {}),
    // Reasoning tokens count against this ceiling.
    max_completion_tokens: request.maxOutputTokens,
    ...(request.effort && request.effort !== 'none' ? { reasoning_effort: request.effort } : {}),
    ...responseFormat(request),
    stream: true,
    stream_options: { include_usage: true },
  }
}

async function readStream(
  res: Response,
  requested: string,
  onChunk: () => void,
  onUsage: OnUsage | undefined,
): Promise<ChatResult> {
  if (!res.body) throw new Attempt('iu-openai response had no body', true)
  let text = ''
  let finish: string | null | undefined
  let model = requested
  let usage: ReturnType<typeof readUsage>
  const decoder = new TextDecoder()
  const reader = res.body.getReader()
  let buffer = ''
  const line = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice('data:'.length).trim()
    if (!payload || payload === '[DONE]') return
    let json: unknown
    try {
      json = JSON.parse(payload)
    } catch {
      throw new Attempt('iu-openai sent a malformed stream chunk', true)
    }
    const chunk = chunkSchema.safeParse(json)
    if (!chunk.success) throw new Attempt('iu-openai sent an unreadable stream chunk', true)
    if (chunk.data.model) model = chunk.data.model
    const choice = chunk.data.choices?.[0]
    if (choice?.delta?.content) text += choice.delta.content
    if (choice?.finish_reason) finish = choice.finish_reason
    if (chunk.data.usage) usage = readUsage(chunk.data.usage)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      onChunk()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const l of lines) line(l)
    }
    line(buffer + decoder.decode())
    // Every complete stream ends with a finish chunk; without one the connection was cut mid-answer.
    if (!finish) throw new Attempt('iu-openai stream ended without a finish reason', true)
  } finally {
    // A bad chunk leaves the body unread: drop it before the retry opens another stream. A no-op once it is read.
    await reader.cancel().catch(() => undefined)
    // Billed whether the stream finished or not.
    if (usage) onUsage?.({ model, ...usage } satisfies AttemptUsage)
  }
  const stop = finish === 'length' ? 'length' : finish === 'stop' ? 'complete' : 'other'
  return { text: text.trim(), stop, ...(stop === 'other' ? { stopDetail: finish } : {}), model }
}
