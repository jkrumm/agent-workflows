import {
  createCapabilities,
  gatewayTransports,
  type GatewayTransports,
  type WebDeps,
} from '@agent-workflows/capabilities'
import type { Logger } from '@agent-workflows/runtime'

/** A URL's origin, and whatever follows it (userinfo apart). A quote is legal in a path or query, so only a space ends them. */
const URL_WITH_REST = /\b((?:https?|wss?):\/\/)(?:[^\s/?#<>]*@)?([^\s/?#"'<>()@,]+)(?:[/?#][^\s<>]*)?/gi

/** A record keeps a URL's origin only: never its path or query. */
const originsOnly = (text: string): string => text.replace(URL_WITH_REST, '$1$2')

const scrubbed = (meta: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(meta).map(([key, value]) => [key, typeof value === 'string' ? originsOnly(value) : value]),
  )

/**
 * The capabilities of a host process: their provider and browser warnings go to its logger, which ships them to
 * ClickStack, not to a console nobody reads.
 */
export function hostCapabilities(logger: Logger, overrides: { transports?: GatewayTransports; web?: WebDeps } = {}) {
  return createCapabilities(
    {
      transports: overrides.transports ?? gatewayTransports(),
      warn: (message, meta) => logger.warn(originsOnly(message), scrubbed(meta)),
    },
    { ...overrides.web, warn: (message) => logger.warn(originsOnly(message)) },
  )
}
