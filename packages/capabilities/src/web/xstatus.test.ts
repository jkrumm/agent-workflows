import { describe, expect, test } from 'bun:test'
import { resolveWebDeps } from './deps.ts'
import { readXStatus, xStatusId } from './xstatus.ts'

const fixture = (await Bun.file(new URL('./test-fixtures/fxtwitter-thread.json', import.meta.url)).json()) as {
  status: { id: string; url: string }
  thread: { text: string }[]
}
const ID = fixture.status.id
const signal = new AbortController().signal

/** The API's deps: `answer` gives the response for each path; every request is recorded. */
function api(answer: (path: string) => Response) {
  const sent: string[] = []
  const deps = resolveWebDeps({
    fetch: async (url) => {
      sent.push(url)
      return answer(new URL(url).pathname)
    },
  })
  return { deps, sent }
}

const thread = () => Response.json(fixture)

describe('xStatusId', () => {
  test('a status URL of x.com or twitter.com names its numeric id; nothing else does', () => {
    expect(
      [
        'https://x.com/example_author/status/1900000000000000001',
        'https://www.x.com/example_author/status/12/photo/1',
        'https://twitter.com/example_author/status/12?s=20',
        'https://x.com/i/status/12',
      ].map(xStatusId),
    ).toEqual(['1900000000000000001', '12', '12', '12'])
    expect(
      [
        'https://x.com/home',
        'https://x.com/example_author/status/abc',
        `https://x.com/example_author/status/${'1'.repeat(21)}`,
        'https://example.com/example_author/status/12',
        'https://x.com.evil.example/example_author/status/12',
        'ftp://x.com/example_author/status/12',
        'not a url',
      ].map(xStatusId),
    ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined])
  })
})

describe('readXStatus', () => {
  test('a thread of long posts comes back whole and in order, the quote under its post, one request', async () => {
    const { deps, sent } = api((path) => (path.startsWith('/2/thread/') ? thread() : new Response('', { status: 500 })))
    const out = await readXStatus(deps, ID, signal)
    if (!out.ok) throw new Error(out.message)
    expect(out.finalUrl).toBe(fixture.status.url)
    const [root, long1, long2] = fixture.thread.map((p) => p.text)
    expect(out.text.indexOf(root!)).toBeGreaterThan(0)
    expect(out.text.indexOf(root!)).toBeLessThan(out.text.indexOf(long1!))
    expect(out.text).toContain(long1!)
    expect(out.text.indexOf(long1!)).toBeLessThan(out.text.indexOf(long2!))
    expect(out.text).toContain(long2!)
    expect(out.text).toContain('END OF POST 2.')
    expect(out.text).toContain('Quoted post by @example_other')
    expect(sent).toEqual([`https://api.fxtwitter.com/2/thread/${ID}`])
  })

  test('a 400 from the thread answer is asked of the conversation; its answer is the read', async () => {
    const { deps, sent } = api((path) =>
      path.startsWith('/2/thread/') ? new Response('{"code":400}', { status: 400 }) : thread(),
    )
    const out = await readXStatus(deps, ID, signal)
    expect(out).toMatchObject({ ok: true, finalUrl: fixture.status.url })
    expect(sent).toEqual([`https://api.fxtwitter.com/2/thread/${ID}`, `https://api.fxtwitter.com/2/conversation/${ID}`])
  })

  test('a 400 from both answers is a miss the chain moves past', async () => {
    const { deps } = api(() => new Response('{"code":400,"message":"id"}', { status: 400 }))
    expect(await readXStatus(deps, ID, signal)).toEqual({
      ok: false,
      outcome: 'failed',
      message: 'fxtwitter-api: HTTP 400',
    })
  })

  test('a malformed body is a miss, and so is a 404 (missing)', async () => {
    const malformed = api(() => Response.json({ nope: true }))
    expect(await readXStatus(malformed.deps, ID, signal)).toEqual({
      ok: false,
      outcome: 'failed',
      message: 'fxtwitter-api: unreadable answer',
    })
    const missing = api(() => new Response('{}', { status: 404 }))
    expect(await readXStatus(missing.deps, ID, signal)).toMatchObject({ ok: false, outcome: 'missing' })
  })

  test('a network error is a failed miss that names the error', async () => {
    const deps = resolveWebDeps({
      fetch: async () => {
        throw new TypeError('socket hang up')
      },
    })
    const out = await readXStatus(deps, ID, signal)
    expect(out).toMatchObject({ ok: false, outcome: 'failed' })
    expect(out.ok ? '' : out.message).toContain('socket hang up')
  })
})
