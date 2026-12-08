import * as Data from 'effect/Data'

// The failures of the audio step runner, as tagged errors for the Effect error channel (.claude/rules/effect.md). The
// process runner (ffmpeg.ts) raises ClientGone, the poll (poll.ts) PollTransient and PredictionBilled. At the port they
// map back to what callers get today.

/** The step or the client stopped waiting: its signal aborted. */
export class ClientGone extends Data.TaggedError('ClientGone')<{ readonly reason: unknown }> {}

/** The vendor rejected the request itself (a deterministic 4xx): sending it again changes nothing. */
export class VendorRefused extends Data.TaggedError('VendorRefused')<{
  readonly status: number
  readonly message: string
}> {}

/** The vendor's balance is exhausted (402): final until someone pays. */
export class BalanceWall extends Data.TaggedError('BalanceWall')<{
  readonly status: number
  readonly message: string
}> {}

/** The request got no usable answer: a connection failure or an unreadable body. */
export class Transport extends Data.TaggedError('Transport')<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** A poll that may be asked again about the same prediction: the only error a poll schedule retries. */
export class PollTransient extends Data.TaggedError('PollTransient')<{
  readonly status?: number
  readonly message: string
}> {}

/** A failure after a prediction exists that may be billed: never a reason to create another. */
export class PredictionBilled extends Data.TaggedError('PredictionBilled')<{
  readonly predictionId: string
  readonly message: string
  readonly cause?: unknown
}> {}
