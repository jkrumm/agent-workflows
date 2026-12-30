// The loopback test mode: a LiveUpstream that replays provider events from a script, so a caller exercises create, attach,
// delegation, close and the caps without a provider and without spend. The default script and its shapes follow real
// sessions run through the door (docs/audio-door.md "Status"). A caller asks for it with `x-agw-live-loopback: 1` on the
// create.
import type { LiveEvent, SessionSeconds } from './wire.ts'
import { parseEvent } from './wire.ts'
import type { LiveUpstream, UpstreamSocket } from './upstream.ts'

export interface LoopbackStep {
  /** Milliseconds after the socket opened. */
  afterMs: number
  event: LiveEvent
}

/**
 * What the loopback says after `session.started`, in the order a real session sends it: the user asks, the model delegates
 * to the client before the transcript of the question is complete, then speaks.
 */
const LOOPBACK_SCRIPT: readonly LoopbackStep[] = [
  {
    afterMs: 20,
    event: { type: 'session.input_transcript.delta', delta: ' Wie wird', start_ms: 600, end_ms: 800 },
  },
  {
    afterMs: 25,
    event: { type: 'session.input_transcript.delta', delta: ' das Wetter', start_ms: 1000, end_ms: 1200 },
  },
  {
    afterMs: 40,
    event: {
      type: 'session.delegation.created',
      offset_ms: 1400,
      delegation: { id: 'item_loop_1', type: 'delegation', target: 'client' },
    },
  },
  {
    afterMs: 50,
    event: { type: 'session.input_transcript.delta', delta: ' morgen?', start_ms: 1400, end_ms: 1600 },
  },
  {
    afterMs: 60,
    event: { type: 'session.output_transcript.delta', delta: ' Einen Moment,', start_ms: 2000, end_ms: 2200 },
  },
  {
    afterMs: 70,
    event: { type: 'session.output_transcript.delta', delta: ' ich schaue nach.', start_ms: 2200, end_ms: 2400 },
  },
]

export interface LoopbackOptions {
  script?: readonly LoopbackStep[]
  /** The usage `session.closed` reports. Default: the socket's elapsed seconds, all active. */
  usage?: SessionSeconds
  /** Never answers `session.close` (a provider that stays silent): the door's grace then estimates. */
  mute?: boolean
  now?: () => number
}

/** `usage` as the wire carries it: a WebRTC session reports every field, a websocket session only its `seconds`. */
const usageEvent = (usage: SessionSeconds, webrtc: boolean) =>
  webrtc
    ? {
        seconds: usage.seconds,
        active_seconds: usage.activeSeconds,
        paused_seconds: usage.standbySeconds,
        video_seconds: 0,
      }
    : { seconds: usage.seconds }

export function loopbackUpstream(options: LoopbackOptions = {}): LiveUpstream {
  const script = options.script ?? LOOPBACK_SCRIPT
  const now = options.now ?? Date.now
  let sessions = 0
  let events = 0
  const eventId = () => `evt_loop_${++events}`

  function socketFor(sessionId: string | undefined): UpstreamSocket {
    const opened = now()
    const timers = new Set<ReturnType<typeof setTimeout>>()
    let open = true
    let id = sessionId
    const port: UpstreamSocket = {
      send(data) {
        if (!open) return
        const event = parseEvent(data)
        if (event) reply(event)
      },
      close() {
        if (!open) return
        open = false
        for (const timer of timers) clearTimeout(timer)
        queueMicrotask(() => port.onclose?.({ code: 1000, reason: '' }))
      },
      onmessage: null,
      onclose: null,
    }
    const emit = (event: LiveEvent) => {
      if (open) port.onmessage?.(JSON.stringify({ event_id: eventId(), ...event }))
    }
    const later = (ms: number, fn: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        fn()
      }, ms)
      timers.add(timer)
    }
    const started = () =>
      emit({ type: 'session.started', session: { id, expires_at: Math.floor(now() / 1000) + 3600, status: 'active' } })
    const play = () => {
      for (const step of script) later(step.afterMs, () => emit(step.event))
    }
    let heard = false
    function reply(event: LiveEvent) {
      switch (event.type) {
        case 'session.start':
          id = `live_loop_${++sessions}`
          started()
          play()
          return
        case 'session.close': {
          if (options.mute) return
          const elapsed = Math.round((now() - opened) / 1000)
          const usage = options.usage ?? { seconds: elapsed, activeSeconds: elapsed, standbySeconds: 0 }
          emit({ type: 'session.usage.updated', usage: usageEvent(usage, sessionId !== undefined) })
          emit({ type: 'session.closed', reason: 'close_requested', usage: usageEvent(usage, sessionId !== undefined) })
          port.close()
          return
        }
        // The provider acknowledges appended context.
        case 'session.thinking.append':
          emit({ type: 'session.thinking.appended', start_ms: 0, end_ms: 0 })
          return
        // Appended context comes back as the model's speech: both directions are observable.
        case 'session.commentary.append':
          emit({ type: 'session.commentary.appended', start_ms: 0, end_ms: 0 })
          emit({
            type: 'session.output_transcript.delta',
            delta: String(event['content'] ?? ''),
            start_ms: 0,
            end_ms: 0,
          })
          return
        case 'session.input_audio.append':
          if (heard) return
          heard = true
          emit({ type: 'session.input_transcript.delta', delta: '(audio)', start_ms: 0, end_ms: 0 })
          return
        default:
      }
    }
    // An attach replays at once; a primary socket waits for `session.start`.
    if (sessionId !== undefined) {
      // After the caller had its turn to set `onmessage`.
      later(1, started)
      play()
    }
    return port
  }

  return {
    async createWebrtc() {
      return { id: `live_loop_${++sessions}`, sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=loopback\r\nt=0 0\r\n' }
    },
    async openSocket({ sessionId }) {
      return socketFor(sessionId)
    },
  }
}
