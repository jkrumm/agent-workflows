// The service worker: the one place that holds the door's token and calls it.
import type { SummarizeRequest, SummarizeResponse, Summary } from './messages.ts'

/** Below Chrome's 30 s idle stop: an extension API call resets the timer while the answer's body is on its way. */
const KEEP_ALIVE_MS = 20_000
const VIDEO_ID = /^[\w-]{11}$/

/** Written beside the built scripts at delivery (`build.ts`); the page cannot read it. */
interface Config {
  url: string
  token: string
}

async function summarize(videoId: string): Promise<SummarizeResponse> {
  const keepAlive = setInterval(() => void chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS)
  try {
    const config = (await (await fetch(chrome.runtime.getURL('config.json'))).json()) as Config
    const response = await fetch(new URL('/door/youtube/summary', config.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
    })
    // A slow summary answers 200 before it is done, so the body says what happened, not the status.
    const body = (await response.json()) as Partial<Summary> & { error?: { message: string } }
    if (body.error) return { ok: false, message: body.error.message }
    if (!response.ok || !body.points) return { ok: false, message: `The summary failed (HTTP ${response.status}).` }
    return { ok: true, summary: body as Summary }
  } catch (error) {
    console.error('summarize failed', error)
    return { ok: false, message: 'The summary service cannot be reached.' }
  } finally {
    clearInterval(keepAlive)
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type, videoId } = (message ?? {}) as Partial<SummarizeRequest>
  if (sender.id !== chrome.runtime.id || type !== 'summarize' || !videoId || !VIDEO_ID.test(videoId)) return false
  void summarize(videoId).then(sendResponse)
  // The answer comes later: keeps the message channel open.
  return true
})
