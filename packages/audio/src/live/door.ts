// The live routes of the audio door (docs/audio-door.md §Live sessions):
//   POST /v1/live/sessions             create (a WebRTC offer, or a websocket session); 201 with the answer and the session id
//   GET  /v1/live/sessions/:id/attach  upgrade to a websocket that relays the provider's sideband both ways
//   POST /v1/live/sessions/:id/close   end the session; answers its record (idempotent)
// Auth is the door's: a caller token or the API secret, and a session is its creator's alone.
import { BEARER_CHALLENGE, RUN_ID_HEADER, type ProcessServer, UPGRADED, type Upgraded } from '@agent-workflows/host'
import type { Attribution } from '@agent-workflows/runtime'
import type { WebSocketHandler } from 'bun'
import { readBoundedText } from '../door/common.ts'
import { CALLER_USAGE, gatewayHeaders } from '../gateway.ts'
import type { CallerAuth } from '@agent-workflows/host/door-tokens'
import { LIVE_WORKFLOW_ID } from './record.ts'
import { LiveError, type LiveManager } from './manager.ts'
import { createBody } from './wire.ts'

const SESSIONS = '/v1/live/sessions'
const SESSION_PATH = /^\/v1\/live\/sessions\/([^/]+)\/(attach|close)$/
/** An SDP offer is a few KiB. */
const CREATE_BODY_MAX_BYTES = 256 * 1024
const LOOPBACK_HEADER = 'x-agw-live-loopback'

export interface LiveSocketData {
  sessionId: string
}

export interface LiveDoor {
  route(request: Request, url: URL, server?: ProcessServer): Promise<Response | Upgraded> | undefined
  websocket: WebSocketHandler<unknown>
}

export interface LiveDoorOptions {
  manager: LiveManager
  auth: CallerAuth
  routeId: string
  isOpen: () => boolean
}

const failure = (status: number, code: string, message: string, headers?: Record<string, string>) =>
  Response.json(
    { error: { message, type: 'invalid_request_error', code } },
    { status, ...(headers ? { headers } : {}) },
  )

const answerOf = (error: unknown): Response => {
  if (error instanceof LiveError) return failure(error.status, error.code, error.message)
  throw error
}

export function createLiveDoor(options: LiveDoorOptions): LiveDoor {
  const { manager, auth } = options

  async function create(request: Request, caller: string): Promise<Response> {
    const text = await readBoundedText(request, CREATE_BODY_MAX_BYTES)
    if (text === null) return failure(413, 'body_too_large', 'the request body is too large')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return failure(400, 'invalid_json', 'the body is not JSON')
    }
    const parsed = createBody.safeParse(json)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return failure(400, 'invalid_request', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`)
    }
    const runId = Bun.randomUUIDv7()
    const traceparent = request.headers.get('traceparent')?.trim()
    // The same rule as the HTTP door's `purposeOf` (host operations): a malformed purpose is the client's 400.
    const purpose = request.headers.get('x-agw-purpose')?.trim() || 'prod'
    if (!/^[\w.-]{1,64}$/.test(purpose))
      return failure(400, 'invalid_request', 'x-agw-purpose must be 1-64 of [A-Za-z0-9_.-]')
    const attribution: Attribution = {
      runId,
      rootId: runId,
      workflow: LIVE_WORKFLOW_ID,
      step: 'session',
      purpose,
      origin: caller,
      ...(traceparent ? { traceparent } : {}),
    }
    try {
      const created = await manager.create({
        caller,
        runId,
        purpose,
        body: parsed.data,
        loopback: request.headers.get(LOOPBACK_HEADER) === '1',
        headers: { ...gatewayHeaders(attribution, { route: options.routeId }), ...CALLER_USAGE },
        signal: request.signal,
      })
      return Response.json(
        { ...created, attach_url: `${SESSIONS}/${created.id}/attach`, run_id: runId },
        { status: 201, headers: { [RUN_ID_HEADER]: runId } },
      )
    } catch (error) {
      return answerOf(error)
    }
  }

  return {
    route(request, url, server) {
      const attached = SESSION_PATH.exec(url.pathname)
      const isCreate = url.pathname === SESSIONS
      if (!isCreate && !attached) return undefined
      return (async () => {
        if (!options.isOpen()) return failure(503, 'shutting_down', 'service is shutting down', { 'retry-after': '5' })
        const caller = auth(request.headers.get('authorization'))
        if (!caller) return failure(401, 'unauthorized', 'unauthorized', BEARER_CHALLENGE)
        if (isCreate)
          return request.method === 'POST' ? create(request, caller) : failure(405, 'method_not_allowed', 'POST only')
        const [, rawId = '', verb] = attached ?? []
        let id: string
        try {
          id = decodeURIComponent(rawId)
        } catch {
          return failure(404, 'session_not_found', 'no such live session')
        }
        try {
          if (verb === 'close') {
            if (request.method !== 'POST') return failure(405, 'method_not_allowed', 'POST only')
            const result = await manager.close(id, caller)
            return Response.json({
              id: result.sessionId,
              status: 'closed',
              reason: result.reason,
              usage: {
                seconds: result.seconds,
                active_seconds: result.activeSeconds,
                standby_seconds: result.standbySeconds,
              },
              cost_usd: result.costUsd,
              complete: result.complete,
              run_id: result.runId,
            })
          }
          if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
            return failure(426, 'upgrade_required', 'attach is a WebSocket: GET with an Upgrade header', {
              upgrade: 'websocket',
            })
          manager.canAttach(id, caller)
          const data: LiveSocketData = { sessionId: id }
          if (!server?.upgrade(request, { data })) return failure(500, 'upgrade_failed', 'the WebSocket upgrade failed')
          return UPGRADED
        } catch (error) {
          return answerOf(error)
        }
      })()
    },
    websocket: {
      open(ws) {
        manager.attach((ws.data as LiveSocketData).sessionId, ws)
      },
      message(ws, message) {
        manager.fromClient(
          (ws.data as LiveSocketData).sessionId,
          typeof message === 'string' ? message : new Uint8Array(message),
        )
      },
      close(ws) {
        manager.detach((ws.data as LiveSocketData).sessionId, ws)
      },
    },
  }
}
