import { fail } from '../errors.ts'
import { describe } from '../transports/http.ts'
import { type ResolvedWebDeps, within } from './deps.ts'
import { assertPublicUrl } from './ssrf.ts'

const MAX_HOPS = 3
const HOP_TIMEOUT_MS = 30_000

interface DownloadArgs {
  web: ResolvedWebDeps
  url: string
  signal: AbortSignal
  /** The capability or workflow the refusals and the user agent name. */
  capability: string
  maxBytes: number
}

async function readBody(res: Response, { capability, maxBytes }: DownloadArgs): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw fail('INVALID_INPUT', `${capability}: the image is over ${maxBytes} bytes`)
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** The bytes at a public https URL: every hop vetted and pinned like `web.fetch`, a size cap; the caller judges the content. */
export async function downloadImage(args: DownloadArgs): Promise<Uint8Array> {
  const { web, url, signal, capability } = args
  let current = url
  for (let hop = 0; ; hop++) {
    if (!current.startsWith('https://')) throw fail('URL_REFUSED', `${capability}: only https image URLs are fetched`)
    const pin = await assertPublicUrl(web, capability, current)
    let res: Response
    try {
      res = await web.fetch(
        current,
        {
          redirect: 'manual',
          headers: { 'user-agent': `agent-workflows/0.1 (${capability})`, accept: 'image/*' },
          signal: within(signal, HOP_TIMEOUT_MS),
        },
        pin,
      )
    } catch (error) {
      if (signal.aborted) throw fail('CANCELLED', 'cancelled')
      throw fail('UPSTREAM_ERROR', `${capability}: ${describe(error)}`, {})
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined)
      const location = res.headers.get('location')
      if (!location || hop >= MAX_HOPS)
        throw fail('UPSTREAM_ERROR', `${capability}: redirect without a usable target`, {})
      current = new URL(location, current).toString()
      continue
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw fail('UPSTREAM_ERROR', `${capability}: the image answered HTTP ${res.status}`, { status: res.status })
    }
    return readBody(res, args)
  }
}
