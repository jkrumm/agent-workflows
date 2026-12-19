// The drain of synchronous door requests (the routes beside the API: the audio and image doors): HTTP calls whose
// client holds the connection, so no resume can give a cut answer back. A shutdown waits for them, up to
// `DOOR_DRAIN_CAP_MS`, before it closes the runtime. Durable runs are not drained: they resume in the next process.
// A deploy does its longer wait before it signals anything (`wait_doors_idle` in scripts/deploy.sh): launchd kills a
// user agent 60 s after SIGTERM whatever `ExitTimeOut` says.
import { RUN_ID_HEADER } from './capability-runs.ts'
import { isTerminal, type RunStatus } from './store.ts'

/** Above a meeting track (15 to 40 s for 32 minutes of audio), under launchd's 60 s. */
export const DOOR_DRAIN_CAP_MS = 45_000
/**
 * A shutdown stops waiting for `runtime.close()` this long after it began, so that the telemetry flush still runs
 * before the hard exit (`lifecycle.ts`): a step body slow to settle holds the close for the 30 s body grace. The run
 * stays `running` either way, and the lease dies with the process.
 */
export const RUNTIME_CLOSE_BY_MS = DOOR_DRAIN_CAP_MS + 7_000
const POLL_MIN_MS = 25
const POLL_MAX_MS = 500
/** A run id still unknown this long after its answer was never recorded (the door logs why). */
const UNRECORDED_MS = 10_000

export interface DoorDrain {
  /**
   * Follows one door request from its arrival until the run its answer names has ended (a door run ends only once its
   * response body did and its usage is journaled). Answers as `answer` does.
   */
  track<T extends Response | symbol>(answer: Promise<T>): Promise<T>
  inFlight(): number
  /** Resolves once nothing is in flight, at the latest after `capMs`: how many ended meanwhile and how many did not. */
  drain(capMs: number): Promise<{ drained: number; cut: number }>
}

export interface DoorDrainOptions {
  /** The run's status, `null` while there is no such run. */
  status: (runId: string) => Promise<RunStatus | null>
}

export function createDoorDrain(options: DoorDrainOptions): DoorDrain {
  const open = new Set<Promise<void>>()

  async function ended(runId: string): Promise<void> {
    const started = Date.now()
    for (let waitMs = POLL_MIN_MS; ; waitMs = Math.min(waitMs * 2, POLL_MAX_MS)) {
      // An unreadable journal is asked again: the drain's cap bounds the wait.
      const status = await options.status(runId).catch(() => undefined)
      if (status && isTerminal(status)) return
      if (status === null && Date.now() - started > UNRECORDED_MS) return
      await Bun.sleep(waitMs)
    }
  }

  return {
    track(answer) {
      const done: Promise<void> = answer
        .then((response) => {
          // A symbol is an upgraded WebSocket: its run is the route's own.
          const runId = typeof response === 'symbol' ? null : response.headers.get(RUN_ID_HEADER)
          return runId ? ended(runId) : undefined
        })
        // The request's own failure is its caller's; here it only ends the count.
        .catch(() => {})
        .finally(() => open.delete(done))
      open.add(done)
      return answer
    },
    inFlight: () => open.size,
    async drain(capMs) {
      const waiting = [...open]
      if (waiting.length === 0) return { drained: 0, cut: 0 }
      let timer: ReturnType<typeof setTimeout> | undefined
      const cap = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, capMs)
      })
      await Promise.race([Promise.all(waiting), cap])
      clearTimeout(timer)
      const cut = waiting.filter((done) => open.has(done)).length
      return { drained: waiting.length - cut, cut }
    },
  }
}
