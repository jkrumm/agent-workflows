import { describe, expect, test } from 'bun:test'
import { demoteBriefNames, type MeetingSegment, mergeTurns, speakingTime } from './turns.ts'

const seg = (track: 'mic' | 'app', speaker: string, start: number, end: number, text: string): MeetingSegment => ({
  track,
  speaker,
  start,
  end,
  text,
})

describe('mergeTurns', () => {
  test('consecutive segments of one speaker become one turn, texts trimmed and joined with one space', () => {
    expect(mergeTurns([seg('app', 'Ada', 0, 2, ' Hello '), seg('app', 'Ada', 2.5, 4.123, ' there.')])).toEqual([
      { speaker: 'Ada', start: 0, end: 4.12, text: 'Hello there.' },
    ])
  })

  test('both tracks are merged by start, whatever order they come in', () => {
    const turns = mergeTurns([seg('app', 'Ada', 5, 7, 'Fine.'), seg('mic', 'Me', 0, 4, 'How are you?')])
    expect(turns.map((t) => [t.speaker, t.text])).toEqual([
      ['Me', 'How are you?'],
      ['Ada', 'Fine.'],
    ])
  })

  test('a segment of another speaker in between splits the turn', () => {
    const turns = mergeTurns([seg('app', 'Ada', 0, 2, 'a'), seg('mic', 'Me', 3, 5, 'm'), seg('app', 'Ada', 6, 7, 'b')])
    expect(turns.map((t) => t.speaker)).toEqual(['Ada', 'Me', 'Ada'])
  })

  test('an overlap blocks a merge even when the other speaker started first', () => {
    // sorted: Me 0-20, Ada 1-3, Ada 4-6: the second Ada follows the first directly, but Me speaks over both
    const turns = mergeTurns([
      seg('mic', 'Me', 0, 20, 'long'),
      seg('app', 'Ada', 1, 3, 'x'),
      seg('app', 'Ada', 4, 6, 'y'),
    ])
    expect(turns.map((t) => t.text)).toEqual(['long', 'x', 'y'])
  })

  test('a gap of more than 10 s splits, exactly 10 s does not', () => {
    expect(mergeTurns([seg('app', 'Ada', 0, 1, 'a'), seg('app', 'Ada', 11, 12, 'b')])).toHaveLength(1)
    expect(mergeTurns([seg('app', 'Ada', 0, 1, 'a'), seg('app', 'Ada', 11.01, 12, 'b')])).toHaveLength(2)
  })

  test('ties on start order by end, then the mic first', () => {
    const turns = mergeTurns([
      seg('app', 'Ada', 0, 3, 'app'),
      seg('mic', 'Me', 0, 3, 'mic'),
      seg('app', 'Bob', 0, 2, 'short'),
    ])
    expect(turns.map((t) => t.text)).toEqual(['short', 'mic', 'app'])
  })

  test('nothing in, nothing out', () => {
    expect(mergeTurns([])).toEqual([])
  })
})

describe('mergeTurns: segments of one track', () => {
  test('under 1 s apart they are one before the tracks merge, so the other track does not cut into them', () => {
    const turns = mergeTurns([
      seg('mic', 'Me', 0, 1, 'one'),
      seg('app', 'Ada', 1.2, 4, 'other'),
      seg('mic', 'Me', 1.9, 3, 'two'),
    ])
    expect(turns.map((t) => [t.speaker, t.text])).toEqual([
      ['Me', 'one two'],
      ['Ada', 'other'],
    ])
  })

  test('1 s apart they stay two, and so do two speakers however close', () => {
    const apart = mergeTurns([
      seg('mic', 'Me', 0, 2, 'one'),
      seg('app', 'Ada', 2.2, 5, 'other'),
      seg('mic', 'Me', 3, 5, 'two'),
    ])
    expect(apart.map((t) => t.text)).toEqual(['one', 'other', 'two'])
    expect(mergeTurns([seg('app', 'Ada', 0, 2, 'a'), seg('app', 'Bob', 2.1, 4, 'b')])).toHaveLength(2)
  })
})

describe('mergeTurns: interjections', () => {
  const texts = (segments: MeetingSegment[]) => mergeTurns(segments).map((t) => [t.speaker, t.text])

  test("a short turn between two of another speaker's is folded into one paragraph", () => {
    const turns = mergeTurns([
      seg('app', 'Ada', 0, 4, 'First part'),
      seg('mic', 'Me', 5, 6, 'yes'),
      seg('app', 'Ada', 7, 9, 'second part'),
    ])
    expect(turns).toEqual([{ speaker: 'Ada', start: 0, end: 9, text: 'First part (Me: yes) second part' }])
  })

  test('one spoken over the paragraph counts as inside it', () => {
    expect(
      texts([seg('app', 'Ada', 0, 20, 'long'), seg('mic', 'Me', 5, 5.5, 'mhm'), seg('app', 'Ada', 21, 24, 'more')]),
    ).toEqual([['Ada', 'long (Me: mhm) more']])
  })

  test('several in a row, and one after another, all fold', () => {
    expect(
      texts([
        seg('app', 'Ada', 0, 4, 'a'),
        seg('mic', 'Me', 4.5, 5, 'x'),
        seg('app', 'Bob', 5.2, 5.8, 'y'),
        seg('app', 'Ada', 7, 9, 'b'),
        seg('mic', 'Me', 10, 10.5, 'z'),
        seg('app', 'Ada', 11, 13, 'c'),
      ]),
    ).toEqual([['Ada', 'a (Me: x) (Bob: y) b (Me: z) c']])
  })

  test('1.5 s is no interjection', () => {
    expect(
      texts([seg('app', 'Ada', 0, 4, 'a'), seg('mic', 'Me', 5, 6.5, 'x'), seg('app', 'Ada', 7, 9, 'b')]),
    ).toHaveLength(3)
  })

  test('more than 3 s before or after splits the paragraph', () => {
    expect(
      texts([seg('app', 'Ada', 0, 4, 'a'), seg('mic', 'Me', 7.5, 8, 'x'), seg('app', 'Ada', 9, 11, 'b')]),
    ).toHaveLength(3)
    expect(
      texts([seg('app', 'Ada', 0, 4, 'a'), seg('mic', 'Me', 5, 6, 'x'), seg('app', 'Ada', 9.5, 11, 'b')]),
    ).toHaveLength(3)
  })

  test('between two different speakers it stays a turn of its own', () => {
    expect(
      texts([seg('app', 'Ada', 0, 4, 'a'), seg('mic', 'Me', 5, 6, 'x'), seg('app', 'Bob', 7, 9, 'b')]),
    ).toHaveLength(3)
  })
})

describe('demoteBriefNames', () => {
  const names = new Set(['Ada', 'Bob'])
  const labels = (segments: MeetingSegment[]) => demoteBriefNames(segments, names).map((s) => s.speaker)

  test('a name under 3 s in the whole meeting takes the speaker before it on the app track', () => {
    expect(
      labels([
        seg('app', 'Ada', 0, 5, 'a'),
        seg('mic', 'Me', 5, 6, 'm'),
        seg('app', 'Bob', 7, 8, 'b'),
        seg('app', 'Bob', 9, 10, 'c'),
      ]),
    ).toEqual(['Ada', 'Me', 'Ada', 'Ada'])
  })

  test('with none before it, one new Speaker number per name', () => {
    expect(
      labels([
        seg('app', 'Bob', 0, 0.1, 'b'),
        seg('app', 'Ada', 0.5, 1, 'a'),
        seg('app', 'Bob', 2, 2.5, 'c'),
        seg('app', 'Speaker 4', 3, 5, 'd'),
      ]),
    ).toEqual(['Speaker 5', 'Speaker 6', 'Speaker 5', 'Speaker 4'])
  })

  test('3 s in total keeps the name, however it is spread', () => {
    expect(labels([seg('app', 'Bob', 0, 1.5, 'b'), seg('app', 'Bob', 60, 61.5, 'c')])).toEqual(['Bob', 'Bob'])
  })

  test("the microphone track keeps its label, and its time counts for the owner's name", () => {
    expect(labels([seg('mic', 'Ada', 0, 1, 'm')])).toEqual(['Ada'])
    expect(labels([seg('mic', 'Ada', 0, 4, 'm'), seg('app', 'Ada', 5, 5.5, 'echo')])).toEqual(['Ada', 'Ada'])
  })
})

describe('speakingTime', () => {
  test('sums segment seconds per speaker, longest first', () => {
    expect(
      speakingTime([seg('app', 'Ada', 0, 2, 'a'), seg('mic', 'Me', 3, 9, 'b'), seg('app', 'Ada', 10, 11.5, 'c')]),
    ).toEqual([
      { speaker: 'Me', seconds: 6 },
      { speaker: 'Ada', seconds: 3.5 },
    ])
  })
})
