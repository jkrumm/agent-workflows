import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caught } from '../../test/support.ts'
import { pcmToWav } from '../media/audio.ts'
import { stripWavHeader } from '../speech/gemini.ts'
import { createVoiceLibrary, type ReferenceQuery, type VoiceLibrary } from './library.ts'

let stateDir: string
let library: VoiceLibrary
const voices = () => join(stateDir, 'voices')
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8)
const wav = (tag: string) => new Uint8Array(pcmToWav(new TextEncoder().encode(tag)))
const pcm = (bytes: Uint8Array) => new TextDecoder().decode(stripWavHeader(bytes))
/** A clip of `seconds` of 16 kHz mono PCM, every sample `fill`. */
const clip = (seconds: number, fill: number) =>
  new Uint8Array(pcmToWav(new Uint8Array(seconds * 32_000).fill(fill), 16_000))
const files = () => readdirSync(voices(), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
const day = (n: number) => new Date(Date.UTC(2026, 11, n))

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'agw-voices-'))
  library = createVoiceLibrary(stateDir)
})
afterEach(() => rmSync(stateDir, { recursive: true, force: true }))

describe('layout and modes', () => {
  test('the folder is 0700, every file 0600, the index has the documented shape and no temp file is left', async () => {
    await library.addClip('Anna', wav('a1'), day(1))
    await library.addClip('Anna', wav('a2'), day(2))
    expect(mode(voices())).toBe('700')
    expect(mode(join(voices(), 'anna'))).toBe('700')
    const entries = files()
    expect(entries.map((e) => e.name).sort()).toEqual(['clip-1.wav', 'clip-2.wav', 'index.json'])
    for (const entry of entries) expect(mode(join(entry.parentPath, entry.name))).toBe('600')
    expect(JSON.parse(readFileSync(join(voices(), 'index.json'), 'utf8'))).toEqual({
      version: 1,
      people: {
        Anna: {
          clips: ['clip-1.wav', 'clip-2.wav'],
          addedAt: day(1).toISOString(),
          matches: 0,
          lastMatch: null,
          recent: [],
        },
      },
    })
  })

  test('a voices folder created loose is closed to 0700 on the next write', async () => {
    await library.addClip('Anna', wav('a'))
    await Bun.$`chmod 755 ${voices()}`
    await library.addClip('Ben', wav('b'))
    expect(mode(voices())).toBe('700')
  })

  test('list carries names, counts and total seconds, no path or byte', async () => {
    await library.addClip('Anna', clip(12, 1))
    await library.addClip('Anna', clip(5, 2))
    expect(await library.list()).toEqual([{ name: 'Anna', clips: 2, seconds: 17, matches: 0, lastMatch: null }])
  })
})

describe('names', () => {
  test.each(['', '1abc', 'a b', 'a.b', 'a/b', '../x', 'x'.repeat(41), 'speaker_3', 'Speaker-12', 'SPEAKER4'])(
    'refuses %p',
    async (name) => {
      await caught(library.addClip(name, wav('x')))
      expect(await library.list()).toEqual([])
    },
  )

  test('accepts 40 characters, "_" and "-"', async () => {
    await library.addClip(`A${'b'.repeat(39)}`, wav('x'))
    await library.addClip('a_b-c', wav('x'))
    expect(await library.list()).toHaveLength(2)
  })

  test('is unique ignoring case: a second spelling adds to the first person', async () => {
    await library.addClip('Anna', wav('1'))
    expect(await library.addClip('ANNA', wav('2'))).toEqual({ name: 'Anna', clips: 2 })
    expect(await library.list()).toHaveLength(1)
  })
})

describe('clips', () => {
  test('a sixth clip deletes the oldest', async () => {
    for (let i = 1; i <= 6; i++) await library.addClip('Anna', wav(`c${i}`))
    expect(
      files()
        .map((e) => e.name)
        .sort(),
    ).toEqual(['clip-2.wav', 'clip-3.wav', 'clip-4.wav', 'clip-5.wav', 'clip-6.wav', 'index.json'])
    expect((await library.list())[0]?.clips).toBe(5)
    const [ref] = await library.selectReferences()
    expect(pcm(ref?.wav ?? new Uint8Array())).toBe('c6c5c4')
  })
})

describe('addClip, run again', () => {
  test('the same bytes are not stored twice', async () => {
    await library.addClip('Anna', wav('same'))
    expect(await library.addClip('Anna', wav('same'))).toEqual({ name: 'Anna', clips: 1 })
    expect(
      files()
        .map((e) => e.name)
        .sort(),
    ).toEqual(['clip-1.wav', 'index.json'])
  })
})

describe('forget', () => {
  test('leaves nothing of the person on disk, and keeps the others', async () => {
    await library.addClip('Anna', wav('a'))
    await library.addClip('Ben', wav('b'))
    await library.forget('anna')
    expect(readdirSync(voices()).sort()).toEqual(['ben', 'index.json'])
    expect((await library.list()).map((p) => p.name)).toEqual(['Ben'])
    expect(readFileSync(join(voices(), 'index.json'), 'utf8')).not.toContain('Anna')
  })

  test('an unknown name is an error', async () => {
    expect((await caught(library.forget('Nobody'))).message).toContain('Nobody')
  })
})

describe('selectReferences filters', () => {
  const now = day(20)
  const picked = async (query: ReferenceQuery) => (await library.selectReferences(query)).map((r) => r.name).sort()

  test('people keeps only the named enrolled voices, in any case; exclude drops a name with or without people', async () => {
    for (const name of ['Fabi', 'Mirjam', 'Abdallah']) await library.addClip(name, wav(name))
    expect(await picked({ people: ['fabi', 'MIRJAM'], now })).toEqual(['Fabi', 'Mirjam'])
    expect(await picked({ exclude: ['Abdallah'], now })).toEqual(['Fabi', 'Mirjam'])
    expect(await picked({ people: ['Fabi', 'Abdallah'], exclude: ['abdallah'], now })).toEqual(['Fabi'])
    expect(await picked({ people: [], now })).toEqual([])
    expect(await picked({ people: ['Nobody'], now })).toEqual([])
  })

  test('the cap applies after the filter', async () => {
    for (const name of ['Ann', 'Bea', 'Cal']) await library.addClip(name, wav(name))
    expect(await picked({ people: ['Bea', 'Cal'], max: 1, now })).toHaveLength(1)
  })
})

describe('selectReferences and recordMatches', () => {
  const now = day(20)
  async function enroll(names: string[]) {
    for (const name of names) await library.addClip(name, wav(name))
  }

  test('ranks by matches in the last 30 days, then the later lastMatch, then the name', async () => {
    await enroll(['Dora', 'Carl', 'Bea', 'Anna'])
    await library.recordMatches(['Bea'], day(10))
    await library.recordMatches(['Carl'], day(12))
    await library.recordMatches(['Dora', 'Carl'], day(15))
    const order = (await library.selectReferences({ max: 8, now })).map((r) => r.name)
    // Carl 2 recent; Dora and Bea 1 each (Dora's last match is later); Anna none.
    expect(order).toEqual(['Carl', 'Dora', 'Bea', 'Anna'])
  })

  test('breaks a tie of nothing by name, and joins the newest clips of each, newest first', async () => {
    await enroll(['Ben', 'Anna'])
    await library.addClip('Ben', wav('Ben-newer'))
    const refs = await library.selectReferences({ max: 8, now })
    expect(refs.map((r) => [r.name, pcm(r.wav)])).toEqual([
      ['Anna', 'Anna'],
      ['Ben', 'Ben-newerBen'],
    ])
  })

  test('list still answers when a stored clip is gone from disk', async () => {
    await library.addClip('Gone', clip(12, 4))
    await Bun.$`rm ${join(voices(), 'gone', 'clip-1.wav')}`
    expect(await library.list()).toEqual([{ name: 'Gone', clips: 1, seconds: 0, matches: 0, lastMatch: null }])
  })

  test('a person with one clip keeps its bytes as stored', async () => {
    const stored = clip(12, 7)
    await library.addClip('Solo', stored)
    const [ref] = await library.selectReferences({ now })
    expect(Buffer.compare(Buffer.from(ref?.wav ?? []), Buffer.from(stored))).toBe(0)
  })

  test('three clips of 12 s join into one reference cut at 15 s, the newest first', async () => {
    for (const fill of [1, 2, 3]) await library.addClip('Trio', clip(12, fill))
    const [ref] = await library.selectReferences({ now })
    const samples = stripWavHeader(ref?.wav ?? new Uint8Array())
    expect(samples.byteLength).toBe(15 * 32_000)
    expect(samples[0]).toBe(3)
    expect(samples[12 * 32_000 - 1]).toBe(3)
    expect(samples[12 * 32_000]).toBe(2)
    expect(samples[15 * 32_000 - 1]).toBe(2)
  })

  test('with no recent matches, the later lastMatch ranks first and a person never matched ranks last', async () => {
    await enroll(['Ann', 'Bea', 'Cal'])
    await library.recordMatches(['Bea'], new Date('2026-10-01T00:00:00Z'))
    await library.recordMatches(['Cal'], new Date('2026-12-01T00:00:00Z'))
    const far = new Date(Date.UTC(2027, 0, 2))
    expect((await library.selectReferences({ max: 8, now: far })).map((r) => r.name)).toEqual(['Cal', 'Bea', 'Ann'])
  })

  test('caps at max, 8 by default', async () => {
    await enroll(Array.from({ length: 10 }, (_, i) => `P${String.fromCharCode(97 + i)}`))
    expect(await library.selectReferences({ max: 8, now })).toHaveLength(8)
    expect(await library.selectReferences({ max: 3, now })).toHaveLength(3)
    expect(await library.selectReferences({ now })).toHaveLength(8)
  })

  test('a lifetime count does not outrank recent matches: matches older than 30 days stop counting', async () => {
    await enroll(['Old', 'New'])
    await library.recordMatches(['Old'], day(1))
    await library.recordMatches(['Old'], day(2))
    await library.recordMatches(['New'], day(18))
    const far = new Date(Date.UTC(2027, 0, 2))
    expect((await library.selectReferences({ max: 8, now: far })).map((r) => r.name)).toEqual(['New', 'Old'])
  })

  test('recordMatches counts, stamps lastMatch, appends to recent and drops entries older than 30 days', async () => {
    await enroll(['Anna'])
    await library.recordMatches(['Anna'], new Date('2026-10-01T00:00:00Z'))
    await library.recordMatches(['anna', 'Anna', 'Unknown'], new Date('2026-12-01T00:00:00Z'))
    const index = JSON.parse(readFileSync(join(voices(), 'index.json'), 'utf8'))
    expect(index.people.Anna).toMatchObject({
      matches: 2,
      lastMatch: '2026-12-01T00:00:00.000Z',
      recent: ['2026-12-01T00:00:00.000Z'],
    })
    expect(Object.keys(index.people)).toEqual(['Anna'])
  })
})
