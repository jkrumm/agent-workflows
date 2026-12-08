import { describe, expect, spyOn, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import { ClientGone } from './errors.ts'
import { processProgram, runProcess } from './ffmpeg.ts'

// `sh` stands in for ffmpeg: the runner takes any command, so none of these needs it installed.

const sh = (script: string) => ['sh', '-c', script]

/** The failure a program ends with, from its error channel. */
const failure = (cmd: string[], signal: AbortSignal) =>
  Effect.runPromise(Effect.flip(processProgram(cmd, { inputBytes: 0, signal })))

describe('runProcess', () => {
  test('returns stdout, stderr and a non-zero exit instead of throwing; stdin is written and closed', async () => {
    const res = await runProcess(sh('cat; echo oops >&2; exit 4'), {
      stdin: new TextEncoder().encode('in'),
      inputBytes: 2,
    })
    expect(new TextDecoder().decode(res.stdout)).toBe('in')
    expect(res.stderr).toBe('oops\n')
    expect(res.exitCode).toBe(4)
  })

  test("stdout 'ignore' yields an empty buffer", async () => {
    const res = await runProcess(sh('echo out'), { stdout: 'ignore', inputBytes: 0 })
    expect(res.stdout.byteLength).toBe(0)
  })

  test('a program that cannot be spawned rejects with the spawn error', async () => {
    let error: unknown
    await runProcess(['agw-no-such-binary'], { inputBytes: 0 }).catch((e: unknown) => {
      error = e
    })
    expect(String(error)).toContain('agw-no-such-binary')
  })

  test('an already aborted signal spawns nothing and is ClientGone', async () => {
    const reason = new Error('already')
    const spawned = spyOn(Bun, 'spawn')
    try {
      const gone = await failure(sh('exit 0'), AbortSignal.abort(reason))
      expect(gone).toBeInstanceOf(ClientGone)
      expect(gone.reason).toBe(reason)
      expect(spawned).not.toHaveBeenCalled()
    } finally {
      spawned.mockRestore()
    }
  })

  test('a cut mid-run rejects with the reason once the process is gone', async () => {
    const spawned = spyOn(Bun, 'spawn')
    try {
      const ctrl = new AbortController()
      const run = runProcess(['sleep', '60'], { inputBytes: 0, signal: ctrl.signal }).catch((e: unknown) => e)
      const proc = spawned.mock.results[0]?.value as { signalCode: string | null }
      ctrl.abort(new Error('cut'))
      expect(String(await run)).toContain('cut')
      expect(proc.signalCode).toBe('SIGKILL')
    } finally {
      spawned.mockRestore()
    }
  })
})
