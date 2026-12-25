import type { Attribution } from '@agent-workflows/runtime'

export { gatewayHeaders } from '@agent-workflows/capabilities'
export type { Attribution }

/** The route id and effort of one call. */
export interface CallHeaders {
  route?: string
  effort?: string
}

/**
 * Calls agw prices itself (per minute, per character, per image): the gateway writes no row for them and agw's run
 * record carries the cost. Text chat calls never send it: the gateway writes those rows.
 */
export const CALLER_USAGE = { 'x-agw-usage': 'caller' } as const
