import { describe, expect, test } from 'bun:test'
import { type CallUsage, callUsage } from './step-usage.ts'

const event: CallUsage = {
  routeId: 'audio.tts.gemini-flash',
  model: 'm',
  status: 200,
  latencyMs: 7,
  costUsd: 0,
  costSource: 'not-billed',
  errorText: 'stream failed',
}

describe('callUsage', () => {
  test('a call with an error text is failed, unless the failure is the client leaving', () => {
    expect(callUsage(event).failed).toEqual({
      route: 'audio.tts.gemini-flash',
      status: 200,
      audioSeconds: null,
      latencyMs: 7,
    })
    expect(callUsage(event, { markFailed: false }).failed).toBeUndefined()
    expect(callUsage({ ...event, errorText: null }).failed).toBeUndefined()
  })
})
