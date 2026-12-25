import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { caught, hasFfmpeg, toneFile } from '../../test/support.ts'
import { cleanRun, cutClip, type Segment } from './clip.ts'

const dir = tempDir('agw-clip-')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(!hasFfmpeg)('cutClip', () => {
  let tone: string
  beforeAll(async () => {
    tone = join(dir, 'tone.wav')
    await Bun.write(tone, await toneFile(3))
  })

  test('a 3 s tone cut at 1 s for 2 s is a 16 kHz mono WAV of 2 s', async () => {
    const wav = await cutClip(tone, 1, 2)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint32(40, true)).toBe(2 * 16_000 * 2)
    expect(wav.byteLength).toBe(44 + 2 * 16_000 * 2)
    expect(view.getUint32(4, true)).toBe(wav.byteLength - 8)
  })

  test('less than the asked length minus 1 s is an error naming the input, never bytes', async () => {
    const error = await caught(cutClip(tone, 2, 5))
    expect(error.message).toContain(tone)
    expect(error.message).not.toContain('RIFF')
  })

  test('a 1 s clip past the end holds no samples and is refused', async () => {
    expect((await caught(cutClip(tone, 3, 1))).message).toContain(tone)
  })

  test('an unreadable input is an error naming it', async () => {
    const missing = join(dir, 'missing.wav')
    expect((await caught(cutClip(missing, 0, 2))).message).toContain(missing)
  })

  test('an aborted signal rejects', async () => {
    await caught(cutClip(tone, 0, 2, AbortSignal.abort(new Error('stop'))))
  })
})

describe('cleanRun', () => {
  const seg = (speaker: string, start: number, end: number): Segment => ({ speaker, start, end })

  test('joins consecutive segments of the label into the longest run', () => {
    const run = cleanRun([seg('A', 0, 4), seg('A', 4.5, 9), seg('A', 9.2, 14), seg('B', 20, 22), seg('A', 30, 36)], 'A')
    expect(run).toEqual({ start: 0, end: 14 })
  })

  test('a gap of 0.8 s breaks a run', () => {
    expect(cleanRun([seg('A', 0, 8), seg('A', 8.8, 14)], 'A')).toBeNull()
    expect(cleanRun([seg('A', 0, 8), seg('A', 8.7, 14)], 'A')).toEqual({ start: 0, end: 14 })
  })

  test('another speaker between two segments breaks the run', () => {
    expect(cleanRun([seg('A', 0, 6), seg('B', 6.1, 6.3), seg('A', 6.5, 13)], 'A')).toBeNull()
  })

  test('another speaker overlapping the span disqualifies it', () => {
    expect(cleanRun([seg('A', 0, 12), seg('B', 11, 13)], 'A')).toBeNull()
    expect(cleanRun([seg('B', 0, 3), seg('A', 2, 14)], 'A')).toBeNull()
    expect(cleanRun([seg('A', 0, 12), seg('B', 12, 13)], 'A')).toEqual({ start: 0, end: 12 })
  })

  test('under 10 s is null, exactly 10 s is a run, and an unknown label is null', () => {
    expect(cleanRun([seg('A', 0, 9.9)], 'A')).toBeNull()
    expect(cleanRun([seg('A', 0, 10)], 'A')).toEqual({ start: 0, end: 10 })
    expect(cleanRun([seg('A', 0, 20)], 'Z')).toBeNull()
  })

  test('takes segments in start order whatever the input order', () => {
    expect(cleanRun([seg('A', 6, 12), seg('A', 0, 6)], 'A')).toEqual({ start: 0, end: 12 })
  })
})
