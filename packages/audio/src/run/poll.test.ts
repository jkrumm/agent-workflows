import { afterEach, describe, expect, test } from 'bun:test'
import { type FakeGateway, startFakeGateway } from '@agent-workflows/testing/gateway'
import { caught, testDeps } from '../../test/support.ts'
import { createAudioScope } from '../scope.ts'
import { synthReplicateChunk } from '../speech/replicate.ts'
import { awaitPrediction, type PredictionPoll } from './index.ts'

/** A clock that only moves when something sleeps on it, and keeps what it was asked to sleep. */
const steppedClock = (onSleep: (count: number) => void = () => {}) => {
  let now = 0
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      now += ms
      onSleep(sleeps.length)
    },
  }
}

let iu: FakeGateway | undefined
afterEach(() => iu?.stop())

function setup(options: { clock?: ReturnType<typeof steppedClock>; signal?: AbortSignal } = {}) {
  iu = startFakeGateway()
  const deps = testDeps(iu, options.clock ? { clock: options.clock } : {})
  return createAudioScope(deps, { requestId: 'r', caller: 'podcast', ...options })
}

/** A prediction that answers `answers` in turn (null: still running), the last one for ever. */
function fakePoll(answers: (string | Error | null)[]) {
  const seen = { asked: 0, cancelled: 0 }
  const poll: PredictionPoll<string> = {
    ask: async () => {
      const answer = answers[Math.min(seen.asked++, answers.length - 1)] ?? null
      if (answer instanceof Error) throw answer
      return answer
    },
    cancel: async () => {
      seen.cancelled++
    },
    timedOut: (afterMs) => new Error(`timed out after ${afterMs}ms`),
    billed: (error) => new Error('billed', { cause: error }),
  }
  return { seen, poll }
}

describe('awaitPrediction', () => {
  test('still running is asked again on a capped exponential schedule; an answer is not cancelled', async () => {
    const clock = steppedClock()
    const { seen, poll } = fakePoll([null, null, null, null, 'done'])
    expect(await awaitPrediction(setup({ clock }), 'p', poll)).toBe('done')
    expect(clock.sleeps).toEqual([500, 500, 1000, 2000, 2000])
    expect(seen).toEqual({ asked: 5, cancelled: 0 })
  })

  test('a prediction still running at both deadlines is cancelled once and times out', async () => {
    const clock = steppedClock()
    const { seen, poll } = fakePoll([null])
    const error = await caught(awaitPrediction(setup({ clock }), 'p', poll))
    expect((error.cause as Error).message).toBe('timed out after 120000ms')
    expect(clock.now()).toBeGreaterThanOrEqual(120_000)
    expect(clock.now()).toBeLessThanOrEqual(122_000)
    expect(seen.cancelled).toBe(1)
  })

  test('a failed poll of a billed prediction is not retried: one ask, one cancel', async () => {
    const failure = new Error('HTTP 502')
    const { seen, poll } = fakePoll([failure, 'done'])
    const error = await caught(awaitPrediction(setup({ clock: steppedClock() }), 'p', poll))
    expect(error.message).toBe('billed')
    expect(error.cause).toBe(failure)
    expect(seen).toEqual({ asked: 1, cancelled: 1 })
  })

  test('a signal already aborted cancels once and rejects with its reason', async () => {
    const reason = new Error('step cut')
    const { seen, poll } = fakePoll(['done'])
    const scope = setup({ clock: steppedClock(), signal: AbortSignal.abort(reason) })
    expect(await caught(awaitPrediction(scope, 'p', poll))).toBe(reason)
    expect(seen).toEqual({ asked: 0, cancelled: 1 })
  })

  test('a step cut while the lane waits cancels the prediction exactly once and creates no second', async () => {
    const ctrl = new AbortController()
    const reason = new Error('step cut')
    const clock = steppedClock((count) => count === 4 && ctrl.abort(reason))
    const processing = () => Response.json({ id: 'cut', status: 'processing' })
    const scope = setup({ clock, signal: ctrl.signal })
    iu?.on('replicateCreate', processing)
    iu?.on('replicatePoll', processing)
    const error = await caught(
      synthReplicateChunk(scope, {
        routeId: 'audio.tts.elevenlabs-v3',
        text: 'Hallo.',
        voice: 'Mark',
        languageCode: 'de',
        stability: 0.5,
        style: 0,
        similarityBoost: 0.75,
      }),
    )
    expect(error).toBe(reason)
    expect(iu?.requests.map((r) => r.path.replace(/^.*\/predictions/, 'predictions'))).toEqual([
      'predictions',
      'predictions/cut',
      'predictions/cut',
      'predictions/cut',
      'predictions/cut/cancel',
    ])
  })
})
