// The frame relay of the live WebSocket doors (`docs/gateway.md` §Live voice). Auth, the upstream key, the span and the row
// are the proxy's; here are only the two sockets. Frames pass unchanged and are never logged.
import type { ServerWebSocket, WebSocketHandler } from 'bun'

/** A hang guard on the handshake, never a cap on the session. */
const OPEN_MS = 30_000
/** Bun's largest: with pings on (its default) a quiet caller that answers stays, only a dead one is cut. */
const IDLE_TIMEOUT_S = 960
/** Audio queued for a slow side; past it the socket is closed rather than the process grown. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** A close reason is at most 123 bytes; this many characters fit whatever they are. */
const MAX_REASON_CHARS = 30

type Frame = string | Uint8Array<ArrayBuffer>

/** How a socket ended, as the proxy's row takes it. */
type Ended = 'complete' | 'aborted' | 'failed'

export type Dialed = { open: true; socket: Upstream } | { open: false; status: number | null; error: string }

/** The upstream socket, frames held from its first one until someone takes them. */
interface Upstream {
  socket: WebSocket
  held: Frame[]
  onframe: ((frame: Frame) => void) | null
  onclose: ((code: number, reason: string) => void) | null
  closed: { code: number; reason: string } | null
}

/** One accepted caller socket, the data Bun carries on it. */
export interface Relay {
  attach(caller: ServerWebSocket<Relay>): void
  fromCaller(frame: Frame): void
  callerClosed(code: number, reason: string): void
  /** The gateway ends it: the hang guard or the drain. */
  cut(): void
}

export interface LiveServer {
  timeout(request: Request, seconds: number): void
  upgrade(request: Request, options: { data: Relay; headers: Record<string, string> }): boolean
}

export type LiveHandlers = WebSocketHandler<Relay>

/** 1005 (no code) cannot be sent and means a plain close; 1006 and 1015 cannot either and mean a broken one. */
function sendable(code: number): number {
  if (code === 1005) return 1000
  return code === 1006 || code === 1015 ? 1011 : code
}

function dial(url: string, headers: Headers, signal: AbortSignal): Promise<Dialed> {
  const sent = Object.fromEntries([...headers].filter(([name]) => !name.startsWith('sec-websocket-')))
  return new Promise((resolve) => {
    // Bun's WebSocket takes the handshake headers as an init option.
    const socket = new WebSocket(url, { headers: sent } as never)
    socket.binaryType = 'arraybuffer'
    const upstream: Upstream = { socket, held: [], onframe: null, onclose: null, closed: null }
    let opened = false
    const fail = (error: string) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      // Bun names a refused handshake "… Expected 101 status code: 429".
      const status = /status code: (\d{3})/.exec(error)?.[1]
      resolve({ open: false, status: status === undefined ? null : Number(status), error })
      socket.close()
    }
    const aborted = () => fail('aborted')
    const timer = setTimeout(() => fail('timed out'), OPEN_MS)
    signal.addEventListener('abort', aborted, { once: true })
    socket.onopen = () => {
      opened = true
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      resolve({ open: true, socket: upstream })
    }
    socket.onmessage = (event) => {
      const data = event.data as string | ArrayBuffer
      const frame = typeof data === 'string' ? data : new Uint8Array(data)
      if (upstream.onframe === null) upstream.held.push(frame)
      else upstream.onframe(frame)
    }
    socket.onerror = (event) => {
      if (!opened) fail((event as ErrorEvent).message || 'error')
    }
    socket.onclose = (event) => {
      if (!opened) return fail(`closed ${event.code} ${event.reason}`.trim())
      upstream.closed = { code: event.code, reason: event.reason }
      upstream.onclose?.(event.code, event.reason)
    }
  })
}

function relay(upstream: Upstream, on: { guard: { arm(): void; disarm(): void }; end(ended: Ended): void }): Relay {
  let caller: ServerWebSocket<Relay> | null = null
  let over = false

  const end = (ended: Ended, code: number, reason: string, to: 'caller' | 'upstream' | 'both'): void => {
    if (over) return
    over = true
    const said = reason.slice(0, MAX_REASON_CHARS)
    if (to !== 'caller') upstream.socket.close(sendable(code), said)
    if (to !== 'upstream') caller?.close(sendable(code), said)
    on.guard.disarm()
    on.end(ended)
  }
  /** A normal or going-away close is a session that ran; any other code of either side is a failed one. */
  const endedBy = (code: number, broken: Ended): Ended =>
    code === 1000 || code === 1001 || code === 1005 ? 'complete' : broken
  const deliver = (frame: Frame): void => {
    // Armed by each upstream frame: silence from upstream is what hangs.
    on.guard.arm()
    caller?.send(frame)
  }

  return {
    attach(socket) {
      caller = socket
      // The session was cut, or the upstream left, before the caller was accepted.
      if (over) return socket.close(1011)
      on.guard.arm()
      for (const frame of upstream.held.splice(0)) deliver(frame)
      upstream.onframe = deliver
      const gone = (code: number, reason: string) => end(endedBy(code, 'failed'), code, reason, 'caller')
      upstream.onclose = gone
      if (upstream.closed !== null) gone(upstream.closed.code, upstream.closed.reason)
    },
    fromCaller(frame) {
      if (over) return
      // Bun bounds only what is queued for the caller: the other direction is bounded here.
      if (upstream.socket.bufferedAmount > MAX_BUFFERED_BYTES) return end('failed', 1011, 'upstream too slow', 'both')
      upstream.socket.send(frame)
    },
    callerClosed(code, reason) {
      end(endedBy(code, 'aborted'), code, reason, 'upstream')
    },
    cut() {
      end('aborted', 1001, 'gateway closing', 'both')
    },
  }
}

export function createLiveRelay(): { dial: typeof dial; relay: typeof relay; handlers: LiveHandlers } {
  return {
    dial,
    relay,
    handlers: {
      idleTimeout: IDLE_TIMEOUT_S,
      maxPayloadLength: MAX_FRAME_BYTES,
      backpressureLimit: MAX_BUFFERED_BYTES,
      closeOnBackpressureLimit: true,
      open: (socket) => socket.data.attach(socket),
      message: (socket, message) =>
        socket.data.fromCaller(typeof message === 'string' ? message : new Uint8Array(message)),
      close: (socket, code, reason) => socket.data.callerClosed(code, reason),
    },
  }
}
