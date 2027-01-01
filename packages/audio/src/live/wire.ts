// The door's live-session wire: what a caller sends to create a session, what goes upstream (the provider's Live API,
// docs/audio-door.md §Live sessions) and the shapes of the events the door itself reads. Provider events are relayed
// verbatim; the door parses only the few it acts on, and never fails a session over an event it does not know.
import { z } from 'zod'

/** The caps that teach (concept §0): each is stated in the close event that ends a session. */
export const LIVE_LIMITS = {
  /** A session ends this long after it started. */
  maxSessionMs: 30 * 60_000,
  /** A session ends this long after the last transcript delta of either side. */
  idleMs: 3 * 60_000,
  /** How long a closing session waits for the provider's own `session.closed` (its final usage) before it estimates. */
  closeGraceMs: 5_000,
  /** How long a websocket session waits for `session.started`. */
  startMs: 15_000,
} as const

export type LiveLimits = { -readonly [K in keyof typeof LIVE_LIMITS]: number }

/** Why a session ended, as the close event's `agw.reason` says. */
export type CloseReason =
  | 'client' // the caller closed it (the close route, or `session.close` on the attach socket)
  | 'max_duration' // the door's cap on a session's length
  | 'idle' // the door's cap on silence
  | 'provider' // the provider ended it or its socket went away
  | 'client-gone' // a websocket session whose attach socket closed
  | 'shutdown' // the door's process is stopping
  | 'error'

const audioFormat = z.strictObject({
  type: z.enum(['audio/pcm', 'audio/pcmu', 'audio/pcma']),
  rate: z.number().int().positive().optional(),
})

/** `POST /v1/live/sessions`. WebRTC takes the caller's SDP offer; a websocket session carries audio over the attach socket. */
export const createBody = z.strictObject({
  transport: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('webrtc'), sdp: z.string().min(1) }),
    z.strictObject({ type: z.literal('websocket'), format: audioFormat.optional() }),
  ]),
  voice: z.string().min(1).max(64).optional(),
  instructions: z.string().max(65_536).optional(),
  speech_eagerness: z.enum(['low', 'medium', 'high']).optional(),
  /** The door supports client delegation only: the caller runs the work and answers on the attach socket. */
  delegation: z
    .strictObject({
      type: z.literal('client'),
      /** How long the provider waits before the voice acknowledges a delegation; absent, it does so at once. */
      acknowledgement_delay_ms: z.number().int().min(0).max(800).optional(),
    })
    .optional(),
})
export type CreateBody = z.infer<typeof createBody>

/** The provider's `session` object (`MediaSessionConfig`) for a create. The model is the route's, never the caller's. */
export function sessionConfig(model: string, body: CreateBody): Record<string, unknown> {
  const format = body.transport.type === 'websocket' ? body.transport.format : undefined
  const audio = { ...(format ? { format } : {}), ...(body.voice ? { output: { voice: body.voice } } : {}) }
  return {
    model,
    ...(Object.keys(audio).length > 0 ? { audio } : {}),
    ...(body.instructions ? { instructions: body.instructions } : {}),
    ...(body.speech_eagerness ? { speech_eagerness: body.speech_eagerness } : {}),
    delegation: body.delegation ?? { type: 'client' },
  }
}

export interface LiveEvent {
  type: string
  event_id?: string
  [key: string]: unknown
}

export function parseEvent(data: string | Uint8Array): LiveEvent | null {
  if (typeof data !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(data)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const { type } = parsed as { type?: unknown }
    return typeof type === 'string' ? (parsed as LiveEvent) : null
  } catch {
    return null
  }
}

/** The provider's cumulative usage of a session (`SessionUsage`): `paused_seconds` is what the price list calls standby. */
export interface SessionSeconds {
  seconds: number
  activeSeconds: number
  standbySeconds: number
}

const seconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** A `usage` object of `session.usage.updated` / `session.closed`, or `null` when it carries no readable seconds. */
export function usageOf(usage: unknown): SessionSeconds | null {
  if (typeof usage !== 'object' || usage === null) return null
  const u = usage as Record<string, unknown>
  const total = seconds(u['seconds'])
  const standby = seconds(u['paused_seconds']) ?? 0
  const active = seconds(u['active_seconds']) ?? (total === null ? null : Math.max(0, total - standby))
  if (active === null) return null
  return { seconds: total ?? active + standby, activeSeconds: active, standbySeconds: standby }
}

/** "30 minutes", "3 minutes", "90 seconds": a cap as the close event's message words it. */
export function spanText(ms: number): string {
  const s = ms / 1000
  if (s >= 60 && s % 60 === 0) return `${s / 60} minute${s === 60 ? '' : 's'}`
  return `${s} second${s === 1 ? '' : 's'}`
}
