// A live session's run record: `door.live`, one run per session, started when the session is (the response names it in
// `agw-run-id`) and finished when the session ends. Its one step reads the ended session and records the cost as the
// run's usage; the provider's own events never reach the journal. The same shape as the door's other records
// (`process/door.ts`): recording never delays a session and a recording failure never fails one (logged).
import { type HostWorkflow, startRun } from '@agent-workflows/host'
import { defineWorkflow, type Logger, raceAbort, type Runtime } from '@agent-workflows/runtime'
import { z } from 'zod'
import type { LiveRecorder, LiveResult } from './manager.ts'

export const LIVE_WORKFLOW_ID = 'door.live'

/** A session whose run never read it (the run was never driven here) is dropped this long after it ended. */
const ORPHAN_MS = 10 * 60_000

const Input = z.object({
  caller: z.string().min(1),
  sessionId: z.string().min(1),
  transport: z.enum(['webrtc', 'websocket']),
  loopback: z.boolean(),
})

const Output = z.object({
  sessionId: z.string(),
  reason: z.enum(['client', 'max_duration', 'idle', 'provider', 'client-gone', 'shutdown', 'error']),
  startedAt: z.string(),
  endedAt: z.string(),
  seconds: z.number(),
  activeSeconds: z.number(),
  standbySeconds: z.number(),
  costUsd: z.number().nullable(),
  /** False when the provider's final usage never arrived: the seconds are the door's own clock. */
  complete: z.boolean(),
  loopback: z.boolean(),
})

export interface LiveRecord {
  workflow: HostWorkflow
  recorder: LiveRecorder
}

export function createLiveRecord(options: { runtime: () => Runtime; logger: Logger }): LiveRecord {
  const { logger } = options
  const pending = new Map<string, { ended: Promise<LiveResult>; settle: (result: LiveResult) => void }>()

  const workflow = defineWorkflow({
    id: LIVE_WORKFLOW_ID,
    version: '2026-12-19.1',
    input: Input,
    output: Output,
    async run(ctx) {
      return ctx.step('session', async ({ addUsage, signal }) => {
        const entry = pending.get(ctx.runId)
        // Resumed in a process that never served the session (a restart mid-session): its events died with it.
        if (!entry) throw new Error('the session was served by a process that has stopped; its usage is lost')
        const result = await raceAbort(entry.ended, signal)
        pending.delete(ctx.runId)
        // A live session bills seconds, not tokens: the cost is the route's price over the provider's seconds. A loopback
        // session called no provider: known free, whatever the replay's seconds would have cost.
        const costUsd = result.loopback ? 0 : result.costUsd
        addUsage({
          model: result.model,
          tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
          cost: costUsd,
          costSource: costUsd === null ? 'unknown' : 'rate',
        })
        return {
          sessionId: result.sessionId,
          reason: result.reason,
          startedAt: result.startedAt,
          endedAt: result.endedAt,
          seconds: result.seconds,
          activeSeconds: result.activeSeconds,
          standbySeconds: result.standbySeconds,
          costUsd,
          complete: result.complete,
          loopback: result.loopback,
        }
      })
    },
  })

  const recorder: LiveRecorder = {
    begin({ runId, caller, purpose, sessionId, transport, loopback }) {
      let settle: (result: LiveResult) => void = () => {}
      const ended = new Promise<LiveResult>((resolve) => {
        settle = resolve
      })
      pending.set(runId, { ended, settle })
      // The run's caller is the credential's name (`startRun` reads it from this header), never one the client sent. Its
      // purpose is the create's `x-agw-purpose`, which the door has already checked.
      const headers = new Headers({ 'x-agw-caller': caller, 'x-agw-purpose': purpose })
      startRun({ runtime: options.runtime() }, workflow, { caller, sessionId, transport, loopback }, headers, {
        runId,
      }).catch((error: unknown) => {
        pending.delete(runId)
        logger.error('live session not recorded', {
          runId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
    end(result) {
      const entry = pending.get(result.runId)
      if (!entry) return
      entry.settle(result)
      setTimeout(() => pending.delete(result.runId), ORPHAN_MS).unref()
    },
  }

  return { workflow: { workflow, summary: 'One door live session', internal: true }, recorder }
}
