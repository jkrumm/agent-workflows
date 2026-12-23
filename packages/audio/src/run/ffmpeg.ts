// The ffmpeg and ffprobe runner behind the port (index.ts). Each process is a scoped resource: whatever ends the run
// (its exit, a cut, a defect) closes the scope, and the finalizer kills the process and waits for it to be gone. A cut
// mid-run is the fiber's interruption by `runPromise`'s signal; a cut seen before the spawn or after the exit is
// `ClientGone` in the error channel. The port gives the caller the signal's reason for both.
import { basename } from 'node:path'
import * as Effect from 'effect/Effect'
import { ClientGone } from './errors.ts'
import type { ProcessOptions, ProcessResult, RunProcess } from './index.ts'
import { traced } from './telemetry.ts'

const FFMPEG_TIMEOUT_BASE_MS = 60_000
const FFMPEG_TIMEOUT_MAX_MS = 30 * 60_000
const FFMPEG_BYTES_PER_SEC = 1_000_000

/** Hang guard, never a budget: 60 s + input bytes at 1 MB/s, capped at 30 min. */
export const ffmpegTimeoutMs = (inputBytes: number): number =>
  Math.min(FFMPEG_TIMEOUT_MAX_MS, FFMPEG_TIMEOUT_BASE_MS + Math.ceil((inputBytes / FFMPEG_BYTES_PER_SEC) * 1000))

const spawn = (cmd: string[], o: ProcessOptions) =>
  Bun.spawn(cmd, {
    stdin: o.stdin ? 'pipe' : 'ignore',
    stdout: o.stdout ?? 'pipe',
    stderr: 'pipe',
    timeout: ffmpegTimeoutMs(o.inputBytes),
    killSignal: 'SIGKILL',
    // Its own process group: a deploy signals the whole group of the process, and an ffmpeg that takes that signal
    // exits 255, which the step would record as its own failure. The shutdown cuts it through `signal` instead.
    detached: true,
  })

/** Read stdout and stderr while writing `stdin`, so the output pipe never deadlocks. */
async function drain(proc: ReturnType<typeof spawn>, stdin: Uint8Array | undefined): Promise<ProcessResult> {
  const stdout =
    proc.stdout instanceof ReadableStream
      ? new Response(proc.stdout).arrayBuffer()
      : Promise.resolve(new ArrayBuffer(0))
  const stderr = new Response(proc.stderr).text()
  const sink = proc.stdin
  const written = (async () => {
    if (!stdin || !sink) return
    try {
      await sink.write(stdin)
      await sink.end()
    } catch {
      // EPIPE: the process exited before reading everything; its exit code and stderr are the real error.
    }
  })()
  const [out, errText, exitCode] = await Promise.all([stdout, stderr, proc.exited, written])
  return { stdout: out, stderr: errText, exitCode }
}

export function processProgram(cmd: string[], o: ProcessOptions): Effect.Effect<ProcessResult, ClientGone> {
  const stillWanted = Effect.suspend(() =>
    o.signal?.aborted ? Effect.fail(new ClientGone({ reason: o.signal.reason })) : Effect.void,
  )
  const process = Effect.acquireRelease(
    Effect.sync(() => spawn(cmd, o)),
    (proc) =>
      Effect.promise(() => {
        proc.kill('SIGKILL')
        return proc.exited
      }),
  )
  const scoped = Effect.scoped(
    Effect.gen(function* () {
      yield* stillWanted
      const proc = yield* process
      const result = yield* Effect.promise(() => drain(proc, o.stdin))
      yield* Effect.annotateCurrentSpan('process.exit.code', result.exitCode)
      yield* stillWanted
      return result
    }),
  )
  return traced('audio.ffmpeg', { 'process.executable.name': basename(cmd[0] ?? '') }, scoped)
}

export const runProcess: RunProcess = async (cmd, options) => {
  try {
    return await Effect.runPromise(processProgram(cmd, options), { signal: options.signal })
  } catch (error) {
    // Both shapes of a cut (ClientGone, the interruption) reach the caller as the signal's own reason.
    options.signal?.throwIfAborted()
    throw error
  }
}
