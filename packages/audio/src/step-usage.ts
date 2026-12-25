import type { Usage } from '@agent-workflows/runtime'
import type { CallEvent, Measure, UsagePort } from './usage.ts'

/** A call that may be billed and left nothing to measure: unpriced, never free. */
export const unmeasuredUsage = (): Usage => ({
  tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
  cost: null,
  costSource: 'unknown',
})

/** What of a call event becomes usage; the door's slice of the event satisfies it. */
export type CallUsage = Pick<CallEvent, 'routeId' | 'model' | 'status' | 'costUsd' | 'costSource' | 'latencyMs'> &
  Pick<Measure, 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'audioSeconds'> & { errorText?: string | null }

/**
 * The one mapping of a call event to a step's usage. A call with an error text is marked as failed, so the usage
 * projection writes it a row of its own; `markFailed: false` for a failure that is the caller's leaving.
 */
export function callUsage(event: CallUsage, { markFailed = true }: { markFailed?: boolean } = {}): Usage {
  const unpriced = event.costSource === 'unknown' || event.costUsd === null
  return {
    model: event.model,
    tokens: {
      input: event.inputTokens ?? 0,
      output: event.outputTokens ?? 0,
      cacheRead: event.cachedTokens ?? 0,
      reasoning: 0,
    },
    cost: unpriced ? null : event.costUsd,
    costSource: unpriced ? 'unknown' : event.costSource === 'provider' ? 'provider' : 'rate',
    ...(markFailed &&
      event.errorText != null && {
        failed: {
          route: event.routeId,
          status: event.status,
          audioSeconds: event.audioSeconds ?? null,
          latencyMs: event.latencyMs,
        },
      }),
  }
}

/**
 * The audio scope's call events, and each cut-off call as one unpriced report, as a run step's usage: the journal records the cost (and projects it to Argo). Shared by
 * every workflow that calls the lanes in-process (`podcast.produce`, `speech-roundtrip`, `audio.meeting`).
 */
export function stepUsage(addUsage: (usage: Usage) => void): UsagePort {
  return {
    record(event) {
      if (event.kind === 'call') addUsage(callUsage(event))
    },
    cutOff() {
      addUsage(unmeasuredUsage())
    },
  }
}
