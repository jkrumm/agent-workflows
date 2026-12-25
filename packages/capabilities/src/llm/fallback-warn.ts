import type { LlmDeps } from './model-call.ts'

type Warn = NonNullable<LlmDeps['warn']>

export const BALANCE_FALLBACK_WARNING = 'provider balance exhausted; falling back'
const HOUR_MS = 3_600_000

/**
 * An empty balance moves every call of a route to its fallback, thousands of lines a day. The first one of a route warns
 * at once, then at most one an hour, which carries how many were held back (`swallowed`). Every other message passes. No
 * timer (a restart would lose it): the count goes out with the next fallback.
 */
export function throttleBalanceWarn(warn: Warn): Warn {
  const routes = new Map<unknown, { at: number; swallowed: number }>()
  return (message, meta) => {
    if (message !== BALANCE_FALLBACK_WARNING) return warn(message, meta)
    const now = Date.now()
    const last = routes.get(meta.route)
    if (last && now - last.at < HOUR_MS) {
      last.swallowed++
      return
    }
    routes.set(meta.route, { at: now, swallowed: 0 })
    warn(message, last?.swallowed ? { ...meta, swallowed: last.swallowed } : meta)
  }
}
