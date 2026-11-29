import type { RouteEntry } from '../schema.ts'
import { HARD } from './_shared.ts'

const routes = {
  // `agw llm read`: a private document read under the caller's instructions into the caller's schema, one tool-free call.
  // It is the second pass for what a decision model is unsure about, so it judges: the HARD tier (Sonnet medium).
  'llm.read': { wire: 'anthropic', ...HARD.call },
} satisfies Record<string, RouteEntry>

export default routes

declare module '../schema.ts' {
  interface RouteTable extends Record<keyof typeof routes, true> {}
}
