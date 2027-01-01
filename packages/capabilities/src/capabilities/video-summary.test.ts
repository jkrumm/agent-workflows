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

/** YouTube as `web.youtube` sees it: one video of 100 s with the given caption tracks. */
function youtube(tracks: ReturnType<typeof track>[]) {
  const fetch = async (url: string) => {
    if (url.includes('/youtubei/')) {
      return Response.json({
        playabilityStatus: { status: 'OK' },
        videoDetails: { title: 'A video', lengthSeconds: '100' },
        microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01' } },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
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
