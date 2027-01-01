// The YouTube summary door of the host process: `POST /door/youtube/summary` with `{url}`, called by the extension in
// `packages/youtube-extension`. Auth and caller tokens are the image door's (`door-tokens.ts`); each request is one run
// (`door.youtube.summary`, concept N6) whose one step calls `video.summary`, so the record, cost, telemetry and limits
// apply to it like to any workflow, and the gateway's usage row names the caller (`lane_detail.origin`).
//
// A summary can take longer than the 30 s in which an extension's service worker must see response headers, or Chrome
// stops it. A run that ends sooner is answered with its own status; after `headersByMs` the headers go out as a 200 and
// the body follows when the run ends. The client therefore reads `error` from the body, never the status alone.
import { CapabilityCallError, videoGone } from '@agent-workflows/capabilities'
import { type CallContext, defineWorkflow, type Logger, type Runtime } from '@agent-workflows/runtime'
import { z } from 'zod'
import { BEARER_CHALLENGE } from './auth.ts'
import { failureOf, journaled, RUN_ID_HEADER } from './capability-runs.ts'
import { doorCallerAuth } from './door-tokens.ts'
import { readBounded, RequestError, parseJson } from './image-door/body.ts'
import type { ServerHandle } from './image-door/index.ts'
import { type HostWorkflow, purposeOf, startRun } from './operations.ts'

const PREFIX = /^\/door\/youtube(?:\/|$)/
const PATH = '/door/youtube/summary'
const WORKFLOW_ID = 'door.youtube.summary'
const MAX_BODY_BYTES = 4 * 1024
const HEADERS_BY_MS = 20_000

const requestSchema = z.object({ url: z.string().min(1).max(500) })

const summary = z.object({
  videoId: z.string(),
  title: z.string(),
  tldr: z.string(),
  points: z.array(z.object({ emoji: z.string(), heading: z.string(), text: z.string(), seconds: z.number() })),
  truncated: z.boolean(),
})

/** The `video.summary` capability, called in the run's step. */
export type VideoSummary = (input: { url: string }, context: CallContext) => Promise<z.infer<typeof summary>>

export interface YoutubeDoorDeps {
  tokens: ReadonlyMap<string, string>
  secret: string
  videoSummary: VideoSummary
  runtime: () => Runtime
  isOpen: () => boolean
  logger: Logger
  /** `headersByMs` replaces `HEADERS_BY_MS` (tests). */
  options?: { headersByMs?: number } | undefined
}

export interface YoutubeDoor {
  workflows: HostWorkflow[]
  /** Answers a request under `/door/youtube`, `undefined` for any other path. */
  route(request: Request, url: URL, server?: ServerHandle): Promise<Response> | undefined
}

interface Answer {
  status: number
  body: unknown
}

const refusal = (status: number, type: string, message: string): Answer => ({
  status,
  body: { error: { type, message } },
})

const toResponse = ({ status, body }: Answer, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })

/** The run's typed error as the door words it. The extension shows `message` as is. */
function doorError(error: { code: string; message: string }): Answer {
  switch (error.code) {
    case 'INVALID_INPUT':
      return refusal(400, 'invalid_request', 'This is not a YouTube video URL.')
    case 'NOT_FOUND':
      return refusal(422, 'no_captions', 'This video has no captions, so it cannot be summarized.')
    case 'UPSTREAM_ERROR':
    case 'INVALID_OUTPUT':
    case 'OUTPUT_TRUNCATED':
      if (videoGone(error.message)) return refusal(404, 'video_unavailable', 'This video is private or removed.')
      if (error.message.startsWith('web.youtube: '))
        return refusal(502, 'youtube_refused', 'YouTube refused to give the transcript. Try again later.')
      return refusal(502, 'summary_failed', 'The model gave no usable summary. Try again.')
    case 'CANCELLED':
    case 'NOT_CONFIGURED':
    case 'SERVICE_UNAVAILABLE':
      return refusal(503, 'unavailable', 'The summary service is not available right now.')
    default:
      return refusal(500, 'internal_error', 'The summary failed.')
  }
}

export function createYoutubeDoor(deps: YoutubeDoorDeps): YoutubeDoor {
  const { logger } = deps
  const auth = doorCallerAuth({ tokens: deps.tokens, secret: deps.secret })

  const workflow = defineWorkflow({
    id: WORKFLOW_ID,
    version: '2027-01-01.2',
    input: z.object({ caller: z.string().min(1), url: z.string() }),
    output: summary,
    async run(ctx, { url }) {
      return ctx.step('call', async ({ callContext }) => {
        try {
          return await deps.videoSummary({ url }, callContext)
        } catch (error) {
          if (!(error instanceof CapabilityCallError)) throw error
          throw new Error(journaled(error), { cause: error })
        }
      })
    },
  })

  /** What the ended run answers. */
  async function outcome(runId: string, signal: AbortSignal): Promise<Answer> {
    await deps.runtime().wait(runId, { signal })
    const state = await deps.runtime().getRun(runId)
    if (!state) throw new Error(`run ${runId} vanished`)
    if (state.status === 'done') return { status: 200, body: state.output }
    return doorError(failureOf({ ...state, error: state.error ?? undefined }, logger))
  }

  /** A client that has gone: the run is cancelled, unless the host is stopping and recovery owns it. */
  async function abandon(runId: string) {
    if (!deps.isOpen()) return
    await deps
      .runtime()
      .cancel(runId)
      .catch((error: unknown) =>
        logger.error('cancelling an abandoned summary failed', { runId, error: String(error) }),
      )
  }

  async function serve(request: Request, server?: ServerHandle): Promise<Response> {
    if (!deps.isOpen()) return toResponse(refusal(503, 'unavailable', 'service is shutting down'))
    const caller = auth(request.headers.get('authorization'))
    if (!caller) {
      return Response.json(refusal(401, 'unauthorized', 'unauthorized').body, {
        status: 401,
        headers: BEARER_CHALLENGE,
      })
    }
    // The run's caller is the credential's name, never a header the client sent.
    const headers = new Headers({ 'x-agw-caller': caller })
    for (const name of ['x-agw-purpose', 'traceparent']) {
      const value = request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    let url: string
    try {
      purposeOf(headers)
      url = (await parseJson(await readBounded(request, MAX_BODY_BYTES), requestSchema)).url
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 400
      return toResponse(refusal(status, 'invalid_request', error instanceof Error ? error.message : String(error)))
    }

    const { runId } = await startRun({ runtime: deps.runtime() }, workflow, { caller, url }, headers)
    const runHeader = { [RUN_ID_HEADER]: runId }
    // The held request may outlast the server's idle timeout; the upstream calls carry their own hang guards.
    server?.timeout(request, 0)
    const gone = new AbortController()
    const leave = () => {
      gone.abort()
      void abandon(runId)
    }
    request.signal.addEventListener('abort', leave, { once: true })
    const answer = outcome(runId, gone.signal).catch((error: unknown) => {
      if (!gone.signal.aborted) logger.error('summary run could not be read', { runId, error: String(error) })
      return refusal(500, 'internal_error', 'The summary failed.')
    })

    const early = await Promise.race([answer, Bun.sleep(deps.options?.headersByMs ?? HEADERS_BY_MS).then(() => null)])
    if (early) return toResponse(early, runHeader)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        void answer.then((late) => {
          if (gone.signal.aborted) return
          controller.enqueue(new TextEncoder().encode(JSON.stringify(late.body)))
          controller.close()
        })
      },
      cancel: leave,
    })
    return new Response(body, { headers: { ...runHeader, 'content-type': 'application/json' } })
  }

  return {
    workflows: [{ workflow, summary: 'One YouTube door summary request', internal: true }],
    route(request, url, server) {
      if (!PREFIX.test(url.pathname)) return undefined
      if (url.pathname !== PATH) return Promise.resolve(toResponse(refusal(404, 'invalid_request', 'not found')))
      if (request.method !== 'POST') {
        const refused = refusal(405, 'invalid_request', 'method not allowed')
        return Promise.resolve(toResponse(refused, { allow: 'POST' }))
      }
      return serve(request, server)
    },
  }
}
