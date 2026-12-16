import { describe, expect, test } from 'bun:test'
import { createDoorDrain } from '../src/drain.ts'
import type { RunStatus } from '../src/store.ts'

const answer = (runId?: string) =>
  Promise.resolve(new Response('ok', { headers: runId ? { 'agw-run-id': runId } : {} }))

describe('door drain', () => {
  test('a request counts until its run has ended, not until it was answered', async () => {
    let status: RunStatus = 'running'
    const drain = createDoorDrain({ status: async () => status })
    await drain.track(answer('run-1'))
    expect(drain.inFlight()).toBe(1)
    const draining = drain.drain(5000)
    status = 'done'
    expect(await draining).toEqual({ drained: 1, cut: 0 })
    expect(drain.inFlight()).toBe(0)
  })

  test('a refusal without a run, and a handler that throws, end with the answer', async () => {
    const drain = createDoorDrain({ status: async () => 'running' })
    await drain.track(answer())
    await drain.track(Promise.reject(new Error('boom'))).catch(() => {})
    await Bun.sleep(1)
    expect(drain.inFlight()).toBe(0)
  })

  test('what is still running at the cap is counted as cut', async () => {
    const drain = createDoorDrain({ status: async (runId) => (runId === 'fast' ? 'done' : 'running') })
    void drain.track(answer('slow'))
    void drain.track(answer('fast'))
    expect(await drain.drain(100)).toEqual({ drained: 1, cut: 1 })
  })
})
