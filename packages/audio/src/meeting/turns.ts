// The meeting's turns: each track's close segments joined, both tracks merged by start time, consecutive ones of the
// same speaker joined while nobody else speaks over them, short interjections folded into the paragraph around them.
// Pure: no I/O, no clock.

export type Track = 'mic' | 'app'

export interface MeetingSegment {
  track: Track
  speaker: string
  /** Seconds from the start of the track. */
  start: number
  end: number
  text: string
  /** A fallback part's whole text (`TrackSegment.fallback`): left apart, so another speaker's words fall between parts. */
  fallback?: boolean
}

export interface MeetingTurn {
  speaker: string
  start: number
  end: number
  text: string
}

/** A segment of the same speaker joins the turn only when it starts at most this long after the turn's end. */
const MAX_GAP_SEC = 10

/** Segments of one speaker on one track closer than this are one segment before the tracks are merged. */
const JOIN_GAP_SEC = 1
/** A turn shorter than this can be an interjection in another speaker's paragraph. */
const INTERJECTION_SEC = 1.5
/** The paragraph around an interjection goes on only when its next part is at most this far away. */
const INTERJECTION_GAP_SEC = 3
/** A reference name heard for less than this in the whole meeting is taken for a false match. */
const MIN_NAMED_SEC = 3
const ANONYMOUS_RE = /^Speaker ([0-9]+)$/

const TRACK_ORDER: Record<Track, number> = { mic: 0, app: 1 }

const round2 = (n: number): number => Math.round(n * 100) / 100

const byStart = (a: MeetingSegment, b: MeetingSegment): number =>
  a.start - b.start || a.end - b.end || TRACK_ORDER[a.track] - TRACK_ORDER[b.track]

/**
 * A name matched from a reference clip counts only when its segments add up to 3 s over the whole meeting. Below that,
 * each of its segments on the app track takes the speaker of the nearest earlier segment of that track that is not
 * such a name, or one new `Speaker <n>` per name when there is none. The microphone track's label is never changed.
 * Returns the segments in the order they came.
 */
export function demoteBriefNames(segments: readonly MeetingSegment[], names: ReadonlySet<string>): MeetingSegment[] {
  const seconds = new Map(speakingTime(segments).map((s) => [s.speaker, s.seconds]))
  const brief = new Set([...names].filter((name) => (seconds.get(name) ?? 0) < MIN_NAMED_SEC))
  let anonymous = Math.max(0, ...segments.map((s) => Number(ANONYMOUS_RE.exec(s.speaker)?.[1] ?? 0)))
  const fresh = new Map<string, string>()
  const relabelled = new Map<MeetingSegment, string>()
  let preceding: string | null = null
  for (const segment of segments.filter((s) => s.track === 'app').sort(byStart)) {
    if (!brief.has(segment.speaker)) {
      preceding = segment.speaker
      continue
    }
    let label = preceding ?? fresh.get(segment.speaker)
    if (label === undefined) {
      label = `Speaker ${++anonymous}`
      fresh.set(segment.speaker, label)
    }
    relabelled.set(segment, label)
  }
  return segments.map((s) => {
    const speaker = relabelled.get(s)
    return speaker === undefined ? s : { ...s, speaker }
  })
}

const joinTexts = (texts: readonly string[]): string =>
  texts
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join(' ')

/** Each track's consecutive segments of one speaker less than 1 s apart, made one. */
function joinWithinTracks(segments: readonly MeetingSegment[]): MeetingSegment[] {
  const open = new Map<Track, MeetingSegment>()
  const joined: MeetingSegment[] = []
  for (const segment of [...segments].sort(byStart)) {
    const previous = open.get(segment.track)
    const apart = previous?.fallback || segment.fallback
    if (previous && !apart && previous.speaker === segment.speaker && segment.start - previous.end < JOIN_GAP_SEC) {
      previous.end = Math.max(previous.end, segment.end)
      previous.text = joinTexts([previous.text, segment.text])
      continue
    }
    const copy = { ...segment }
    open.set(segment.track, copy)
    joined.push(copy)
  }
  return joined
}

/**
 * A turn under 1.5 s with the same other speaker's turn before and after it, each at most 3 s away, becomes
 * `(<speaker>: <text>)` inside that speaker's paragraph; several in a row are folded together. A gap is measured from
 * the latest end so far, so an interjection spoken over the paragraph counts as inside it.
 */
function foldInterjections(turns: readonly MeetingTurn[]): MeetingTurn[] {
  const folded: MeetingTurn[] = []
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i] as MeetingTurn
    const around = folded[folded.length - 1]
    const inside: MeetingTurn[] = []
    let end = around?.end ?? 0
    let next = i
    while (around) {
      const candidate = turns[next]
      if (!candidate || candidate.start - end > INTERJECTION_GAP_SEC) break
      if (candidate.speaker === around.speaker || candidate.end - candidate.start >= INTERJECTION_SEC) break
      inside.push(candidate)
      end = Math.max(end, candidate.end)
      next++
    }
    const after = turns[next]
    if (
      !around ||
      inside.length === 0 ||
      after?.speaker !== around.speaker ||
      after.start - end > INTERJECTION_GAP_SEC
    ) {
      folded.push({ ...turn })
      continue
    }
    const asides = inside.map((t) => `(${t.speaker}: ${t.text})`)
    around.text = joinTexts([around.text, ...asides, after.text])
    around.end = Math.max(end, after.end)
    i = next
  }
  return folded
}

/**
 * Joins each track's close segments (`joinWithinTracks`), sorts the result by start (ties: end, then the mic first) and
 * opens a turn at each one that cannot join the turn before it. A segment joins that turn when it has the same speaker, starts at most 10 s after the turn's end and no
 * segment of another speaker intersects `[turn.start, segment.end]` (touching is no overlap). A turn's text is its
 * segments' texts trimmed and joined with one space; short interjections are then folded (`foldInterjections`) and times
 * rounded to 2 decimals.
 */
export function mergeTurns(segments: readonly MeetingSegment[]): MeetingTurn[] {
  const sorted = joinWithinTracks(segments).sort(byStart)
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
  return foldInterjections(turns.map((turn, i) => ({ ...turn, text: joinTexts(texts[i] ?? []) }))).map((turn) => ({
    ...turn,
    start: round2(turn.start),
    end: round2(turn.end),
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
