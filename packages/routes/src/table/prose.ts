import type { RouteEntry } from '../schema.ts'
import { HARD } from './_shared.ts'

// HARD's single call without the tier's GPT fallback.
const { fallback: _gpt, ...CLAUDE_ONLY } = HARD.call

const routes = {
  // Prose writer, for callers with no Claude Code session (Hermes) and the vault steward: the HARD tier (Sonnet) on the
  // native Messages wire, paid from the credit (owner, 2026-11-01). No fallback: the owner publishes this text under his
  // name, so GPT is never the writer (2026-12-19); a drained credit (402) fails the call. Claude Code sessions write with
  // the `writer` subagent on Max and never call this route.
  'prose.write': { wire: 'anthropic', ...CLAUDE_ONLY },
} satisfies Record<string, RouteEntry>

export default routes

declare module '../schema.ts' {
  interface RouteTable extends Record<keyof typeof routes, true> {}
}
