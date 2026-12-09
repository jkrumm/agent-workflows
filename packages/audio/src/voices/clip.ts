import { pcmToWav, runGuarded } from '../media/audio.ts'

// Cutting a voice clip out of a recording, and finding where in a meeting one person spoke alone long enough to be one.

const SAMPLE_RATE = 16_000
const BYTES_PER_SEC = SAMPLE_RATE * 2
/** Two segments of one speaker closer than this are one run. */
const MAX_GAP_SEC = 0.8
/** The shortest run that is a usable clip. */
const MIN_RUN_SEC = 10

/** The sample data of a WAV (ffmpeg's pipe output carries placeholder sizes and may carry a LIST chunk). */
function wavPcm(wav: Uint8Array): Uint8Array | null {
  if (wav.byteLength < 12) return null
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  let at = 12
  while (at + 8 <= wav.byteLength) {
    const id = String.fromCharCode(wav[at] ?? 0, wav[at + 1] ?? 0, wav[at + 2] ?? 0, wav[at + 3] ?? 0)
    if (id === 'data') return wav.subarray(at + 8)
    at += 8 + view.getUint32(at + 4, true) + (view.getUint32(at + 4, true) % 2)
  }
  return null
}

/**
 * `lenSec` seconds of `path` from `atSec`, as a canonical 16 kHz mono 16-bit WAV. Runs under the media runner, so an
 * abort kills ffmpeg. A failed run or a short result is an error that names the input file; it never carries bytes.
 */
export async function cutClip(path: string, atSec: number, lenSec: number, signal?: AbortSignal): Promise<Uint8Array> {
  const { stdout, stderr, exitCode } = await runGuarded(
    [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(atSec),
      '-t',
      String(lenSec),
      '-i',
      path,
      '-ar',
      String(SAMPLE_RATE),
      '-ac',
      '1',
      '-f',
      'wav',
      'pipe:1',
    ],
    { inputBytes: Bun.file(path).size, signal },
  )
  if (exitCode !== 0)
    throw new Error(`cutting a clip from ${path} failed (ffmpeg ${exitCode}): ${stderr.slice(0, 300)}`)
  const pcm = wavPcm(new Uint8Array(stdout))
  const seconds = (pcm?.byteLength ?? 0) / BYTES_PER_SEC
  if (!pcm || seconds < lenSec - 1)
    throw new Error(`cutting a clip from ${path}: ${seconds.toFixed(1)} s of audio at ${atSec} s, ${lenSec} s asked`)
  return new Uint8Array(pcmToWav(pcm, SAMPLE_RATE))
}

export interface Segment {
  speaker: string
  start: number
  end: number
}

interface Run {
  start: number
  end: number
}

/**
 * The longest stretch where `label` spoke alone: consecutive segments of `label` in start order, none of another
 * speaker between them, each gap under 0.8 s, and no other speaker's segment overlapping the stretch. Null when none
 * spans 10 s.
 */
export function cleanRun(segments: readonly Segment[], label: string): Run | null {
  const sorted = [...segments].sort((a, b) => a.start - b.start || a.end - b.end)
  const others = sorted.filter((s) => s.speaker !== label)
  const runs: Run[] = []
  let open: Run | null = null
  for (const segment of sorted) {
    if (segment.speaker !== label) {
      if (open) runs.push(open)
      open = null
      continue
    }
    if (open && segment.start - open.end < MAX_GAP_SEC) open.end = Math.max(open.end, segment.end)
    else {
      if (open) runs.push(open)
      open = { start: segment.start, end: segment.end }
    }
  }
  if (open) runs.push(open)
  const clean = runs.filter(
    (run) => run.end - run.start >= MIN_RUN_SEC && !others.some((o) => o.start < run.end && o.end > run.start),
  )
  return clean.reduce<Run | null>(
    (best, run) => (!best || run.end - run.start > best.end - best.start ? run : best),
    null,
  )
}
