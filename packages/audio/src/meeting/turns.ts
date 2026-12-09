// The meeting's turns: the segments of both tracks merged by start time, consecutive ones of the same speaker joined
// while nobody else speaks over them. Pure: no I/O, no clock.

export type Track = 'mic' | 'app'

export interface MeetingSegment {
  track: Track
  speaker: string
  /** Seconds from the start of the track. */
  start: number
  end: number
  text: string
}

export interface MeetingTurn {
  speaker: string
  start: number
  end: number
  text: string
}

/** A segment of the same speaker joins the turn only when it starts at most this long after the turn's end. */
const MAX_GAP_SEC = 10

const TRACK_ORDER: Record<Track, number> = { mic: 0, app: 1 }

const round2 = (n: number): number => Math.round(n * 100) / 100

const byStart = (a: MeetingSegment, b: MeetingSegment): number =>
  a.start - b.start || a.end - b.end || TRACK_ORDER[a.track] - TRACK_ORDER[b.track]

/**
 * Sorts the segments by start (ties: end, then the mic first) and opens a turn at each one that cannot join the turn
 * before it. A segment joins that turn when it has the same speaker, starts at most 10 s after the turn's end and no
 * segment of another speaker intersects `[turn.start, segment.end]` (touching is no overlap). A turn's text is its
 * segments' texts trimmed and joined with one space; times are rounded to 2 decimals.
 */
export function mergeTurns(segments: readonly MeetingSegment[]): MeetingTurn[] {
  const sorted = [...segments].sort(byStart)
  const turns: MeetingTurn[] = []
  const texts: string[][] = []
  for (const segment of sorted) {
    const open = turns[turns.length - 1]
    const joins =
      open !== undefined &&
      open.speaker === segment.speaker &&
      segment.start - open.end <= MAX_GAP_SEC &&
      !sorted.some((other) => other.speaker !== segment.speaker && other.start < segment.end && other.end > open.start)
    if (joins) {
      open.end = Math.max(open.end, segment.end)
      texts[texts.length - 1]?.push(segment.text)
      continue
    }
    turns.push({ speaker: segment.speaker, start: segment.start, end: segment.end, text: '' })
    texts.push([segment.text])
  }
  return turns.map((turn, i) => ({
    speaker: turn.speaker,
    start: round2(turn.start),
    end: round2(turn.end),
    text: (texts[i] ?? [])
      .map((text) => text.trim())
      .filter((text) => text !== '')
      .join(' '),
  }))
}

/** Seconds each speaker spoke (their segments' lengths summed), longest first; ties keep the order of first appearance. */
export function speakingTime(segments: readonly MeetingSegment[]): { speaker: string; seconds: number }[] {
  const totals = new Map<string, number>()
  for (const segment of [...segments].sort(byStart))
    totals.set(segment.speaker, (totals.get(segment.speaker) ?? 0) + Math.max(0, segment.end - segment.start))
  return [...totals]
    .map(([speaker, seconds]) => ({ speaker, seconds: round2(seconds) }))
    .sort((a, b) => b.seconds - a.seconds)
}
