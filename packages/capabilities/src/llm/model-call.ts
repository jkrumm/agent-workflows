import {
  canonicalModel,
  costFromUsage,
  type Effort,
  FallbackFailedError,
  fallbackRoute,
  type ResolvedRoute,
  type RouteId,
  RouteOverrideError,
  resolveRoute,
  UnknownRouteError,
} from '@agent-workflows/routes'
import type { z } from 'zod'
import type { Ctx, Usage } from '../context.ts'
import { BALANCE_FALLBACK_WARNING } from './fallback-warn.ts'
import { CapabilityError, causeOf, fail } from '../errors.ts'
import type { Env } from '../transports/config.ts'
import { isBalanceError, isOutageError, refusedRequestId } from '../transports/http.ts'
import { type JsonSchema, toJsonSchema } from '../transports/json-schema.ts'
import type { AttemptUsage, ChatRequest, ChatResult, GatewayTransports, Tokens } from '../transports/port.ts'

/** What the model-backed capabilities are built from. Handlers close over it; `ctx` stays `{ signal, addUsage, attribution? }`. */
export interface LlmDeps {
  transports: GatewayTransports
  /** Where `AGW_VOICE_PATH` is read from. Default `process.env`. */
  env?: Env
  /** Where a fallback is reported. Default `console.warn`. */
  warn?: (message: string, meta: Record<string, unknown>) => void
}

/** Reasoning tokens count against the ceiling, so a route with effort and no ceiling gets room to think. */
const DEFAULT_MAX_OUTPUT = 8_192
const DEFAULT_MAX_OUTPUT_WITH_EFFORT = 32_000
/** How much of a rejected answer is echoed back on the re-ask: enough to repair, bounded. */
const RETRY_ECHO_CHARS = 4_000
const MAX_ATTEMPTS = 2

/**
 * The route the call runs on: the table with the calling run's arm applied (`ctx.arm.routes`), the plain table outside
 * an armed run. A bad patch is `NOT_CONFIGURED` (admission validated it, so only an untyped caller gets here).
 */
export function resolve(routeId: RouteId, ctx?: Pick<Ctx, 'arm'>): ResolvedRoute {
  try {
    return resolveRoute(routeId, ctx?.arm?.routes)
  } catch (error) {
    if (error instanceof UnknownRouteError || error instanceof RouteOverrideError) {
      throw new CapabilityError('NOT_CONFIGURED', error.message, undefined, { cause: error })
    }
    throw error
  }
}

/**
 * A reported attempt as a `Usage`; `undefined` stands for a call the provider returned no usage for. The model is the
 * canonical id (the provider's echo may carry a prefix, a snapshot date or `[1m]`); `route` is the route it was resolved from.
 */
export function toUsage(route: ResolvedRoute, model: string, attempt: AttemptUsage | undefined): Usage {
  const none: Tokens = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  const { cacheWrite1h, ...tokens } = attempt?.tokens ?? none
  const cost = costFromUsage(
    route.wire,
    attempt
      ? {
          cost: attempt.cost,
          // `tokens.input` counts cache reads and writes, as `prompt_tokens` does.
          prompt_tokens: tokens.input,
          completion_tokens: tokens.output,
          cache_read_input_tokens: tokens.cacheRead,
          cache_creation_input_tokens: tokens.cacheWrite ?? 0,
          // The 1 h part of the writes, priced at the 1 h rate; the rest stays 5 m.
          ...(cacheWrite1h ? { cache_creation: { ephemeral_1h_input_tokens: cacheWrite1h } } : {}),
        }
      : null,
    route.rate,
  )
  // `cacheWrite1h` only prices the call: a usage row's `cacheWrite` is the total, as the run record sums it.
  return {
    model: canonicalModel(attempt?.model ?? model),
    route: route.id,
    tokens,
    cost: cost.usd,
    costSource: cost.source,
  }
}

/** The error for an unusable answer, or null when `result.text` can be used. A `raw` caller judges with it itself. */
export function contentFailure(
  route: ResolvedRoute,
  result: Pick<ChatResult, 'text' | 'stop' | 'stopDetail'>,
): CapabilityError | null {
  if (result.stop === 'length') {
    const reason = result.text ? 'truncated' : 'starved'
    const why =
      reason === 'starved'
        ? 'reasoning used the whole output allowance and no answer came back'
        : 'the answer stops mid-way'
    return fail('OUTPUT_TRUNCATED', `${route.id}: output hit the ceiling, ${why}`, { reason })
  }
  if (!result.text) {
    return fail(
      'UPSTREAM_ERROR',
      `${route.id}: the model returned no text (stop: ${result.stopDetail ?? result.stop})`,
      {},
    )
  }
  if (result.stop === 'other') {
    return fail(
      'UPSTREAM_ERROR',
      `${route.id}: the model stopped with "${result.stopDetail}", the answer is not complete`,
      {},
    )
  }
  return null
}

export interface CompleteArgs {
  routeId: RouteId
  system?: string
  prompt: string
  /** Pictures that go with the prompt (see `ChatRequest.images`). */
  images?: ChatRequest['images']
  /** Cache breakpoints in `prompt` (see `ChatRequest.cacheBreaks`); the Messages wire and the chat wire's GPT models send them, the others ignore them. */
  cacheBreaks?: number[]
  json?: boolean
  /** The answer's JSON Schema (`toJsonSchema`); goes to the wire as structured output. `completeJson` derives it from its zod `schema`. */
  jsonSchema?: JsonSchema
  ctx: Ctx
  /** The call's effort, over the primary route's. A fallback always runs at its own route's effort. */
  effort?: Effort
  /** Hand back what came, unusable or not (`stop` says how it ended): the caller judges the answer itself. */
  raw?: boolean
}

export type Completion = Pick<ChatResult, 'text' | 'model' | 'stop' | 'stopDetail'> & { route: ResolvedRoute }

/**
 * One completion through the route's wire. Every billed call is reported to `ctx.addUsage`, failures included, under the
 * model that actually ran. A provider-balance failure (`isBalanceError`) moves the call once to the route's fallback;
 * the primary is never retried for it. So does an outage (`isOutageError`): the transport's retries ran out on a 502,
 * 503 or 504, or on a connection that never reached the vendor. When the fallback fails too, the caller sees an `UPSTREAM_ERROR` with data
 * `{ reason: 'fallback_failed' }` whose `cause` is the fallback's error (`FallbackFailedError`): the fallback ran and was
 * billed for its own failure, so the primary's balance refusal is not rethrown (`isBalanceError` is false on it).
 * `start` pins the route to call (a re-ask stays on the route that answered); a fallback route has no fallback.
 */
export async function complete(deps: LlmDeps, args: CompleteArgs, start?: ResolvedRoute): Promise<Completion> {
  const route = start ?? resolve(args.routeId, args.ctx)
  try {
    return await completeOn(deps, route, args)
  } catch (error) {
    const fallback = fallbackRoute(route)
    if (!fallback) throw error
    const unavailable = isOutageError(error)
    if (!unavailable && !isBalanceError(error)) throw error
    const warn = deps.warn ?? ((message, meta) => console.warn(message, meta))
    warn(unavailable ? 'provider unavailable; falling back' : BALANCE_FALLBACK_WARNING, {
      route: route.id,
      from: route.model,
      to: fallback.model,
    })
    const refused = refusedRequestId(error)
    try {
      return await completeOn(deps, fallback, args, refused)
    } catch (fallbackError) {
      warn('fallback failed', {
        route: route.id,
        model: fallback.model,
        error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      })
      if (args.ctx.signal.aborted) throw fallbackError
      const failure = new FallbackFailedError({
        route: route.id,
        primaryModel: route.model,
        fallbackModel: fallback.model,
        ...(refused ? { primaryRequestId: refused } : {}),
        ...(unavailable ? { unavailable } : {}),
        cause: fallbackError,
      })
      throw new CapabilityError('UPSTREAM_ERROR', failure.message, { reason: failure.reason }, { cause: fallbackError })
    }
  }
}

/**
 * `refused`: set on the fallback call, the gateway's request id of the primary's balance refusal. The call then carries it
 * as `x-agw-route-fallback`, so its row joins the refusal; a call with no attribution (outside a run) or no id sends none.
 */
async function completeOn(
  deps: LlmDeps,
  route: ResolvedRoute,
  args: CompleteArgs,
  refused?: string,
): Promise<Completion> {
  const port =
    route.wire === 'iu-openai'
      ? deps.transports.openai
      : route.wire === 'anthropic'
        ? deps.transports.anthropic
        : undefined
  if (!port) {
    throw fail('NOT_CONFIGURED', `${route.id}: wire "${route.wire}" is not a single-call text wire`)
  }
  // The adapter reports every attempt that came back with usage, failed ones included. A call that
  // returned none is still a call: report it with unknown tokens and cost.
  let reported = 0
  // A caller's effort is meant for the primary: a fallback runs at its own route's.
  const effort = route.isFallback ? route.effort : (args.effort ?? route.effort)
  const result = await port
    .complete(
      {
        model: route.model,
        route: route.id,
        system: args.system,
        prompt: args.prompt,
        ...(args.images ? { images: args.images } : {}),
        ...(args.cacheBreaks ? { cacheBreaks: args.cacheBreaks } : {}),
        json: args.json,
        ...(args.jsonSchema ? { jsonSchema: args.jsonSchema } : {}),
        effort,
        ...(args.ctx.attribution
          ? { attribution: refused ? { ...args.ctx.attribution, routeFallback: refused } : args.ctx.attribution }
          : {}),
        maxOutputTokens:
          route.maxOutputTokens ?? (effort && effort !== 'none' ? DEFAULT_MAX_OUTPUT_WITH_EFFORT : DEFAULT_MAX_OUTPUT),
      },
      args.ctx.signal,
      (attempt) => {
        reported++
        args.ctx.addUsage(toUsage(route, route.model, attempt))
      },
    )
    .catch((error: unknown) => {
      // Every adapter failure is typed already; anything else (a client library's own throw) must not reach the caller as an opaque 500.
      if (error instanceof CapabilityError || args.ctx.signal.aborted) throw error
      throw new CapabilityError(
        'UPSTREAM_ERROR',
        `${route.id}: ${causeOf(error)}`,
        { transport: true },
        { cause: error },
      )
    })
  if (reported === 0) args.ctx.addUsage(toUsage(route, result.model, undefined))
  const completion: Completion = { ...result, route }
  if (args.raw) return completion
  const failure = contentFailure(route, result)
  if (failure) throw failure
  return completion
}

/**
 * Best-effort JSON from a model answer, in code, before any re-ask. Candidates in order, the first that parses wins: the
 * text as is; what sits between the first code fence's opening and the last fence's closing (prose before or after it,
 * braces included, and fences inside a JSON string stay whole); each fenced block on its own that starts with `{` (an
 * unrelated snippet fence before the answer's); the slice from the first `{` to the last `}`. `null` when none parses.
 */
export function parseJsonLoose(raw: string): unknown {
  const text = raw.trim()
  const opening = /```(?:json)?[ \t]*\r?\n?/.exec(text)
  const closing = text.lastIndexOf('```')
  const fenced =
    opening && closing >= opening.index + opening[0].length
      ? text.slice(opening.index + opening[0].length, closing)
      : null
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/g)]
    .map((m) => (m[1] ?? '').trim())
    .filter((b) => b.startsWith('{'))
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  const sliced = first >= 0 && last > first ? text.slice(first, last + 1) : null
  for (const candidate of [text, fenced?.trim(), ...blocks, sliced]) {
    if (!candidate) continue
    try {
      return JSON.parse(candidate)
    } catch {
      // the next candidate
    }
  }
  return null
}

function retryPrompt(prompt: string, rejected: string, reason: string): string {
  return (
    `${prompt}\n\n---\nRETRY: your previous response was rejected: ${reason}\n\n` +
    `Previous response (truncated):\n${rejected.slice(0, RETRY_ECHO_CHARS)}\n\n` +
    'Return ONLY the corrected JSON object. Your entire message must be a single JSON object, no text before or after it.'
  )
}

/**
 * A completion that must come back as JSON matching `schema` (`jsonSchema`: its wire form, given when zod's `schema`
 * cannot say it): a tolerant parse, then one re-ask with
 * the rejection reason, then `INVALID_OUTPUT`. A transport failure is not re-asked (the adapter
 * already retried it, and a second pass would only bill twice). The re-ask goes to the route that answered, so a call
 * that fell back stays on the fallback.
 */
export async function completeJson<S extends z.ZodType>(
  deps: LlmDeps,
  args: Omit<CompleteArgs, 'json' | 'raw'> & { schema: S },
): Promise<{ data: z.output<S>; route: ResolvedRoute; attempts: number }> {
  const { schema, ...rest } = args
  let prompt = args.prompt
  let reason = ''
  // The wire form of the schema, or null when zod's type has none (a record, a transform): then JSON syntax only.
  const jsonSchema = args.jsonSchema ?? toJsonSchema(schema)
  let answered: ResolvedRoute | undefined
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { text, route } = await complete(
      deps,
      { ...rest, ...(jsonSchema ? { jsonSchema } : {}), prompt, json: true },
      answered,
    )
    answered = route
    const parsed = parseJsonLoose(text)
    if (parsed === null) {
      reason = 'the response was not a valid JSON object'
    } else {
      const checked = schema.safeParse(parsed)
      if (checked.success) return { data: checked.data, route, attempts: attempt }
      reason = `the JSON did not match the schema: ${checked.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`
    }
    if (attempt < MAX_ATTEMPTS) prompt = retryPrompt(args.prompt, text, reason)
  }
  throw fail('INVALID_OUTPUT', `${args.routeId}: model output rejected after ${MAX_ATTEMPTS} attempts, ${reason}`, {
    attempts: MAX_ATTEMPTS,
    reason,
  })
}
