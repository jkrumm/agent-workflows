/** A model list changes with a deploy of IU's catalog, so a half hour of staleness costs nothing. */
const TTL_MS = 30 * 60_000
const MAX_ENTRIES = 32
const MAX_BODY_BYTES = 1024 * 1024
/** The inbound headers that go upstream and can change what IU answers. */
const VARY = ['accept', 'accept-encoding', 'anthropic-version', 'anthropic-beta'] as const
/** A request with one asks IU about the caller's own copy or for a part: neither served nor stored. */
const UNCACHED = ['if-none-match', 'if-modified-since', 'range'] as const

export interface CachedAnswer {
  body: Uint8Array<ArrayBuffer>
  headers: Headers
}

export interface ModelsCache {
  /** Null: this request goes to IU and its answer is not stored. */
  keyOf(url: string, inbound: Headers): string | null
  get(key: string): CachedAnswer | null
  /** The body of a 200 answer, passed through as it arrives and stored under `key` only once it came in whole. */
  keep(key: string, headers: Headers, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>
}

/** IU's model catalog answers, held in this process. */
export function createModelsCache(now: () => number): ModelsCache {
  const entries = new Map<string, CachedAnswer & { storedAtMs: number }>()

  const store = (key: string, answer: CachedAnswer): void => {
    entries.delete(key)
    entries.set(key, { ...answer, storedAtMs: now() })
    const oldest = entries.keys().next().value
    if (entries.size > MAX_ENTRIES && oldest !== undefined) entries.delete(oldest)
  }

  return {
    keyOf(url, inbound) {
      if (UNCACHED.some((name) => inbound.has(name))) return null
      return JSON.stringify([url, ...VARY.map((name) => inbound.get(name))])
    },

    get(key) {
      const entry = entries.get(key)
      if (entry === undefined) return null
      if (now() - entry.storedAtMs < TTL_MS) return entry
      entries.delete(key)
      return null
    },

    keep(key, upstream, body) {
      const headers = new Headers(upstream)
      // A cookie is for the one caller that asked.
      headers.delete('set-cookie')
      const reader = body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      let cancelled = false
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const { done, value } = await reader.read()
            // A cancel ends a pending read as `done`: what came in so far is not the answer.
            if (cancelled) return
            if (done) {
              if (size <= MAX_BODY_BYTES) store(key, { body: Bun.concatArrayBuffers(chunks, Infinity, true), headers })
              controller.close()
              return
            }
            size += value.byteLength
            if (size <= MAX_BODY_BYTES) chunks.push(value)
            else chunks.length = 0
            controller.enqueue(value)
          },
          async cancel(reason) {
            cancelled = true
            await reader.cancel(reason)
          },
        },
        { highWaterMark: 0 },
      )
    },
  }
}
