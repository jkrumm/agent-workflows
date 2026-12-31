// One live session at a time: create, relay, caps and the cost record. The manager owns the provider socket of the
// session (the primary socket of a websocket session, the sideband attach of a WebRTC one) for its whole life, so the
// door sees every event whether or not a caller is attached, ends a session on its caps, and prices it from what the
// provider reports. A caller's attach socket is a relay of that one socket, both ways.
import type { Logger } from '@agent-workflows/runtime'
import { priceCall } from '@agent-workflows/routes'
import type { AudioRoute } from '../routes.ts'
import type { LiveUpstream, UpstreamSocket } from './upstream.ts'
import { UpstreamError } from './upstream.ts'
import {
  type CloseReason,
  type CreateBody,
  LIVE_LIMITS,
  type LiveEvent,
  type LiveLimits,
  parseEvent,
  type SessionSeconds,
  sessionConfig,
  spanText,
  usageOf,
} from './wire.ts'

/** A refusal with the status and OpenAI error `code` the door answers. */
export class LiveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** What a caller's attach socket needs: Bun's `ServerWebSocket` has both. */
export interface Downstream {
  send(data: string | Uint8Array): unknown
  close(code?: number, reason?: string): void
}

/** One ended session, as the run record and the close route carry it. */
export interface LiveResult {
  sessionId: string
  runId: string
  caller: string
  transport: 'webrtc' | 'websocket'
  loopback: boolean
  reason: CloseReason
  startedAt: string
  endedAt: string
  seconds: number
  activeSeconds: number
  standbySeconds: number
  /** `null` when the route has no price for it: never 0. */
  costUsd: number | null
  /** False when the provider's final usage never arrived: the seconds are the door's own clock, all active. */
  complete: boolean
  routeId: string
  model: string
}

/** The run record of a session: the door starts it at create and finishes it when the session ends. */
export interface LiveRecorder {
  begin(info: {
    runId: string
    caller: string
    /** The run's purpose, from the create's `x-agw-purpose` (the door's default is `prod`). */
    purpose: string
    sessionId: string
    transport: 'webrtc' | 'websocket'
    loopback: boolean
  }): void
  end(result: LiveResult): void
}

export interface LiveManagerOptions {
  upstream: LiveUpstream
  /** The loopback replay, for a create that asks for it. */
  loopback: LiveUpstream
  route: AudioRoute
  limits?: Partial<LiveLimits>
  isOpen: () => boolean
  logger: Logger
  recorder?: LiveRecorder
  now?: () => number
}

export interface CreateInput {
  caller: string
  runId: string
  /** The run's purpose: the run record carries it, so an acceptance or probe session is not counted as production. */
  purpose: string
  body: CreateBody
  loopback: boolean
  /** The gateway's attribution headers for the provider calls. */
  headers: Record<string, string>
  signal?: AbortSignal
}

export interface Created {
  id: string
  transport: { type: 'webrtc'; sdp: string } | { type: 'websocket' }
  limits: { max_seconds: number; idle_seconds: number }
}

const AUDIO_EVENTS: ReadonlySet<string> = new Set(['session.input_audio.append', 'session.output_audio.delta'])
const ENDED_KEPT = 20
const SHUTDOWN_POLL_MS = 500

interface Session {
  id: string
  caller: string
  runId: string
  transport: 'webrtc' | 'websocket'
  loopback: boolean
  startedAtMs: number
  upstream: UpstreamSocket
  client: Downstream | null
  closing: CloseReason | null
  closedEvent: LiveEvent | null
  lastUsage: SessionSeconds | null
  seen: Set<string>
  timers: {
    max?: ReturnType<typeof setTimeout>
    idle?: ReturnType<typeof setTimeout>
    grace?: ReturnType<typeof setTimeout>
  }
  finished: boolean
  done: Promise<LiveResult>
  settle: (result: LiveResult) => void
}

export interface LiveManager {
  create(input: CreateInput): Promise<Created>
  /** Throws a `LiveError` unless `caller` may attach to the session now. */
  canAttach(id: string, caller: string): void
  attach(id: string, client: Downstream): void
  fromClient(id: string, data: string | Uint8Array): void
  detach(id: string, client: Downstream): void
  /** Ends the session as `client` and resolves with its record; an ended session answers its stored record. */
  close(id: string, caller: string): Promise<LiveResult>
  closeAll(reason: CloseReason): Promise<void>
  active(): { id: string; caller: string } | null
  stop(): void
}

export function createLiveManager(options: LiveManagerOptions): LiveManager {
  const { route, logger } = options
  const limits: LiveLimits = { ...LIVE_LIMITS, ...options.limits }
  const now = options.now ?? Date.now
  const sessions = new Map<string, Session>()
  const ended = new Map<string, LiveResult>()
  /** The one slot: taken when a create begins, so two creates never both reach the provider. */
  let slot: 'free' | 'starting' | Session = 'free'

  const poll = setInterval(() => {
    if (!options.isOpen() && sessions.size > 0) void manager.closeAll('shutdown')
  }, SHUTDOWN_POLL_MS)
  poll.unref()

  const message = (reason: CloseReason): string => {
    switch (reason) {
      case 'max_duration':
        return `The session reached the door's limit of ${spanText(limits.maxSessionMs)}.`
      case 'idle':
        return `The session ended after ${spanText(limits.idleMs)} without speech, the door's limit.`
      case 'client':
        return 'The caller closed the session.'
      case 'client-gone':
        return 'The attach socket closed, and a websocket session has no other audio path.'
      case 'shutdown':
        return 'The door is stopping.'
      case 'error':
        return 'The session ended on an error.'
      default:
        return 'The provider ended the session.'
    }
  }

  function costOf(seconds: SessionSeconds): number | null {
    const active = priceCall(route.price, { units: { quantity: seconds.activeSeconds } })
    const standby = priceCall(route.price, {
      units: { quantity: seconds.standbySeconds, attributes: { state: 'standby' } },
    })
    return active.usd === null || standby.usd === null ? null : active.usd + standby.usd
  }

  function finish(session: Session) {
    if (session.finished) return
    session.finished = true
    clearTimeout(session.timers.max)
    clearTimeout(session.timers.idle)
    clearTimeout(session.timers.grace)
    const endedAtMs = now()
    // Asked for past the door (a WebRTC caller's `session.close` on its data channel), it is still the caller's close.
    const asked = session.closedEvent?.['reason'] === 'close_requested'
    const reason = session.closing ?? (asked ? 'client' : 'provider')
    const reported = session.closedEvent ? usageOf(session.closedEvent['usage']) : null
    const complete = reported !== null
    // Without the provider's final figure: its last cumulative one when it sent any, else the door's own clock.
    const wall = Math.max(0, (endedAtMs - session.startedAtMs) / 1000)
    const usage = reported ?? session.lastUsage ?? { seconds: wall, activeSeconds: wall, standbySeconds: 0 }
    const result: LiveResult = {
      sessionId: session.id,
      runId: session.runId,
      caller: session.caller,
      transport: session.transport,
      loopback: session.loopback,
      reason,
      startedAt: new Date(session.startedAtMs).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
      seconds: usage.seconds,
      activeSeconds: usage.activeSeconds,
      standbySeconds: usage.standbySeconds,
      costUsd: costOf(usage),
      complete,
      routeId: route.id,
      model: route.model,
    }
    // The close event the caller reads states why, the cap that ended it and the cost: the provider's own event with the
    // door's account added, or one the door writes when the provider never sent its own.
    const agw = {
      reason,
      message: message(reason),
      ...(reason === 'max_duration' ? { limit_seconds: limits.maxSessionMs / 1000 } : {}),
      ...(reason === 'idle' ? { limit_seconds: limits.idleMs / 1000 } : {}),
      complete,
      cost_usd: result.costUsd,
      run_id: session.runId,
    }
    const closeEvent: LiveEvent = session.closedEvent
      ? { ...session.closedEvent, agw }
      : {
          type: 'session.closed',
          event_id: `agw_${crypto.randomUUID()}`,
          usage: { seconds: usage.seconds, active_seconds: usage.activeSeconds, paused_seconds: usage.standbySeconds },
          agw,
        }
    try {
      session.client?.send(JSON.stringify(closeEvent))
      session.client?.close(1000, reason)
    } catch (error) {
      logger.warn('live close event not delivered', { sessionId: session.id, error: String(error) })
    }
    session.upstream.onmessage = session.upstream.onclose = null
    session.upstream.close()
    sessions.delete(session.id)
    if (slot === session) slot = 'free'
    ended.set(session.id, result)
    for (const stale of [...ended.keys()].slice(0, Math.max(0, ended.size - ENDED_KEPT))) ended.delete(stale)
    session.settle(result)
    try {
      options.recorder?.end(result)
    } catch (error) {
      logger.error('live session not recorded', { runId: session.runId, error: String(error) })
    }
  }

  /** Asks the provider to close, and waits a bounded time for its final usage before estimating. */
  function beginClose(session: Session, reason: CloseReason) {
    if (session.closing || session.finished) return
    session.closing = reason
    clearTimeout(session.timers.max)
    clearTimeout(session.timers.idle)
    try {
      session.upstream.send(JSON.stringify({ type: 'session.close' }))
    } catch {
      finish(session)
      return
    }
    session.timers.grace = setTimeout(() => finish(session), limits.closeGraceMs)
  }

  const touch = (session: Session) => {
    if (session.closing || session.finished) return
    clearTimeout(session.timers.idle)
    session.timers.idle = setTimeout(() => beginClose(session, 'idle'), limits.idleMs)
  }

  function relay(session: Session, data: string | Uint8Array) {
    try {
      session.client?.send(data)
    } catch (error) {
      logger.warn('live relay to the caller failed', { sessionId: session.id, error: String(error) })
    }
  }

  function fromUpstream(session: Session, data: string | Uint8Array) {
    const event = parseEvent(data)
    // Audio changes nothing here (and its ids are not worth keeping). A WebRTC sideband carries both sides' audio, which
    // the caller has already: it is not relayed.
    if (event && AUDIO_EVENTS.has(event.type)) {
      if (session.transport === 'websocket') relay(session, data)
      return
    }
    if (event) {
      // The sideband replays the last 3 seconds on attach: an event already seen changes nothing here (it is still relayed).
      const fresh = !event.event_id || !session.seen.has(event.event_id)
      if (event.event_id) session.seen.add(event.event_id)
      if (fresh) {
        switch (event.type) {
          case 'session.input_transcript.delta':
          case 'session.output_transcript.delta':
          case 'session.delegation.created':
            touch(session)
            break
          case 'session.usage.updated':
            session.lastUsage = usageOf(event['usage']) ?? session.lastUsage
            break
          case 'session.closed':
            session.closedEvent = event
            finish(session)
            return // delivered by `finish`, with the door's account added
          default:
        }
      }
    }
    relay(session, data)
  }

  function register(
    input: CreateInput,
    id: string,
    upstream: UpstreamSocket,
    transport: Session['transport'],
  ): Session {
    let settle: (result: LiveResult) => void = () => {}
    const done = new Promise<LiveResult>((resolve) => {
      settle = resolve
    })
    const session: Session = {
      id,
      caller: input.caller,
      runId: input.runId,
      transport,
      loopback: input.loopback,
      startedAtMs: now(),
      upstream,
      client: null,
      closing: null,
      closedEvent: null,
      lastUsage: null,
      seen: new Set(),
      timers: {},
      finished: false,
      done,
      settle,
    }
    sessions.set(id, session)
    slot = session
    session.timers.max = setTimeout(() => beginClose(session, 'max_duration'), limits.maxSessionMs)
    touch(session)
    upstream.onmessage = (data) => fromUpstream(session, data)
    upstream.onclose = () => finish(session)
    options.recorder?.begin({
      runId: input.runId,
      caller: input.caller,
      purpose: input.purpose,
      sessionId: id,
      transport,
      loopback: input.loopback,
    })
    return session
  }

  const capsOf = (): Created['limits'] => ({
    max_seconds: limits.maxSessionMs / 1000,
    idle_seconds: limits.idleMs / 1000,
  })

  const owned = (id: string, caller: string): Session => {
    const session = sessions.get(id)
    // Another caller's session is none of this caller's: the same answer as an id that never existed.
    if (!session || session.caller !== caller) throw new LiveError(404, 'session_not_found', 'no such live session')
    return session
  }

  const manager: LiveManager = {
    async create(input) {
      if (!options.isOpen()) throw new LiveError(503, 'shutting_down', 'service is shutting down')
      if (slot !== 'free')
        throw new LiveError(409, 'live_session_active', 'one live session at a time: the door has one running')
      slot = 'starting'
      const upstream = input.loopback ? options.loopback : options.upstream
      const call = { headers: input.headers, ...(input.signal ? { signal: input.signal } : {}) }
      const config = sessionConfig(route.model, input.body)
      let socket: UpstreamSocket | undefined
      try {
        const { transport } = input.body
        if (transport.type === 'webrtc') {
          const answer = await upstream.createWebrtc({ ...call, session: config, sdp: transport.sdp })
          // The sideband is how the door sees events, ends the session and prices it: without it the session is not served.
          socket = await upstream.openSocket({ ...call, sessionId: answer.id }).catch((error: unknown) => {
            throw new LiveError(
              502,
              'live_sideband_unavailable',
              `the provider created the session but its sideband socket did not open (${error instanceof Error ? error.message : String(error)}); the door cannot cap or price it, so it was not handed out`,
            )
          })
          register(input, answer.id, socket, 'webrtc')
          return { id: answer.id, transport: { type: 'webrtc', sdp: answer.sdp }, limits: capsOf() }
        }
        socket = await upstream.openSocket(call)
        const id = await start(socket, config, input.signal)
        register(input, id, socket, 'websocket')
        return { id, transport: { type: 'websocket' }, limits: capsOf() }
      } catch (error) {
        if (socket) {
          socket.onmessage = socket.onclose = null
          socket.close()
        }
        if (slot === 'starting') slot = 'free'
        if (error instanceof UpstreamError) throw new LiveError(error.status, 'upstream_error', error.message)
        throw error
      }
    },

    canAttach(id, caller) {
      const session = owned(id, caller)
      if (session.closing) throw new LiveError(409, 'live_session_closing', 'the session is closing')
      if (session.client) throw new LiveError(409, 'live_attach_taken', 'a caller is already attached to this session')
    },

    attach(id, client) {
      const session = sessions.get(id)
      if (!session || session.client || session.closing) return client.close(1008, 'the session cannot be attached')
      session.client = client
    },

    fromClient(id, data) {
      const session = sessions.get(id)
      if (!session || session.closing || session.finished) return
      const event = parseEvent(data)
      // `session.start` belongs to the door (it is how a websocket session was created); `session.close` ends the session
      // through the door's own close, so the provider's final usage is waited for and the record ends.
      if (event?.type === 'session.start') {
        session.client?.send(
          JSON.stringify({
            type: 'error',
            error: { code: 'live_event_refused', message: "session.start is the door's" },
          }),
        )
        return
      }
      if (event?.type === 'session.close') return beginClose(session, 'client')
      try {
        session.upstream.send(data)
      } catch (error) {
        logger.warn('live relay to the provider failed', { sessionId: id, error: String(error) })
      }
    },

    detach(id, client) {
      const session = sessions.get(id)
      if (!session || session.client !== client) return
      session.client = null
      // A websocket session's audio crosses the attach socket: without it the session has no use.
      if (session.transport === 'websocket') beginClose(session, 'client-gone')
    },

    async close(id, caller) {
      const stored = ended.get(id)
      if (stored && stored.caller === caller) return stored
      const session = owned(id, caller)
      beginClose(session, 'client')
      return session.done
    },

    async closeAll(reason) {
      const open = [...sessions.values()]
      for (const session of open) beginClose(session, reason)
      await Promise.all(open.map((session) => session.done))
    },

    active() {
      return slot !== 'free' && slot !== 'starting' ? { id: slot.id, caller: slot.caller } : null
    },

    stop() {
      clearInterval(poll)
    },
  }

  /** Sends `session.start` on a fresh primary socket and resolves with the id of the `session.started` that answers. */
  function start(socket: UpstreamSocket, config: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail('the provider did not start the session in time'), limits.startMs)
      const fail = (why: string) => {
        clearTimeout(timer)
        reject(new LiveError(502, 'upstream_error', why))
      }
      const gone = () => fail('the caller went away')
      signal?.addEventListener('abort', gone, { once: true })
      socket.onclose = () => fail('the provider closed the socket before the session started')
      socket.onmessage = (data) => {
        const event = parseEvent(data)
        if (event?.type === 'error')
          return fail(`the provider refused the session: ${JSON.stringify(event['error'] ?? event)}`)
        if (event?.type !== 'session.started') return
        const id = (event['session'] as { id?: unknown } | undefined)?.id
        if (typeof id !== 'string') return fail('session.started carried no session id')
        clearTimeout(timer)
        signal?.removeEventListener('abort', gone)
        resolve(id)
      }
      socket.send(JSON.stringify({ type: 'session.start', session: config }))
    })
  }

  return manager
}
