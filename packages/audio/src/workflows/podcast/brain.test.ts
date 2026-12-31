import { describe, expect, test } from 'bun:test'
import type { BrainCapabilities } from './brain.ts'
import { brainPort } from './brain.ts'
import type { BrainHit } from './ports.ts'

const signal = new AbortController().signal
const hit = (path: string): BrainHit => ({ path, line: 1, snippet: `${path} needle` })

/** The two vault capabilities as the podcast calls them; `calls` counts the reads that reach the capability. */
function capabilities(matches: BrainHit[], notes: Record<string, string>, calls: string[] = []): BrainCapabilities {
  return {
    search: { call: async () => ({ matches, warnings: ['one warning'] }) },
    read: {
      call: async ({ note }: { note: string }) => {
        calls.push(note)
        const text = notes[note]
        return text === undefined
          ? { found: false, reason: `"${note}": not found` }
          : { found: true, path: note, frontmatter: '', body: text, truncated: false }
      },
    },
  } as unknown as BrainCapabilities
}

describe('podcast brain port: the diary and the person notes', () => {
  test('a search hit there is dropped; other hits and the warnings pass through', async () => {
    const port = brainPort(
      capabilities(
        [
          hit('Areas/Tagebuch/2026-01-01.md'),
          hit('Areas/Personen/Anna.md'),
          hit('wiki/Podcast.md'),
          hit('Areas/Health/x.md'),
        ],
        {},
      ),
    )
    const result = await port.search('needle', 8, signal)
    expect(result.matches.map((m) => m.path)).toEqual(['wiki/Podcast.md', 'Areas/Health/x.md'])
    expect(result.warnings).toEqual(['one warning'])
  })

  test('a read of the diary or a person note is "not found" and never reaches the capability', async () => {
    const calls: string[] = []
    const port = brainPort(capabilities([], { 'Areas/Tagebuch/2026-01-01.md': 'diary' }, calls))
    for (const path of [
      'Areas/Tagebuch/2026-01-01.md',
      'Areas/Personen/Anna.md',
      './Areas/Tagebuch/2026-01-01.md',
      'Areas/./Personen/Anna.md',
    ]) {
      const note = await port.read(path, 1000, signal)
      expect(note).toMatchObject({ found: false, reason: expect.stringContaining('not read by the podcast') })
    }
    expect(calls).toEqual([])
  })

  test('a path that the capability resolves into the diary is "not found"; a note elsewhere is read', async () => {
    // The capability drops a "./" and returns the canonical path; the port checks that path too.
    const resolving: BrainCapabilities = {
      search: { call: async () => ({ matches: [], warnings: [] }) },
      read: {
        call: async ({ note }: { note: string }) => ({
          found: true,
          path: note.replace(/^\.\//, ''),
          frontmatter: '',
          body: 'diary',
          truncated: false,
        }),
      },
    } as unknown as BrainCapabilities
    expect((await brainPort(resolving).read('./Areas/Tagebuch/x.md', 1000, signal)).found).toBe(false)
    const port = brainPort(capabilities([], { 'wiki/Podcast.md': 'podcast body' }))
    expect(await port.read('wiki/Podcast.md', 1000, signal)).toMatchObject({ found: true, body: 'podcast body' })
  })
})
