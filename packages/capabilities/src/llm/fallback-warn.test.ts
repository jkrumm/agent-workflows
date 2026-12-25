import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { BALANCE_FALLBACK_WARNING, throttleBalanceWarn } from './fallback-warn.ts'

afterEach(() => setSystemTime())

const at = (iso: string) => setSystemTime(new Date(iso))

function throttled() {
  const seen: { message: string; meta: Record<string, unknown> }[] = []
  return { seen, warn: throttleBalanceWarn((message, meta) => void seen.push({ message, meta })) }
}

describe('throttleBalanceWarn', () => {
  test('one warning per route and hour, then the next one carries the swallowed count', () => {
    const { seen, warn } = throttled()
    at('2026-12-25T10:00:00Z')
    for (let i = 0; i < 100; i++) warn(BALANCE_FALLBACK_WARNING, { route: 'cheap.title' })
    expect(seen).toEqual([{ message: BALANCE_FALLBACK_WARNING, meta: { route: 'cheap.title' } }])
    at('2026-12-25T11:00:00Z')
    warn(BALANCE_FALLBACK_WARNING, { route: 'cheap.title' })
    expect(seen[1]?.meta).toEqual({ route: 'cheap.title', swallowed: 99 })
  })

  test('another route and every other message pass', () => {
    const { seen, warn } = throttled()
    warn(BALANCE_FALLBACK_WARNING, { route: 'a' })
    warn(BALANCE_FALLBACK_WARNING, { route: 'b' })
    for (const message of ['fallback failed', 'provider unavailable; falling back']) {
      warn(message, { route: 'a' })
      warn(message, { route: 'a' })
    }
    expect(seen).toHaveLength(6)
  })
})
