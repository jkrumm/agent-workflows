import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FakeGateway, messageResponse, startFakeGateway } from '@agent-workflows/testing/gateway'
import { resolveRoute, type RouteId, routeIds } from '@agent-workflows/routes'
import { createAudioScope } from '../../audio/src/scope.ts'
import { callPrepLlm, GEMINI_PREP_SYSTEM_PROMPT } from '../../audio/src/speech/prep.ts'
import { testDeps } from '../../audio/test/support.ts'
import { createCapabilities } from './capabilities/index.ts'
import type { WebDeps } from './web/index.ts'
import { createRegistry } from './registry.ts'
import { anthropicWire } from './transports/anthropic.ts'
import { gatewayTransports } from './transports/index.ts'

// Caching is the caller's: a single-call route on the Messages wire sends its fixed instructions as a system block with
// `cache_control`, long enough to be cached, and keeps them out of the user message. Every `anthropic` route of the table
// is driven here through the code that calls it, or is in EXEMPT with its reason; a route in neither fails by name.

/** The provider's smallest cacheable Claude prefix, 512 tokens, at four characters each. */
const MIN_CHARS = 2_048
/** A run this long (or a little longer) of the system text found in the user message is a repeat. */
const REPEAT_CHARS = 200

const OUTSIDE_AGW = 'the caller is outside agw code'
const OWN_WIRE = 'the podcast wire (packages/audio/src/workflows/podcast/iu.ts) sets cache_control itself'
/** `chars` is the longest fixed text any caller of the route sends, measured when the entry was written. */
const underMinimum = (chars: number, what: string) => `fixed text under the minimum: ${chars} characters (${what})`

const EXEMPT: readonly { route: RouteId; reason: string }[] = [
  { route: 'hermes.brain', reason: OUTSIDE_AGW },
  { route: 'hermes.compress', reason: OUTSIDE_AGW },
  { route: 'hermes.title', reason: OUTSIDE_AGW },
  { route: 'hermes.approval', reason: OUTSIDE_AGW },
  { route: 'hermes.vision', reason: OUTSIDE_AGW },
  { route: 'podcast.research', reason: OWN_WIRE },
  { route: 'podcast.editorial', reason: OWN_WIRE },
  { route: 'podcast.outline', reason: OWN_WIRE },
  { route: 'podcast.write', reason: OWN_WIRE },
  { route: 'podcast.metadata', reason: OWN_WIRE },
  { route: 'audio.tts.summary', reason: underMinimum(1_661, 'SUMMARY_SYSTEM_PROMPT') },
  { route: 'cheap.title', reason: underMinimum(114, "llm.title's system") },
  { route: 'eval.label.a', reason: underMinimum(2_034, "eval.label's system and prompt template") },
  { route: 'eval.judge', reason: underMinimum(1_738, "eval.judge's system, template and task line") },
  { route: 'factory.errandneeded', reason: underMinimum(1_875, "the check's system") },
  { route: 'triage', reason: underMinimum(1_334, "the memo task and output contract in triage's prompt") },
  { route: 'vision.describe', reason: underMinimum(605, "image.read's system and default question") },
]

interface MessagesBody {
  system?: { type: string; text: string; cache_control?: unknown }[] | string
  messages: { content: string | { type: string; text?: string; cache_control?: unknown }[] }[]
}

/**
 * What keeps a sent Messages body from caching its instructions; empty when nothing does. The cached prefix is the system
 * blocks up to the last `cache_control` and then the user blocks up to theirs (`cacheBreaks`): a route whose fixed text is
 * short caches the document that leads its prompt, the per-call request following it.
 */
function cacheProblems(body: MessagesBody): string[] {
  const blocks = Array.isArray(body.system) ? body.system : []
  const last = blocks.findLastIndex((block) => block.cache_control !== undefined)
  if (last < 0) return ['no system block with cache_control']
  const cached = blocks
    .slice(0, last + 1)
    .map((block) => block.text)
    .join('')
  const userBlocks = body.messages.flatMap(({ content }) => (typeof content === 'string' ? [] : content))
  const lastUser = userBlocks.findLastIndex((block) => block.cache_control !== undefined)
  const cachedUser = userBlocks
    .slice(0, lastUser + 1)
    .map((block) => block.text ?? '')
    .join('')
  const problems: string[] = []
  if (cached.length + cachedUser.length < MIN_CHARS) {
    problems.push(`the cached text has ${cached.length + cachedUser.length} characters, under ${MIN_CHARS}`)
  }
  const user = body.messages
    .flatMap(({ content }) => (typeof content === 'string' ? [content] : content.map((block) => block.text ?? '')))
    .join('')
  for (let at = 0; at + REPEAT_CHARS <= cached.length; at += REPEAT_CHARS / 2) {
    if (!user.includes(cached.slice(at, at + REPEAT_CHARS))) continue
    problems.push(`the user message repeats the system text at character ${at}`)
    break
  }
  return problems
}

let gateway: FakeGateway
let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cache-shape-'))
  // A short voice guide: the writers must reach the minimum on the repo's own text.
  await writeFile(join(dir, 'voice.md'), 'Write plainly.')
})
afterAll(() => rm(dir, { recursive: true, force: true }))
beforeEach(() => {
  // An empty answer is rejected by every caller: only the request it sent is looked at.
  gateway = startFakeGateway({ messages: () => messageResponse('{}', null) })
})
afterEach(() => gateway.stop())

const env = () => ({
  AGW_API_SECRET: 'test-key',
  AGW_GATEWAY_URL: gateway.url,
  AGW_VOICE_PATH: join(dir, 'voice.md'),
})
const registry = (web: WebDeps = {}) => {
  const deps = { transports: gatewayTransports({ env: env(), backoffMs: 0 }), env: env() }
  return createRegistry(createCapabilities(deps, web))
}
const noop = { addUsage() {} }

/** One minimal valid call of the code that uses each driven route. */
const DRIVEN: Partial<Record<RouteId, () => Promise<unknown>>> = {
  'audio.tts.prep': () => {
    const scope = createAudioScope(testDeps(gateway), { requestId: 'r', caller: 'test' })
    return callPrepLlm(scope, {
      systemPrompt: GEMINI_PREP_SYSTEM_PROMPT,
      userContent: 'Hallo.',
      inputChars: 6,
      summarize: false,
    })
  },
  // The fixed instructions are short: the text that leads the prompt is what reaches the cache.
  'cheap.summarize': () =>
    registry().call('llm.summarize', { text: 'A long report. '.repeat(200), maxWords: 100, style: 'paragraph' }, noop),
  // A page past the short-page limit goes through the model; the page leads the prompt and the request follows it.
  'cheap.extract': () =>
    registry({
      retry: { backoffMs: 0 },
      resolve: async () => ['93.184.216.34'],
      fetch: async () =>
        new Response(`<html><body><p>${'The price is 549 euros. '.repeat(200)}</p></body></html>`, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    }).call('web.read', { url: 'https://shop.example.com/page', ask: 'What is the price?' }, noop),
  'digest.items': () => registry().call('digest.items', { items: [{ id: '1', kind: 'heading', text: 'x' }] }, noop),
  // An ordinary screen's system is 1,889 characters, under the minimum; the last look adds the rule that crosses it.
  'factory.screen': () =>
    registry().call(
      'factory.screen',
      {
        request: {
          signal: {
            id: 'signal_1',
            source: 'test',
            kind: 'request',
            origin: 'you',
            repo: null,
            title: 'Show the coupon',
            text: '',
            link: null,
            receivedAt: '2026-01-01T00:00:00Z',
          },
          openIssues: [],
          projects: [],
          final: true,
        },
      },
      noop,
    ),
  'factory.triage': () =>
    registry().call(
      'factory.triage',
      {
        request: {
          mode: 'settle',
          repo: 'example-app',
          issue: { id: 'issue_1', title: 'Show the coupon', text: '', kind: 'feature', origin: 'you' },
          candidates: [],
        },
      },
      noop,
    ),
  'image.enhance': () => registry().call('image.enhance', { brief: 'a red cube' }, noop),
  // The instructions are the caller's own and fixed per caller, so they are what has to reach the cache.
  'llm.read': () =>
    registry().call(
      'llm.read',
      {
        text: 'Invoice 7',
        instructions: Array.from({ length: 80 }, (_, i) => `Rule ${i}: read field ${i} as printed.`).join('\n'),
        schema: { type: 'object', properties: { number: { type: 'string' } } },
      },
      noop,
    ),
  narrative: () =>
    registry().call(
      'narrative.compose',
      {
        project: 'example-app',
        cwd: '/tmp/example-app',
        since: null,
        sinceUsed: '2026-01-01',
        previousPage: null,
        commitsText: '',
        commitCount: 0,
        sessionsText: '',
        sessionCount: 0,
      },
      noop,
    ),
  'overview.classify': () => registry().call('overview.classify', { facts: 'idle', agentIds: ['a'] }, noop),
  'prose.write': () =>
    registry().call(
      'prose.write',
      { text: 'A draft.', medium: 'article', register: 'broad', language: 'en', draftFormat: 'markdown' },
      noop,
    ),
}

describe('every anthropic route sends its fixed instructions as a cacheable system block', () => {
  const anthropic = routeIds().filter((id) => resolveRoute(id).wire === 'anthropic')
  const exempt = new Set(EXEMPT.map((entry) => entry.route))

  test('each is driven or exempt, never both, and neither list names another route', () => {
    expect(anthropic.filter((id) => !DRIVEN[id] && !exempt.has(id))).toEqual([])
    expect(anthropic.filter((id) => DRIVEN[id] && exempt.has(id))).toEqual([])
    const listed = [...(Object.keys(DRIVEN) as RouteId[]), ...exempt]
    expect(listed.filter((id) => !anthropic.includes(id))).toEqual([])
  })

  for (const [route, drive] of Object.entries(DRIVEN)) {
    test(route, async () => {
      const failure = await drive().then(
        () => undefined,
        (error: unknown) => error,
      )
      const sent = gateway.requests.find((request) => request.headers.get('x-agw-route') === route)
      if (!sent) throw new Error(`${route}: nothing was sent`, { cause: failure })
      expect(cacheProblems(sent.body as unknown as MessagesBody)).toEqual([])
    })
  }
})

describe('the checker', () => {
  const instructions = Array.from({ length: 100 }, (_, i) => `Rule ${i}: answer only from the data.`).join('\n')
  const send = async (request: { system?: string; prompt: string }) => {
    await anthropicWire({ env: env() }).complete(
      { model: 'fake', route: 'fake.route', maxOutputTokens: 100, ...request },
      new AbortController().signal,
    )
    return gateway.requests[0]?.body as unknown as MessagesBody
  }

  test('fails a route with its instructions in the prompt and no system', async () => {
    const body = await send({ prompt: `${instructions}\n\ndata` })
    expect(cacheProblems(body)).toEqual(['no system block with cache_control'])
  })

  test('fails a system under the minimum', async () => {
    const body = await send({ system: 'Answer briefly.', prompt: 'data' })
    expect(cacheProblems(body)).toEqual([`the cached text has 15 characters, under ${MIN_CHARS}`])
  })

  test('passes a short system when the document that leads the prompt is cached', async () => {
    const document = `<text>\n${instructions}\n</text>`
    await anthropicWire({ env: env() }).complete(
      {
        model: 'fake',
        route: 'fake.route',
        maxOutputTokens: 100,
        system: 'Answer briefly.',
        prompt: `${document}\n\nSummarize it.`,
        cacheBreaks: [document.length],
      },
      new AbortController().signal,
    )
    expect(cacheProblems(gateway.requests[0]?.body as unknown as MessagesBody)).toEqual([])
  })

  test('fails a user message that repeats the system text', async () => {
    const body = await send({ system: instructions, prompt: `${instructions}\n\ndata` })
    expect(cacheProblems(body)).toEqual(['the user message repeats the system text at character 0'])
  })
})
