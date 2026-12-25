// The OpenAI-compatible door on the audio process: `/v1/audio/speech` and `/v1/audio/transcriptions`, and the same
// without `/v1` (audio-gateway matched any suffix; anchored here so no API path is ever taken over). Each request is one run of its own
// (concept N6, the pattern of `packages/host/src/capability-runs.ts`): the journal, the run record with cost,
// telemetry and the usage outbox apply to it like to any workflow. The run is started beside the handler, never in
// front of it, and only observes: the handler's usage events land in an in-memory sink the run's one step reads once
// the handler's work is over (its promise settled and its body ended). Recording never delays the audio and a
// recording failure never fails the request (logged).
import {
  BEARER_CHALLENGE,
  errorKindOfStatus,
  type HostWorkflow,
  type ProcessServer,
  RUN_ID_HEADER,
  startRun,
  type Upgraded,
} from '@agent-workflows/host'
import { type Attribution, defineWorkflow, type Logger, type Runtime, WorkflowError } from '@agent-workflows/runtime'
import type { WebSocketHandler } from 'bun'
import { z } from 'zod'
import { createLiveDoor } from '../live/door.ts'
import { createLiveManager } from '../live/manager.ts'
import { loopbackUpstream } from '../live/loopback.ts'
import { createLiveRecord } from '../live/record.ts'
import type { LiveUpstream } from '../live/upstream.ts'
import type { LiveLimits } from '../live/wire.ts'
import type { AudioRoute } from '../routes.ts'
import { inStep } from '../run/index.ts'
import { callUsage } from '../step-usage.ts'
import type { CallerAuth } from './callers.ts'
import { raceAbort } from './race-abort.ts'

export type DoorEndpoint = 'speech' | 'transcriptions'

/**
 * The slice of the door's usage events (`UsageEvent` of `src/usage.ts`) the run record reads: one `call` per billed
 * upstream call, failed attempts included, and one `request` summary per request.
 */
export interface DoorEvent {
  kind: 'call' | 'request'
  requestId: string
  caller: string
  routeId: string | null
  model: string
  status: number
  costUsd: number | null
  costSource: 'rate' | 'provider' | 'not-billed' | 'unknown'
  inputTokens?: number | null
  outputTokens?: number | null
  cachedTokens?: number | null
  audioSeconds?: number | null
  latencyMs: number
  errorText?: string | null
  requestedModel?: string
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * What the door gives a handler factory, per request, beside its own config: the usage port, the request's id and
 * caller, and a `fetch` bound to the request's signal, so the client going away aborts the upstream calls.
 */
export interface DoorHandlerDeps {
  usage: { record(event: DoorEvent): void }
  requestId(req: Request): string
  caller(req: Request): string | undefined
  /** The request's run step as the gateway's attribution: its upstream calls land on that run's usage rows. */
  attribution(req: Request): Attribution | undefined
  fetch: Fetch
}

/** Why a request's record ended: its handler finished, the client went away, or the upper bound hit. */
export type DoorEnd = 'done' | 'client-gone' | 'bound'

export type DoorHandler = (req: Request) => Promise<Response>

/** `createSpeechHandler` and `createTranscriptionsHandler` of `src/door/`, bound to their config. */
export type DoorHandlers = Record<DoorEndpoint, (deps: DoorHandlerDeps) => DoorHandler>

export const DOOR_WORKFLOW_IDS: Record<DoorEndpoint, string> = {
  speech: 'door.speech',
  transcriptions: 'door.transcriptions',
}

/**
 * After the handler's work is over, how long the run waits for a `request` summary not yet recorded: a pcm stream
 * records it as its body ends, which may land just after the door saw the end.
 */
const SUMMARY_GRACE_MS = 2000
/**
 * A request's record ends at the latest this long after it arrived, whatever the handler does (a stream nobody reads
 * to the end and nobody cancels): the run then records what arrived as `bound`, never stays running. Far above a long
 * transcription.
 */
const RECORD_MAX_MS = 60 * 60_000
/** A sink no run ever read (the run was never driven here) is dropped this long after its request ended. */
const ORPHAN_MS = 10 * 60_000

/** Paths the door owns, exactly: `/v1/audio/…` and the base form without `/v1` legacy clients use. */
const DOOR_PATH = /^(?:\/v1)?\/audio\/(speech|transcriptions)$/

const doorError = (status: number, message: string, type: string, headers?: Record<string, string>) =>
  Response.json({ error: { message, type } }, { status, headers })

/** One request's events, read by its run. */
class Sink {
  readonly calls: DoorEvent[] = []
  request: DoorEvent | undefined
  /** The status the caller was answered with, and the error text of an answer >= 400 (read from a clone of the body). */
  answered: { status: number; errorText: Promise<string | null> } | undefined
  ended: DoorEnd | undefined
  closed = false
  /** Upstream calls that threw or were aborted; more of them than recorded calls means one may have been billed unseen. */
  lost = 0
  /** Its run never started (logged once, with the id): later events have nowhere to go and are not warned about. */
  unrecorded = false
  readonly settled: Promise<void>
  private settle = () => {}
  private readonly bound: ReturnType<typeof setTimeout>
  private grace: ReturnType<typeof setTimeout> | undefined
  private orphan: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly drop: () => void,
    private readonly summaryGraceMs: number,
  ) {
    this.settled = new Promise((resolve) => {
      this.settle = resolve
    })
    this.bound = setTimeout(() => this.finish('bound'), RECORD_MAX_MS)
    this.bound.unref()
  }

  record(event: DoorEvent) {
    if (event.kind === 'call') this.calls.push(event)
    else this.request = event
    if (this.ended && this.request) this.settle()
  }

  /** The status the caller was answered with, and the body of an error answer (read from a clone, never the caller's). */
  answer(status: number, body: Promise<string>) {
    this.answered = { status, errorText: body.then(errorTextOf, () => null) }
  }

  /** The handler's work is over (or the bound hit). Idempotent: the first reason stands. */
  finish(reason: DoorEnd) {
    if (this.ended) return
    this.ended = reason
    clearTimeout(this.bound)
    if (this.request) this.settle()
    else {
      this.grace = setTimeout(() => this.settle(), this.summaryGraceMs)
      this.grace.unref()
    }
    this.orphan = setTimeout(() => this.close(), ORPHAN_MS)
    this.orphan.unref()
  }

  close() {
    this.closed = true
    clearTimeout(this.bound)
    clearTimeout(this.grace)
    clearTimeout(this.orphan)
    this.drop()
  }
}

/** How much of an error answer the run's error message carries. */
const ERROR_TEXT_MAX = 300
/** The wait for an error body's text: a small envelope, so a body that does not end in time is recorded without it. */
const ERROR_TEXT_WAIT_MS = 2000

/** `promise`'s value, or `null` once `ms` passed; the timer is cleared as soon as the promise wins. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => (timer = setTimeout(resolve, ms, null)))])
  } finally {
    clearTimeout(timer)
  }
}

/** The OpenAI envelope's message when the body is one, else the body's start. */
function errorTextOf(body: string): string | null {
  const text = body.trim()
  if (!text) return null
  let message = text
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string }
    const found = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
    if (typeof found === 'string' && found.trim()) message = found.trim()
  } catch {
    // Not JSON: the text itself.
  }
  return message.slice(0, ERROR_TEXT_MAX)
}

const DoorInput = z.object({
  /** The authenticated caller (its door token's name, `agw` for the API secret). */
  caller: z.string().min(1),
  /** `x-audio-source`, when sent: the label the handler's events carry. */
  source: z.string().nullable(),
  path: z.string(),
})

const DoorOutput = z.object({
  status: z.number().nullable(),
  route: z.string().nullable(),
  model: z.string().nullable(),
  requestedModel: z.string().nullable(),
  costUsd: z.number().nullable(),
  calls: z.number(),
  /** False when the handler ended without a `request` summary (a cut stream, a thrown handler). */
  complete: z.boolean(),
  /** Why the record ended: `done` (the handler finished), `client-gone` (the client went away), `bound` (one hour). */
  ended: z.enum(['done', 'client-gone', 'bound']),
  /**
   * A deliberate negative probe: a `verify` request the door refused as the caller's fault (4xx), which is the answer the
   * probe expects. The run stays `done` with this flag, so a failure rate counts real failures only; a 5xx on a probe
   * still fails the run.
   */
  probe: z.boolean().optional(),
})

/**
 * The door run's step `request`, as the run row will carry it: a root run, so its own id is the gateway's session and
 * the credential's caller (`runs.caller`, stamped by `startRecord`) is who asked.
 */
function attributionOf(endpoint: DoorEndpoint, request: Request, runId: string, caller: string): Attribution {
  const header = (name: string) => request.headers.get(name)?.trim() || undefined
  const traceparent = header('traceparent')
  return {
    runId,
    rootId: runId,
    workflow: DOOR_WORKFLOW_IDS[endpoint],
    step: 'request',
    purpose: header('x-agw-purpose') ?? 'prod',
    origin: caller,
    ...(traceparent ? { traceparent } : {}),
  }
}

export interface Door {
  /** The door workflows (speech, transcriptions, and live when configured): registered with the runtime, never an API route or a CLI command. */
  workflows: HostWorkflow[]
  /** Answers a door path, `undefined` for any other. */
  route(request: Request, url: URL, server?: ProcessServer): Promise<Response | Upgraded> | undefined
  /** The handler of the live attach sockets (`route` upgrades them). */
  websocket: WebSocketHandler<unknown>
  /** Ends the live session still running (reason `shutdown`) and stops the door's timers. */
  close(): Promise<void>
}

/** What the live routes (`/v1/live/sessions`, `src/live/`) are built on; without it the door serves none. */
export interface LiveOptions {
  /** The provider side: the gateway's `/openai/v1/live/…` in production. */
  upstream: LiveUpstream
  /** The replay a create asks for with `x-agw-live-loopback: 1` (tests). Default: the built-in script. */
  loopback?: LiveUpstream
  route: AudioRoute
  limits?: Partial<LiveLimits>
}

export interface DoorOptions {
  handlers: DoorHandlers
  /** What every upstream call goes through, bound per request to its signal. Default: the global `fetch`. */
  fetch?: Fetch
  auth: CallerAuth
  runtime: () => Runtime
  isOpen: () => boolean
  logger: Logger
  /** How long a finished run waits for a `request` summary not yet recorded. Default: `SUMMARY_GRACE_MS`. */
  summaryGraceMs?: number
  live?: LiveOptions
}

export function createDoor(options: DoorOptions): Door {
  const { auth, logger } = options
  const summaryGraceMs = options.summaryGraceMs ?? SUMMARY_GRACE_MS
  const baseFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init))
  // By run id: the run's step finds its request's events under its own id.
  const sinks = new Map<string, Sink>()

  const workflowOf = (endpoint: DoorEndpoint) =>
    defineWorkflow({
      id: DOOR_WORKFLOW_IDS[endpoint],
      version: '2026-11-02.1',
      input: DoorInput,
      output: DoorOutput,
      async run(ctx) {
        const request = await ctx.step('request', async ({ addUsage, signal, attribution }) => {
          const sink = sinks.get(ctx.runId)
          // Resumed in a process that never served the request (a restart mid-request): its events died with it.
          if (!sink) throw new Error('the request was served by a process that has stopped; its usage is lost')
          await raceAbort(sink.settled, signal)
          sink.close()
          const markFailed = sink.ended !== 'client-gone'
          for (const call of sink.calls) addUsage(callUsage(call, { markFailed }))
          const summary = sink.request
          const costs = sink.calls.map((call) => callUsage(call).cost ?? null)
          // A request is priced only when every call is: a partial sum would read as the whole cost.
          // No call at all is known free: 0. A call that threw or was aborted without the lane recording it may have
          // been billed: unknown, as is what the summary itself calls unknown (a call it counts with no event).
          const costUsd =
            summary?.costSource !== 'unknown' &&
            sink.lost <= sink.calls.length &&
            costs.every((c): c is number => c !== null)
              ? costs.reduce((a, c) => a + c, 0)
              : null
          // Unknown with every recorded cost known (a call cut off or lost unrecorded): the record reports it once, so
          // the run reads unpriced and never known free.
          if (costUsd === null && costs.every((c) => c !== null))
            addUsage({
              tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
              cost: null,
              costSource: 'unknown',
            })
          // The status the caller got, else the summary's (a stream that failed after its 200 records a 500 there).
          const answered = sink.answered?.status ?? null
          const status = answered !== null && answered >= 400 ? answered : (summary?.status ?? answered)
          const errorText =
            status !== null && status >= 400 && sink.ended !== 'client-gone'
              ? await withTimeout(sink.answered?.errorText ?? Promise.resolve(null), ERROR_TEXT_WAIT_MS)
              : null
          const probe = attribution.purpose === 'verify' && status !== null && status >= 400 && status < 500
          return {
            status,
            errorText,
            ...(probe ? { probe: true } : {}),
            route: summary?.routeId ?? sink.calls.at(-1)?.routeId ?? null,
            model: summary?.model ?? sink.calls.at(-1)?.model ?? null,
            requestedModel: summary?.requestedModel ?? null,
            costUsd,
            calls: sink.calls.length,
            complete: summary !== undefined,
            ended: sink.ended ?? 'bound',
          }
        })
        // Failed after the step is journaled, so its usage and status stay in the step row. A client that went away
        // never saw the answer: that run stays `done` with `ended: 'client-gone'`; a deliberate negative probe stays `done` with `probe`.
        const { errorText, ...output } = request
        if (output.status !== null && output.status >= 400 && output.ended !== 'client-gone' && !output.probe) {
          throw new WorkflowError(
            errorKindOfStatus(output.status),
            `door answered ${output.status}${errorText ? `: ${errorText}` : ''}`,
          )
        }
        return output
      },
    })

  const workflows = { speech: workflowOf('speech'), transcriptions: workflowOf('transcriptions') }

  /** Records the request as run `runId`, in the background; a failure is logged and drops the sink, never thrown. */
  function startRecord(endpoint: DoorEndpoint, request: Request, runId: string, input: z.infer<typeof DoorInput>) {
    // Purpose and trace only: an `Idempotency-Key` would fold two real requests into one record.
    const headers = new Headers()
    for (const name of ['x-agw-purpose', 'traceparent']) {
      const value = request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    // The run's caller is the credential's name, never a header the client sent (`startRun` reads it from here).
    headers.set('x-agw-caller', input.caller)
    startRun({ runtime: options.runtime() }, workflows[endpoint], input, headers, { runId }).catch((error: unknown) => {
      // The response still names this id (it went out before the journal answered): a lookup finds no run, and this
      // line, with the id, says why.
      const sink = sinks.get(runId)
      if (sink) {
        sink.unrecorded = true
        sink.close()
      }
      logger.error('door request not recorded', {
        runId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async function serve(endpoint: DoorEndpoint, request: Request, path: string): Promise<Response> {
    if (!options.isOpen()) return doorError(503, 'service is shutting down', 'proxy_error', { 'retry-after': '5' })
    const caller = auth(request.headers.get('authorization'))
    if (!caller) return doorError(401, 'unauthorized', 'invalid_request_error', BEARER_CHALLENGE)

    // The run id is chosen here, so `agw-run-id` goes out with the first byte and nothing waits on the journal.
    const runId = Bun.randomUUIDv7()
    const sink = new Sink(() => sinks.delete(runId), summaryGraceMs)
    sinks.set(runId, sink)
    startRecord(endpoint, request, runId, { caller, source: request.headers.get('x-audio-source'), path })

    // The client going away aborts every upstream call; the record still lasts until the handler's work is over.
    const { signal } = request
    // Once the client is gone a failed call rejects as an `AbortError`, whatever reason Bun gave the signal, so the
    // lanes' retry (`rawFetch`) sees it as final and bills nothing more.
    const fetch: Fetch = (url, init) =>
      baseFetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }).catch(
        (error: unknown) => {
          sink.lost++
          if (signal.aborted && !(error instanceof Error && error.name === 'AbortError'))
            throw new DOMException('the client went away', 'AbortError')
          throw error
        },
      )
    const finish = () => sink.finish(signal.aborted ? 'client-gone' : 'done')
    const usage = {
      record(event: DoorEvent) {
        // Built for this request alone: an event of another id would put its cost on the wrong run.
        if (event.requestId !== runId) {
          logger.warn('door usage event of another request dropped', { runId, requestId: event.requestId })
          return
        }
        if (!sink.closed) sink.record(event)
        else if (!sink.unrecorded) logger.warn('door usage event after its record closed', { runId, kind: event.kind })
      },
    }

    let response: Response
    try {
      // Built per request: the request's id, caller and fetch go in explicitly.
      const attribution = attributionOf(endpoint, request, runId, caller)
      const handler = options.handlers[endpoint]({
        usage,
        requestId: () => runId,
        caller: () => caller,
        attribution: () => attribution,
        fetch,
      })
      // The handler's work happens outside the run's step, and is that step's all the same: its spans hang there.
      response = await inStep(attribution, () => handler(request))
    } catch (error) {
      // The handlers answer their own failures; a throw past them (or from building one) is answered as legacy's
      // top-level catch did.
      const message = error instanceof Error ? error.message : 'internal error'
      sink.answer(500, Promise.resolve(message))
      finish()
      logger.error('door handler threw', { runId, error: message })
      return doorError(500, message, 'proxy_error', { [RUN_ID_HEADER]: runId })
    }
    // A cancelled body is the client going away, whether or not Bun has fired the abort by then.
    sink.answer(response.status, response.status >= 400 ? response.clone().text() : Promise.resolve(''))
    const body = response.body ? onEnd(response.body, finish, () => sink.finish('client-gone')) : null
    if (!body) finish()
    const answer = new Response(body, response)
    answer.headers.set(RUN_ID_HEADER, runId)
    return answer
  }

  const live = options.live
  const liveRecord = live ? createLiveRecord({ runtime: options.runtime, logger }) : undefined
  const manager =
    live && liveRecord
      ? createLiveManager({
          upstream: live.upstream,
          loopback: live.loopback ?? loopbackUpstream(),
          route: live.route,
          ...(live.limits ? { limits: live.limits } : {}),
          isOpen: options.isOpen,
          logger,
          recorder: liveRecord.recorder,
        })
      : undefined
  const liveDoor =
    live && manager ? createLiveDoor({ manager, auth, routeId: live.route.id, isOpen: options.isOpen }) : undefined

  return {
    workflows: [
      { workflow: workflows.speech, summary: 'One door speech request', internal: true },
      { workflow: workflows.transcriptions, summary: 'One door transcription request', internal: true },
      ...(liveRecord ? [liveRecord.workflow] : []),
    ],
    route(request, url, server) {
      const answered = liveDoor?.route(request, url, server)
      if (answered) return answered
      if (request.method !== 'POST') return undefined
      const endpoint = DOOR_PATH.exec(url.pathname)?.[1] as DoorEndpoint | undefined
      return endpoint ? serve(endpoint, request, url.pathname) : undefined
    },
    websocket: liveDoor?.websocket ?? { message() {}, open: (ws) => ws.close(1008, 'no WebSocket here') },
    async close() {
      await manager?.closeAll('shutdown')
      manager?.stop()
    },
  }
}

/** The same bytes, pulled as the client reads them; `end` runs when the body ended or failed, `cancelled` when the reader went away. */
function onEnd(body: ReadableStream<Uint8Array>, end: () => void, cancelled: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
            end()
          } else controller.enqueue(value)
        } catch (error) {
          end()
          controller.error(error)
        }
      },
      cancel(reason) {
        cancelled()
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}
