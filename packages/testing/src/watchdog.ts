import { Worker } from 'node:worker_threads'

/**
 * A hang guard for what bun's own test timeout cannot stop: a test awaiting promises that are already resolved (a fake
 * model whose answer is never accepted) starves the timer behind the timeout, and such a run held a test slot for 30
 * minutes while its memory grew. A thread of its own kills the process when the event loop stops turning while the
 * process stays busy.
 */

/** Busy seconds without a turn: twice the longest default test timeout (./load-timeout.ts CAP_MS). */
export const STALL_SECONDS = 60

/** Watches this event loop from now on; under `bun test --isolate` the thread ends with the file that started it. */
export function startWatchdog(seconds: number = STALL_SECONDS): void {
  const worker = new Worker(new URL('./watchdog-worker.ts', import.meta.url), { workerData: seconds })
  worker.unref()
  // Several beats to each of the thread's one second ticks, so jitter alone never costs a tick.
  setInterval(() => worker.postMessage('beat'), 200).unref()
}
