import { z } from 'zod'
import { describe, isAbort } from '../transports/http.ts'
import { type ResolvedWebDeps, within } from './deps.ts'

/**
 * The FixTweet API leg of `web.fetch`: a status on x.com or twitter.com is read as data from `api.fxtwitter.com`, which
 * serves the author's whole thread (long posts in full, quoted posts included) to anyone, with no login. It runs before the
 * plain and browser reads, which cut long posts and need the headed browser. Any miss falls through to them (`fetch.ts`).
 *
 * Checked 2026-12-25 against the live API: `/2/thread/<id>` answers 200 with `status` (the post asked for), `thread` (the
 * author's posts, the status first; a note-length post comes back whole) and `code`; a non-numeric id answers 400
 * `{code, message}`. `/2/conversation/<id>` answers the same `status` and `thread`, plus the replies of others.
 */

const API = 'https://api.fxtwitter.com/2'
const TIMEOUT_MS = 10_000
const USER_AGENT = 'agent-workflows/0.1 (web.fetch)'

/** The numeric id of a status URL on x.com or twitter.com, or undefined for any other URL. Only the id is sent on. */
export function xStatusId(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  if (host !== 'x.com' && host !== 'twitter.com') return undefined
  return parsed.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,20})(?:\/|$)/)?.[1]
}

const author = z.object({ screen_name: z.string() })
const quoted = z.object({
  url: z.string(),
  text: z.string(),
  created_at: z.string().optional(),
  author,
})
const post = quoted.extend({ id: z.string(), quote: quoted.nullish() })
const answer = z.object({ status: post, thread: z.array(post).nullish() })

type Post = z.infer<typeof post>
type Answer = z.infer<typeof answer>

export type XStatusResult =
  | { ok: true; finalUrl: string; title: string; text: string }
  | { ok: false; outcome: 'missing' | 'failed' | 'timeout'; message: string }
type XStatusMiss = Extract<XStatusResult, { ok: false }>

const miss = (outcome: XStatusMiss['outcome'], message: string): XStatusMiss => ({
  ok: false,
  outcome,
  message: `fxtwitter-api: ${message}`,
})

/** One answer of the API for `path`, or the miss it ended with. */
async function fetchAnswer(deps: ResolvedWebDeps, path: string, signal: AbortSignal): Promise<Answer | XStatusMiss> {
  let res: Response
  try {
    res = await deps.fetch(`${API}${path}`, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: within(signal, TIMEOUT_MS),
    })
  } catch (error) {
    if (signal.aborted) throw error
    return isAbort(error) ? miss('timeout', 'timed out') : miss('failed', describe(error))
  }
  if (!res.ok) return miss(res.status === 404 ? 'missing' : 'failed', `HTTP ${res.status}`)
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return miss('failed', 'unreadable answer')
  }
  const parsed = answer.safeParse(body)
  return parsed.success ? parsed.data : miss('failed', 'unreadable answer')
}

/**
 * Reads the status and its author's thread. The thread endpoint answers first; the conversation endpoint is asked when the
 * thread one misses. Resolves to the text the chain answers with, or the miss it moves past; `signal` aborting throws.
 */
export async function readXStatus(deps: ResolvedWebDeps, id: string, signal: AbortSignal): Promise<XStatusResult> {
  const thread = await fetchAnswer(deps, `/thread/${id}`, signal)
  const got = 'ok' in thread ? await fetchAnswer(deps, `/conversation/${id}`, signal) : thread
  return 'ok' in got ? got : render(got)
}

/** The status and the author's posts in order, quoted posts under the post that quotes them. Other people's replies are left out. */
function render(found: Answer): XStatusResult {
  const { status } = found
  const name = status.author.screen_name
  const own = found.thread ?? []
  const posts = (own.some((p) => p.id === status.id) ? own : [status, ...own]).filter(
    (p) => p.author.screen_name === name,
  )
  return {
    ok: true,
    finalUrl: status.url,
    title: `@${name} on X`,
    text: [`Source: FixTweet API, ${status.url}`, ...posts.map(postText)].join('\n\n'),
  }
}

function postText(post: Post): string {
  const quote = post.quote
    ? `\n\nQuoted post by @${post.quote.author.screen_name}${post.quote.created_at ? `, ${post.quote.created_at}` : ''} (${post.quote.url}):\n${post.quote.text}`
    : ''
  return `@${post.author.screen_name}${post.created_at ? `, ${post.created_at}` : ''}\n${post.text}${quote}`
}
