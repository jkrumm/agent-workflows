import { describe, expect, test } from 'bun:test'
import { type MeetingSegment, mergeTurns, speakingTime } from './turns.ts'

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
    const turns = mergeTurns([seg('app', 'Ada', 0, 2, 'a'), seg('mic', 'Me', 3, 4, 'm'), seg('app', 'Ada', 5, 6, 'b')])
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
