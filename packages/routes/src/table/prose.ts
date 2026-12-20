import type { RouteEntry } from '../schema.ts'
import { CRITIC, HARD } from './_shared.ts'

// HARD's single call without the tier's GPT fallback.
const { fallback: _gpt, ...CLAUDE_ONLY } = HARD.call

const routes = {
  // Prose review. Gateway: `prose_review` (SINGLE_SHOT, iu-openai). The reviewer must be a different lab than the
  // writer, and the writer is the calling Claude Code session (Anthropic): the capability refuses an Anthropic route (a
  // Claude model, or any wire but `iu-openai`), so this route stays on the CRITIC cross-lab seat (Terra medium since 2026-11-04, owner: GPT is the adversary; it was DeepSeek flash, the last route on a Requesty-hop model) and never moves onto the Claude tiers.
  'prose.review': { wire: 'iu-openai', ...CRITIC.call },
  // Prose writer, for callers with no Claude Code session (Hermes) and the vault steward: the HARD tier (Sonnet) on the
  // native Messages wire, paid from the credit (owner, 2026-11-01). No fallback: the owner publishes this text under his
  // name, so GPT is never the writer (2026-12-19); a drained credit (402) fails the call. Claude Code sessions rewrite
  // in the session on Max and never call this route.
  'prose.write': { wire: 'anthropic', ...CLAUDE_ONLY },
} satisfies Record<string, RouteEntry>

export default routes

declare module '../schema.ts' {
  interface RouteTable extends Record<keyof typeof routes, true> {}
}
