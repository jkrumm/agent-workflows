// The port of the audio step runner: plain TypeScript, promises and an AbortSignal. The lanes see only this; Effect
// stays behind it, its tagged errors (errors.ts) included (.claude/rules/effect.md). No logic here: the process runner
// is ffmpeg.ts; today's poll is `awaitPrediction` (speech/replicate.ts).
import type { AudioScope } from '../scope.ts'

export { ffmpegTimeoutMs, runProcess } from './ffmpeg.ts'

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

/** Polls one prediction to its end; one that is given up on (deadline, abort, error) is cancelled. */
export type AwaitPrediction<Prediction> = (scope: AudioScope, id: string) => Promise<Prediction>
