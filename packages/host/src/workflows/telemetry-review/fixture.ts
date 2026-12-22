import type { GitPort, HdxPort } from './gather.ts'
import type { EvalFixture } from './schema.ts'

/**
 * The ports of an eval case: the recorded ClickStack answers and git log stand where the live reads would. The git log
 * is in the format of `GIT_LOG_FORMAT --name-only`, so the gather parses it the way it parses a checkout's.
 */
export function fixturePorts(fixture: EvalFixture): { hdx: HdxPort; git: GitPort; upkeep: boolean } {
  const hdx: HdxPort = async (tool, args) => {
    const asked = JSON.stringify(args)
    const entry = fixture.hdx.find((e) => e.tool === tool && (e.match === undefined || asked.includes(e.match)))
    if (!entry) return { isError: true, text: `no recorded answer for ${tool}`, truncated: false }
    return { isError: false, text: JSON.stringify(entry.answer), truncated: false }
  }
  const output = fixture.git.map((c) => `\x1e${c.sha}\x1f${c.at}\x1f${c.subject}\n\n${c.paths.join('\n')}\n`).join('')
  return { hdx, git: async () => ({ ok: true, output }), upkeep: fixture.upkeep ?? false }
}
