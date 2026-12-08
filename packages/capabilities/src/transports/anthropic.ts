import { z } from 'zod'
import { type Env, gatewayConfig } from './config.ts'
import { gatewayHeaders } from './headers.ts'
import { Attempt, DEFAULTS, failedResponse, type HttpOptions, readJson, requestFailure, withRetries } from './http.ts'
import type { AttemptUsage, ChatPort, ChatRequest, ChatResult, OnUsage } from './port.ts'

const ANTHROPIC_VERSION = '2023-06-01'

const count = z.number().nullish()
const usageSchema = z.object({
  input_tokens: count,
  output_tokens: count,
  cache_read_input_tokens: count,
  cache_creation_input_tokens: count,
  /** The split of `cache_creation_input_tokens` by TTL; the 1 h part is priced at its own rate. */
  cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }).nullish(),
  cost: count,
})
const messageSchema = z.object({
  model: z.string().nullish(),
  stop_reason: z.string().nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().nullish() })),
  usage: usageSchema.nullish(),
})

/**
 * The native Messages route on the gateway, which pays it from a Claude credit pool or IU. One non-streamed request
 * under a hang guard (the agent-limits fallback for a client that cannot stream), never a budget. Thinking is
 * `adaptive` with the route's effort, `disabled` at effort `none` (the model thinks by default when the field is absent),
 * and absent when the route has no effort: models without effort get a plain request.
 * A request with a `jsonSchema` adds `output_config.format` (`json_schema`), next to the effort when there is one.
 * Every request carries `x-agw-fallback: none`: with no credit left the gateway answers 402 (balance), so the call
 * moves to the route's own fallback, never onto IU's Claude.
 * Prompt caching: a `system` goes out as one block marked `ephemeral`, and `cacheBreaks` cuts the prompt into text
 * blocks, each block that ends at an offset marked as a cache breakpoint (`textBlocks`).
 */
export function anthropicWire(options: HttpOptions & { env?: Env } = {}): ChatPort {
  const doFetch = options.fetch ?? fetch
  return {
    complete: async (request, signal, onUsage) => {
      const { token, anthropicBase } = gatewayConfig(options.env ?? process.env)
      const payload = JSON.stringify(body(request))
      return withRetries(options, signal, async () => {
        let res: Response
        try {
          res = await doFetch(`${anthropicBase}/v1/messages`, {
            method: 'POST',
            headers: {
              ...gatewayHeaders(request.attribution, { route: request.route, effort: request.effort }),
              authorization: `Bearer ${token}`,
              'anthropic-version': ANTHROPIC_VERSION,
              'content-type': 'application/json',
              'x-agw-fallback': 'none',
            },
            body: payload,
            signal: AbortSignal.any([signal, AbortSignal.timeout(options.hangGuardMs ?? DEFAULTS.hangGuardMs)]),
          })
        } catch (error) {
          if (error instanceof Attempt) throw error
          throw requestFailure(error)
        }
        if (!res.ok) throw await failedResponse(res, 'anthropic')
        return readMessage(await readJson(res, 'anthropic'), request.model, onUsage)
      })
    },
  }
}

function body(request: ChatRequest) {
  // Haiku 5.5 thinks when `thinking` is absent (probed 2026-11-16, docs/gateway.md §Thinking): effort `none` says so.
  const thinking =
    request.effort === undefined ? undefined : request.effort === 'none' ? { type: 'disabled' } : { type: 'adaptive' }
  const effort = request.effort !== undefined && request.effort !== 'none' ? request.effort : undefined
  return {
    model: request.model,
    max_tokens: request.maxOutputTokens,
    messages: [{ role: 'user', content: userContent(request) }],
    ...(request.system?.trim() ? { system: [{ type: 'text', text: request.system, cache_control: EPHEMERAL }] } : {}),
    ...(thinking ? { thinking } : {}),
    ...(effort || request.jsonSchema
      ? {
          output_config: {
            ...(effort ? { effort } : {}),
            ...(request.jsonSchema ? { format: { type: 'json_schema', schema: request.jsonSchema } } : {}),
          },
        }
      : {}),
  }
}

const EPHEMERAL = { type: 'ephemeral' } as const
const MAX_CACHE_BREAKS = 2

function userContent(request: ChatRequest) {
  if (request.images?.length) {
    return [
      ...request.images.map((image) => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mime, data: image.base64 },
      })),
      { type: 'text', text: request.prompt },
    ]
  }
  return request.cacheBreaks?.length ? textBlocks(request.prompt, request.cacheBreaks) : request.prompt
}

function textBlocks(prompt: string, breaks: number[]) {
  if (breaks.length > MAX_CACHE_BREAKS) {
    throw new Error(`cacheBreaks takes at most ${MAX_CACHE_BREAKS} offsets, got ${breaks.length}`)
  }
  breaks.forEach((offset, i) => {
    const previous = breaks[i - 1] ?? 0
    if (!Number.isInteger(offset) || offset <= previous || offset >= prompt.length) {
      throw new Error(
        `cacheBreaks must ascend strictly inside the prompt (0 < offset < ${prompt.length}), got ${offset}`,
      )
    }
  })
  const blocks: { type: 'text'; text: string; cache_control?: typeof EPHEMERAL }[] = []
  let start = 0
  for (const offset of breaks) {
    blocks.push({ type: 'text', text: prompt.slice(start, offset), cache_control: EPHEMERAL })
    start = offset
  }
  blocks.push({ type: 'text', text: prompt.slice(start) })
  return blocks
}

function toUsage(usage: z.output<typeof usageSchema>, model: string): AttemptUsage {
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const split1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  // Without the total, the split is the writes (as `costFromUsage` reads it); a 1 h part never exceeds a total.
  const cacheWrite =
    usage.cache_creation_input_tokens ?? split1h + (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0)
  const cacheWrite1h = Math.min(split1h, cacheWrite)
  return {
    model,
    // Thinking tokens are inside `output_tokens` on this wire and not reported separately.
    tokens: {
      input: (usage.input_tokens ?? 0) + cacheRead + cacheWrite,
      output: usage.output_tokens ?? 0,
      cacheRead,
      cacheWrite,
      ...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
      reasoning: 0,
    },
    cost: typeof usage.cost === 'number' && usage.cost >= 0 ? usage.cost : null,
  }
}

function readMessage(json: unknown, requested: string, onUsage: OnUsage | undefined): ChatResult {
  const parsed = messageSchema.safeParse(json)
  if (!parsed.success) {
    // A 200 whose body does not fit still billed whatever its `usage` says.
    const usage = usageSchema.safeParse((json as { usage?: unknown } | null)?.usage)
    if (usage.success) onUsage?.(toUsage(usage.data, requested))
    throw new Attempt('anthropic returned an unreadable Messages body', false)
  }
  const { content, usage, stop_reason: stopReason } = parsed.data
  const model = parsed.data.model ?? requested
  if (usage) onUsage?.(toUsage(usage, model))
  const stop =
    stopReason === 'max_tokens'
      ? 'length'
      : stopReason === 'end_turn' || stopReason === 'stop_sequence'
        ? 'complete'
        : 'other'
  return {
    text: content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('')
      .trim(),
    stop,
    ...(stop === 'other' ? { stopDetail: stopReason ?? 'none' } : {}),
    model,
  }
}
