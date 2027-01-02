import { fakeTransports } from '@agent-workflows/testing/transports'
import { describe, expect, test } from 'bun:test'
import { createYoutube } from '../web/youtube.ts'
import { resolveWebDeps } from '../web/deps.ts'
import { createVideoSummary } from './video-summary.ts'

const ID = 'dQw4w9WgXcQ'
const track = (languageCode: string, kind?: string) => ({
  languageCode,
  baseUrl: `https://www.youtube.com/api/timedtext?l=${languageCode}`,
  ...(kind ? { kind } : {}),
})

/** YouTube as `web.youtube` sees it: one video of 100 s with the given caption and audio tracks. */
function youtube(tracks: ReturnType<typeof track>[], audio: string[] = []) {
  const fetch = async (url: string) => {
    if (url.includes('/youtubei/')) {
      return Response.json({
        playabilityStatus: { status: 'OK' },
        videoDetails: { title: 'A video', lengthSeconds: '100' },
        microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01' } },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: tracks,
            audioTracks: audio.map((audioTrackId) => ({ audioTrackId })),
          },
        },
      })
    }
    const language = new URL(url).searchParams.get('l')
    return Response.json({ events: [{ tStartMs: 65_000, segs: [{ utf8: `spoken ${language}` }] }] })
  }
  return createYoutube(resolveWebDeps({ fetch }))
}

const model = (answer: unknown) => fakeTransports({ anthropic: [{ text: JSON.stringify(answer) }] })
const GOOD = { tldr: 'It says something.', points: [{ emoji: '💡', heading: 'One thing', text: 'First', at: '1:05' }] }

describe('video.summary', () => {
  test('summarizes the transcript with timestamps turned into seconds, those outside the video dropped', async () => {
    const transports = model({
      ...GOOD,
      points: [...GOOD.points, { heading: 'Invented', text: 'Made up', at: '59:00' }],
    })
    const result = await createVideoSummary({ transports }, youtube([track('de', 'asr')])).call({ url: ID })
    expect(result).toEqual({
      videoId: ID,
      title: 'A video',
      tldr: 'It says something.',
      points: [{ emoji: '💡', heading: 'One thing', text: 'First', seconds: 65 }],
      truncated: false,
    })
    expect(transports.chatCalls[0]?.request.prompt).toContain('[1:05] spoken de')
  })

  test('a point without an emoji is kept without one', async () => {
    const transports = model({ ...GOOD, points: [{ heading: 'One thing', text: 'First', at: '1:05' }] })
    const result = await createVideoSummary({ transports }, youtube([track('de', 'asr')])).call({ url: ID })
    expect(result.points).toEqual([{ emoji: '', heading: 'One thing', text: 'First', seconds: 65 }])
    expect(transports.chatCalls).toHaveLength(1)
  })

  test('reads the spoken language, not a translated caption track of the preferred one', async () => {
    const transports = model(GOOD)
    await createVideoSummary({ transports }, youtube([track('de'), track('en', 'asr')])).call({ url: ID })
    expect(transports.chatCalls[0]?.request.prompt).toContain('spoken en')
  })

  const dubbed = [track('ar', 'asr'), track('de', 'asr'), track('en-US', 'asr'), track('fr', 'asr')]
  const promptOf = async (tracks: ReturnType<typeof track>[], audio: string[] = []) => {
    const transports = model(GOOD)
    await createVideoSummary({ transports }, youtube(tracks, audio)).call({ url: ID })
    return transports.chatCalls[0]?.request.prompt
  }

  test('of several auto tracks the original audio is read, not the first, and summarized in English', async () => {
    const prompt = await promptOf(dubbed, ['ar.10', 'de-DE.10', 'en-US.10', 'fr.4'])
    expect(prompt).toContain('spoken fr')
    expect(prompt).toContain('written in English')
  })

  test('a German original is read and summarized in German, its manual track before the auto one', async () => {
    const prompt = await promptOf([...dubbed, track('de-DE')], ['de-DE.4', 'en-US.10'])
    expect(prompt).toContain('spoken de-DE')
    expect(prompt).toContain('written in German')
  })

  test('several auto tracks and no original: English where there is one', async () => {
    expect(await promptOf(dubbed)).toContain('spoken en-US')
  })

  test('several auto tracks, no original and no English: the preferred track, as web.youtube picks it', async () => {
    const prompt = await promptOf([track('ar', 'asr'), track('de', 'asr')])
    expect(prompt).toContain('spoken de')
  })

  test('a single auto track in another language is summarized in English', async () => {
    const prompt = await promptOf([track('fr', 'asr')])
    expect(prompt).toContain('spoken fr')
    expect(prompt).toContain('written in English')
  })

  test('a video without captions is NOT_FOUND and no model is called', async () => {
    const transports = model(GOOD)
    const call = createVideoSummary({ transports }, youtube([])).call({ url: ID })
    await expect(call).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(transports.chatCalls).toHaveLength(0)
  })

  test('no timestamp inside the video is INVALID_OUTPUT, never an empty summary', async () => {
    const transports = model({ ...GOOD, points: [{ heading: 'Invented', text: 'Made up', at: '59:00' }] })
    const call = createVideoSummary({ transports }, youtube([track('de', 'asr')])).call({ url: ID })
    await expect(call).rejects.toMatchObject({ code: 'INVALID_OUTPUT' })
  })
})
