// The port of the audio step runner: plain TypeScript, promises and an AbortSignal. The lanes see only this; Effect
// stays behind it, its tagged errors (errors.ts) included (.claude/rules/effect.md). No logic here: the process runner
// is ffmpeg.ts, the prediction poll is poll.ts.
import type { AudioScope } from '../scope.ts'

export { ffmpegTimeoutMs, runProcess } from './ffmpeg.ts'
export { inStep, installTracing, type StepRef, stepsTraced, type TracingSource } from './telemetry.ts'

export interface ProcessOptions {
  stdin?: Uint8Array
  stdout?: 'pipe' | 'ignore'
  /** Sizes the hang guard. */
  inputBytes: number
  signal?: AbortSignal
}

export interface ProcessResult {
  stdout: ArrayBuffer
  stderr: string
  exitCode: number
}

/** One ffmpeg or ffprobe process: a non-zero exit is returned, not thrown; an abort kills it and rejects. */
export type RunProcess = (cmd: string[], options: ProcessOptions) => Promise<ProcessResult>

/** The vendor's side of one prediction's poll. */
export interface PredictionPoll<Prediction> {
  /** One question about the prediction: its answer once it has ended, null while it still runs. */
  ask(): Promise<Prediction | null>
  /** Stops it; best effort, never rejects, and not bound to the step signal. */
  cancel(): Promise<void>
  /** The error of a prediction still running when the poll gives up after `afterMs`. */
  timedOut(afterMs: number): unknown
  /** What a failure while waiting becomes: the prediction exists, so it is never a reason to create another. */
  billed(error: unknown): unknown
}

/** Polls one prediction to its end; one that is given up on (deadline, abort of the scope's signal, error) is cancelled. */
export type AwaitPrediction = <Prediction>(
  scope: AudioScope,
  id: string,
  poll: PredictionPoll<Prediction>,
) => Promise<Prediction>

export { awaitPrediction } from './poll.ts'
