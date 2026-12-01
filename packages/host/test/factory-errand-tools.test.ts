import { describe, expect, test } from 'bun:test'
import type { Json } from '@agent-workflows/runtime'
import type { Exec, ExecResult } from '../src/process.ts'
import { type ErrandReadPorts, errandReads, MAX_URLS, urlsIn } from '../src/workflows/factory-errand/tools.ts'

/** The message a promise rejects with; fails the test when it resolves. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    (value) => {
      throw new Error(`resolved with ${JSON.stringify(value)}`)
    },
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

const HOME = '/srv/home/owner'
const PUBLIC = '93.184.216.34'
const signal = new AbortController().signal

type Sent = { url: string; init: RequestInit; pin: string[] | undefined }

function ports(options: { addresses?: string[]; status?: number; ran?: Partial<ExecResult> } = {}) {
  const sent: Sent[] = []
  const ran: { argv: string[]; env: Record<string, string> }[] = []
  const exec: Exec = async (argv, { env = {} }) => {
    ran.push({ argv: [...argv], env })
    return { code: 0, stdout: 'out', stderr: '', timedOut: false, ...options.ran }
  }
  const sources: Record<string, string | undefined>[] = []
  const reads: ErrandReadPorts = {
    runner: (source) => {
      sources.push(source)
      return exec
    },
    web: {
      resolve: async () => options.addresses ?? [PUBLIC],
      fetch: async (url, init, pin) => {
        sent.push({ url, init, pin: pin?.addresses })
        return new Response('the page body', {
          status: options.status ?? 200,
          headers: { location: 'https://elsewhere.example.com/' },
        })
      },
    },
  }
  return { reads, sent, ran, sources }
}

const errand = (detail: string) => ({ summary: 'Check that the page answers', detail, command: null })
const tools = (detail: string, p = ports()) => errandReads(errand(detail), HOME, p.reads)

describe('the URLs an Errand names', () => {
  test('come from every field, without the punctuation that closes them', () => {
    const found = urlsIn({
      summary: 'Open https://a.example.com/x.',
      detail: 'See (https://b.example.com/y) and `http://c.example.com`, <https://d.example.com/z>!',
      command: "curl 'https://e.example.com/health'",
    })
    expect([...found].toSorted()).toEqual([
      'http://c.example.com',
      'https://a.example.com/x',
      'https://b.example.com/y',
      'https://d.example.com/z',
      'https://e.example.com/health',
    ])
  })
})

describe('a URL that is not written whole', () => {
  test.each([
    'https://ci.example.com/hooks/{id}?run=1',
    'https://ci.example.com/jobs/<id>',
    'https://ci.example.com/jobs/$JOB',
    'curl https://ci.example.com/runs/"$RUN"/status',
    `curl 'https://ci.example.com/jobs/'"$JOB"'/status'`,
    `curl "https://ci.example.com/jobs/"$JOB`,
    'curl https://ci.example.com/long/\\\npath',
  ])('names nothing, not the part before its placeholder: %s', (command) => {
    expect([...urlsIn({ summary: 'Run it', command })]).toEqual([])
  })

  test('while a bracket of its own, a Markdown link and a quoted URL ending a question are whole', () => {
    const found = urlsIn({
      summary: 'Can you open `https://app.example.com/health`?',
      detail: 'Read [the page](https://example.com/wiki/Foo_(bar)) or [https://a.example.com](https://b.example.com).',
    })
    expect([...found].toSorted()).toEqual([
      'https://a.example.com',
      'https://app.example.com/health',
      'https://b.example.com',
      'https://example.com/wiki/Foo_(bar)',
    ])
  })
})

describe('a command that was cut short', () => {
  test('is a read not tried, never the way’s own answer', async () => {
    for (const ran of [
      { code: null, timedOut: true },
      { code: null, stderr: 'no such file' },
    ]) {
      const reads = tools('', ports({ ran }))
      expect(await rejection(reads.github_get({ path: 'repos/example/app' }, { signal }))).toMatch(/^not tried: /)
      expect(await rejection(reads.sudo_list({ argv: ['ls'] }, { signal }))).toMatch(/^not tried: /)
    }
  })
})

describe('url_status', () => {
  const URL_NAMED = 'https://app.example.com/health'

  test('is one GET of a named URL to the vetted address, answering the status alone', async () => {
    const p = ports({ status: 302 })
    const answer = await tools(`See ${URL_NAMED}`, p).url_status({ url: URL_NAMED }, { signal })
    expect(answer).toEqual({ status: 302 })
    expect(p.sent).toHaveLength(1)
    expect(p.sent[0]).toMatchObject({ url: URL_NAMED, pin: [PUBLIC], init: { method: 'GET', redirect: 'manual' } })
    expect(p.sent[0]?.init.headers).toEqual({ 'user-agent': 'agent-workflows', accept: '*/*' })
    expect(p.sent[0]?.init.body).toBeUndefined()
  })

  test('refuses a URL the Errand does not name, one with a query, and any other argument', async () => {
    const p = ports()
    const read = tools(`See ${URL_NAMED} and https://app.example.com/hook?token=abc`, p).url_status
    const refusedArgs: Record<string, Json>[] = [
      { url: `${URL_NAMED}/c2VjcmV0` },
      { url: 'https://other.example.com/health' },
      { url: 'https://app.example.com/hook?token=abc' },
      { url: URL_NAMED, method: 'POST' },
    ]
    for (const args of refusedArgs) {
      expect(await rejection(read(args, { signal }))).toMatch(/^not tried: /)
    }
    expect(p.sent).toEqual([])
  })

  test('refuses an internal name, a private address and a URL with credentials', async () => {
    for (const [url, addresses] of [
      ['http://localhost:3000/health', [PUBLIC]],
      ['https://box.tailnet.ts.net/', [PUBLIC]],
      ['https://app.example.com/', ['127.0.0.1']],
      ['https://app.example.com/', ['100.64.0.1']],
      ['https://user:pass@app.example.com/', [PUBLIC]],
    ] as const) {
      const p = ports({ addresses: [...addresses] })
      expect(await rejection(tools(url, p).url_status({ url }, { signal }))).toMatch(/^not tried: /)
      expect(p.sent).toEqual([])
    }
  })

  test(`requests each URL once, and no more than ${MAX_URLS} of them`, async () => {
    const p = ports()
    const urls = Array.from({ length: MAX_URLS + 1 }, (_, i) => `https://app.example.com/${i}`)
    const read = tools(urls.join(' '), p).url_status
    for (const url of [...urls.slice(0, MAX_URLS), urls[0]!]) await read({ url }, { signal })
    expect(p.sent).toHaveLength(MAX_URLS)
    expect(await rejection(read({ url: urls[MAX_URLS]! }, { signal }))).toMatch('requested already')
  })
})

describe('github_get', () => {
  test('runs gh api with GET and the path as one argument, on a built environment', async () => {
    const p = ports()
    const path = 'repos/example/app/actions/runs?per_page=5&branch=main'
    expect(await tools('', p).github_get({ path }, { signal })).toEqual({ exitCode: 0, stdout: 'out', stderr: '' })
    expect(p.ran[0]?.argv).toEqual(['gh', 'api', '--method', 'GET', '--', path])
    expect(Object.keys(p.ran[0]!.env).toSorted()).toEqual([
      'GH_CONFIG_DIR',
      'GH_NO_UPDATE_NOTIFIER',
      'GH_PROMPT_DISABLED',
      'HOME',
      'NO_COLOR',
    ])
    expect(p.ran[0]?.env).toMatchObject({ HOME, GH_CONFIG_DIR: `${HOME}/.config/gh` })
  })

  test('takes a relative REST path only: no flag, host, graphql or second argument', async () => {
    const p = ports()
    const read = tools('', p).github_get
    for (const path of [
      '--method=DELETE',
      '-XDELETE',
      'https://evil.example.com/x',
      '//evil.example.com/x',
      'graphql',
      '/graphql?query=x',
      'repos/example/app -f name=x',
      'repos/{owner}/{repo}',
      'repos/example/app\n--method\nDELETE',
    ]) {
      expect(await rejection(read({ path }, { signal }))).toMatch(/^not tried: /)
    }
    expect(await rejection(read({ path: 'repos/example/app', method: 'DELETE' }, { signal }))).toMatch('not tried')
    expect(p.ran).toEqual([])
  })
})

describe('sudo_list', () => {
  test('always lists, with the command behind -- as separate arguments', async () => {
    const p = ports()
    await tools('', p).sudo_list({ argv: ['-s', 'rm', '-rf', '/tmp/x y'] }, { signal })
    expect(p.ran[0]?.argv).toEqual(['/usr/bin/sudo', '-n', '-ll', '--', '-s', 'rm', '-rf', '/tmp/x y'])
    expect(Object.keys(p.ran[0]!.env).toSorted()).toEqual(['HOME', 'LANG'])
    // The runner may pass on a PATH alone, with the sbin directories the LaunchAgent's leaves out.
    expect(p.sources.map((source) => Object.keys(source))).toEqual([['PATH']])
    expect(p.sources[0]?.PATH).toEndWith(':/bin:/usr/sbin:/sbin')
  })

  test('takes a command, not an empty list, a string or a NUL byte', async () => {
    const p = ports()
    const read = tools('', p).sudo_list
    const refusedArgs: Record<string, Json>[] = [{ argv: [] }, { argv: 'launchctl list' }, { argv: ['a\0b'] }, {}]
    for (const args of refusedArgs) {
      expect(await rejection(read(args, { signal }))).toMatch(/^not tried: /)
    }
    expect(p.ran).toEqual([])
  })
})
