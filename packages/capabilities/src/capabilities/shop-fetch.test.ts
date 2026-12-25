import { describe, expect, test } from 'bun:test'
import { resolveWebDeps } from '../web/deps.ts'
import type { ReadBudget } from './shop-budget.ts'
import { createShopFetch } from './shop-fetch.ts'

describe('the shop fetch queue', () => {
  test('a read cancelled while it waits for its turn is not sent and takes nothing from the daily cap', async () => {
    const taken: string[] = []
    const budget = { take: async (host: string) => void taken.push(host) } as unknown as ReadBudget
    const sent: string[] = []
    const web = resolveWebDeps({
      env: {},
      warn: () => {},
      resolve: async () => ['93.184.216.34'],
      fetch: async (url) => {
        sent.push(url)
        return new Response('ok')
      },
    })
    const shop = createShopFetch(web, { sleep: async () => {} }, budget)
    const read = (path: string, signal: AbortSignal) =>
      shop.page(
        { url: `https://www.alternate.de/${path}`, ttlMs: 0, fresh: true, label: path, parse: (html) => html },
        { signal, addUsage: () => {} },
      )
    const stop = new AbortController()
    const first = read('first', new AbortController().signal)
    const queued = read('queued', stop.signal)
    stop.abort()
    await first
    await expect(queued).rejects.toThrow('cancelled')
    expect(taken).toEqual(['www.alternate.de'])
    expect(sent).toHaveLength(1)
  })
})
