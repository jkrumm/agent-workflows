// Where a live session's provider side comes from: the inference gateway (`/openai/v1/live/…`, which holds the key and
// forwards to IU) or the loopback replay (`loopback.ts`). The manager sees only this port.

/** One provider socket: the primary websocket of a websocket session, or the sideband attach of a WebRTC one. */
export interface UpstreamSocket {
  send(data: string | Uint8Array): void
  close(): void
  onmessage: ((data: string | Uint8Array) => void) | null
  onclose: ((info: { code: number; reason: string }) => void) | null
}

export interface UpstreamCall {
  /** The gateway's attribution headers and the `x-agw-usage: caller` marker (the door prices a session itself). */
  headers: Record<string, string>
  signal?: AbortSignal
}

export interface LiveUpstream {
  /** `POST /live/sessions` with a WebRTC offer: the provider's session id and its SDP answer. */
  createWebrtc(
    input: UpstreamCall & { session: Record<string, unknown>; sdp: string },
  ): Promise<{ id: string; sdp: string }>
  /** `/live/sessions/<id>/attach` (given `sessionId`) or the primary `/live/sessions` socket (without). Resolves open. */
  openSocket(input: UpstreamCall & { sessionId?: string }): Promise<UpstreamSocket>
}

/** A provider refusal or an unreachable provider, with the status the door answers its caller with. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface GatewayUpstreamOptions {
  /** `<gateway>/openai/v1` (`AudioTransports.openaiBase`). */
  openaiBase: string
  token: string
  fetch: FetchLike
  /** The socket's connect deadline. Default 10 s. */
  openMs?: number
}

const OPEN_MS = 10_000
const ERROR_TEXT_MAX = 300

async function refusal(response: Response): Promise<UpstreamError> {
  const text = (await response.text().catch(() => '')).trim()
  let message = text
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string }
    const found = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
    if (typeof found === 'string' && found.trim()) message = found.trim()
  } catch {
    // not JSON: the text itself
  }
  const status = response.status >= 500 || response.status < 400 ? 502 : response.status
  return new UpstreamError(`the provider answered ${response.status}: ${message.slice(0, ERROR_TEXT_MAX)}`, status)
}

function wrap(socket: WebSocket): UpstreamSocket {
  socket.binaryType = 'arraybuffer'
  const port: UpstreamSocket = {
    send: (data) => socket.send(typeof data === 'string' ? data : new Uint8Array(data)),
    close: () => socket.close(1000),
    onmessage: null,
    onclose: null,
  }
  socket.onmessage = (event) => {
    const data = event.data as string | ArrayBuffer
    port.onmessage?.(typeof data === 'string' ? data : new Uint8Array(data))
  }
  socket.onclose = (event) => port.onclose?.({ code: event.code, reason: event.reason })
  return port
}

/** The door's real upstream: HTTP and WebSocket to the gateway with the host's API secret as the bearer. */
export function gatewayUpstream(options: GatewayUpstreamOptions): LiveUpstream {
  const { openaiBase, token } = options
  return {
    async createWebrtc({ session, sdp, headers, signal }) {
      let response: Response
      try {
        response = await options.fetch(`${openaiBase}/live/sessions`, {
          method: 'POST',
          headers: { ...headers, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ session, transport: { type: 'webrtc', sdp } }),
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        if (signal?.aborted) throw error
        throw new UpstreamError(
          `the gateway is unreachable: ${error instanceof Error ? error.message : String(error)}`,
          502,
        )
      }
      if (!response.ok) throw await refusal(response)
      const answer = (await response.json().catch(() => null)) as {
        session?: { id?: unknown }
        transport?: { sdp?: unknown }
      } | null
      const id = answer?.session?.id
      const answerSdp = answer?.transport?.sdp
      if (typeof id !== 'string' || typeof answerSdp !== 'string')
        throw new UpstreamError('the provider answered a session without an id or an SDP answer', 502)
      return { id, sdp: answerSdp }
    },
    openSocket({ sessionId, headers, signal }) {
      const path = sessionId === undefined ? '/live/sessions' : `/live/sessions/${encodeURIComponent(sessionId)}/attach`
      const url = `${openaiBase.replace(/^http/, 'ws')}${path}`
      return new Promise((resolve, reject) => {
        // Bun's WebSocket takes the handshake headers as an init option.
        const socket = new WebSocket(url, { headers: { ...headers, authorization: `Bearer ${token}` } } as never)
        const fail = (reason: string) => {
          clearTimeout(timer)
          socket.onopen = socket.onerror = socket.onclose = null
          socket.close()
          reject(new UpstreamError(`the provider socket did not open: ${reason}`, 502))
        }
        const timer = setTimeout(() => fail('timed out'), options.openMs ?? OPEN_MS)
        const aborted = () => fail('aborted')
        signal?.addEventListener('abort', aborted, { once: true })
        socket.onerror = (event) => fail((event as ErrorEvent).message || 'error')
        socket.onclose = (event) => fail(`closed ${event.code} ${event.reason}`.trim())
        socket.onopen = () => {
          clearTimeout(timer)
          // The create's request goes away once it is answered: that must not reach the session it started.
          signal?.removeEventListener('abort', aborted)
          socket.onerror = socket.onclose = null
          resolve(wrap(socket))
        }
      })
    },
  }
}
