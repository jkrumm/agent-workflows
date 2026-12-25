import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cancelled, InfraError, Shutdown } from '@agent-workflows/runtime'
import type { ProduceConfig } from './config.ts'
import { store } from './files.ts'
import { publishEpisode } from './index.ts'
import { episodeInput, fakeAudiobookshelf } from './testing.ts'

/** Publishes one episode while the step aborts with `reason` during the upload. */
async function publishAbortedInUpload(reason: Error) {
  const dir = await mkdtemp(join(tmpdir(), 'agw-publish-'))
  const fake = fakeAudiobookshelf()
  const step = new AbortController()
  const fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/upload')) step.abort(reason)
    return fake.impl(url, init)
  }) as unknown as typeof globalThis.fetch
  try {
    const outcome = await publishEpisode({
      input: episodeInput(),
      config: {
        abs: { url: 'https://abs.example.com', apiKey: 'test-abs-key', library: 'Podcasts' },
        author: 'Hermes',
        seriesDescription: 'A show.',
      } as ProduceConfig,
      deps: { abs: { fetch, sleep: async () => {} } },
      filename: '2026-10-29 Episode [3965afde].mp3',
      mp3: await store(join(dir, 'episode.mp3'), new Uint8Array([1, 2, 3])),
      cover: null,
      signal: step.signal,
      key: 'run:publish',
    }).catch((error: unknown) => error)
    return { outcome, fake }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('publishEpisode: an abort during the upload', () => {
  test('a shutdown or lease loss lets the publish finish', async () => {
    for (const reason of [new Shutdown('runtime closing'), new InfraError('lease lost')]) {
      const { outcome, fake } = await publishAbortedInUpload(reason)
      expect(outcome).toMatchObject({ publish: { ok: true } })
      expect(fake.count('POST', '/api/libraries/lib1/scan')).toBe(1)
      expect(fake.count('PATCH', '/api/items/item1/media')).toBe(1)
    }
  })

  test('a cancel ends it: no further request', async () => {
    const reason = new Cancelled('podcast-run')
    const { outcome, fake } = await publishAbortedInUpload(reason)
    expect(outcome).toBe(reason)
    expect(fake.calls.at(-1)?.path).toBe('/api/upload')
  })
})
