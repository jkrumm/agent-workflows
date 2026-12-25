import { afterEach, describe, expect, test } from 'bun:test'
import { type FakeGateway, startFakeGateway } from '@agent-workflows/testing/gateway'
import { caught, fakeMedia, testDeps } from '../../test/support.ts'
import type { MediaPort } from '../media/audio.ts'
import { createAudioScope } from '../scope.ts'
import { prepareSttInput } from './input.ts'

/** The calls preparing a two-chunk upload makes, in order. */
const CALLS = ['duration', 'compressForStt', 'duration', 'detectSilence', 'slice', 'slice']

/** A media port that cancels the step during its call number `abortAt` and, like ffmpeg, rejects on its signal. */
function cancellingMedia(abort: AbortController, abortAt: number) {
  const made: string[] = []
  const run = <T>(name: string, signal: AbortSignal | undefined, value: T): Promise<T> => {
    made.push(name)
    if (made.length - 1 === abortAt) abort.abort(new Error('cancelled'))
    return signal?.aborted ? Promise.reject(signal.reason) : Promise.resolve(value)
  }
  const media: MediaPort = {
    ...fakeMedia,
    duration: (_data, opts) => run('duration', opts?.signal, 100),
    compressForStt: (_input, opts) => run('compressForStt', opts.signal, new ArrayBuffer(150)),
    detectSilence: (_input, opts) => run('detectSilence', opts.signal, []),
    slice: (_input, _start, _seconds, opts) => run('slice', opts.signal, new ArrayBuffer(10)),
  }
  return { media, made }
}

let gw: FakeGateway
afterEach(() => gw.stop())

describe('prepareSttInput', () => {
  test('a cancel during any media call ends there: no further call', async () => {
    gw = startFakeGateway({})
    // 10 bytes pass the size gate and are probed; 150 bytes of compressed audio are two chunks.
    for (const [abortAt, size] of [
      [0, 10],
      [1, 200],
      [2, 200],
      [3, 200],
      [4, 200],
    ] as const) {
      const abort = new AbortController()
      // At 10 bytes the probe is call 0; a longer upload starts at the compression.
      const skipped = size > 100 ? 1 : 0
      const port = cancellingMedia(abort, abortAt - skipped)
      const deps = testDeps(gw, { media: port.media, config: { sttMaxUploadBytes: 100 } })
      const scope = createAudioScope(deps, { requestId: 'req', caller: 'meeting', signal: abort.signal })
      const error = await caught(prepareSttInput(scope, new File([new Uint8Array(size)], 'a.mp3')))
      expect(error.message).toBe('cancelled')
      expect(port.made).toEqual(CALLS.slice(skipped, abortAt + 1))
    }
  })
})
