import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schedule from 'effect/Schedule'
import { errorMessage } from '../http.ts'
import type { Clock as ClockPort } from '../scope.ts'
import { PollTransient, PredictionBilled } from './errors.ts'
import type { AwaitPrediction, PredictionPoll } from './index.ts'
import { traced } from './telemetry.ts'

// The Effect adapter of the prediction poll: a schedule for the waiting, a finalizer for the cancel.

const POLL_DEADLINE_MS = 60_000
/** A prediction still running at the first deadline is polled for one more window before it is given up on and cancelled. */
const POLL_WINDOWS = 2
const POLL_INTERVAL_MS = 500
const POLL_MAX_INTERVAL_MS = 2_000

/** 500 ms doubling up to the cap. */
const BACKOFF = Schedule.min([
  Schedule.exponential(Duration.millis(POLL_INTERVAL_MS)),
  Schedule.spaced(Duration.millis(POLL_MAX_INTERVAL_MS)),
])

/** Effect's clock over the scope's: the schedule sleeps and reads the time where every other wait of a lane does. */
const portClock = (clock: ClockPort): Clock.Clock => {
  const nanos = () => BigInt(Math.round(clock.now())) * 1_000_000n
  return {
    currentTimeMillisUnsafe: () => clock.now(),
    currentTimeMillis: Effect.sync(() => clock.now()),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) => Effect.promise(() => clock.sleep(Duration.toMillis(duration))),
  }
}

/**
 * Only `PollTransient` (still running) is asked again, until the deadline; any other failure is `PredictionBilled` and
 * final. Every end but an answer (deadline, failure, cut) runs the cancel, once.
 */
const pollProgram = <Prediction>(id: string, poll: PredictionPoll<Prediction>, onCutAsk: () => void) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const afterMs = POLL_WINDOWS * POLL_DEADLINE_MS
    const deadline = clock.currentTimeMillisUnsafe() + afterMs
    const billed = (cause: unknown) => new PredictionBilled({ predictionId: id, message: errorMessage(cause), cause })
    const ask = Effect.tryPromise({ try: () => poll.ask(), catch: billed }).pipe(
      Effect.onInterrupt(() => Effect.sync(onCutAsk)),
      Effect.filterOrFail(
        (prediction) => prediction !== null,
        () => new PollTransient({ message: `prediction ${id} is still running` }),
      ),
    )
    yield* Effect.sleep(Duration.millis(POLL_INTERVAL_MS))
    return yield* ask.pipe(
      Effect.retry({
        schedule: BACKOFF,
        while: (error) => error._tag === 'PollTransient' && clock.currentTimeMillisUnsafe() < deadline,
      }),
      Effect.catchTag('PollTransient', () => Effect.fail(billed(poll.timedOut(afterMs)))),
    )
  }).pipe(Effect.onError(() => Effect.promise(() => poll.cancel())))

export const awaitPrediction: AwaitPrediction = async (scope, id, poll) => {
  const { signal } = scope
  let cutAsking = false
  const program = pollProgram(id, poll, () => {
    cutAsking = true
  })
  const timed = Effect.provideService(program, Clock.Clock, portClock(scope.deps.clock))
  const exit = await Effect.runPromiseExit(traced('audio.replicate.poll', { 'audio.prediction.id': id }, timed), {
    ...(signal && { signal }),
  })
  if (Exit.isSuccess(exit)) return exit.value
  // A cut between two polls rejects with the signal's reason; one that cuts a request rejects as that request would.
  if (signal?.aborted && Cause.hasInterrupts(exit.cause)) {
    throw cutAsking ? new DOMException('the step was cancelled', 'AbortError') : signal.reason
  }
  const failure = Cause.squash(exit.cause)
  throw failure instanceof PredictionBilled ? poll.billed(failure.cause) : failure
}
