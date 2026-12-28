import type { Ctx } from '@agent-workflows/runtime'
import { z } from 'zod'
import type { HostDeps } from '../index.ts'

const MAX_SOURCES = 20
const MAX_NAME = 80
/** A longer answer is cut, and a cut answer is not JSON: the agent then lists the sources itself. */
const MAX_CHARS = 200_000

const Source = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  kind: z.string().regex(/^[a-z]{1,20}$/),
  name: z.string(),
})
const Sources = z.object({ sources: z.array(z.unknown()) })

/**
 * `clickstack_list_sources` as one line per source (kind, id, name), or null when the answer holds none. The metric name
 * previews and table layouts are left out: they are most of the answer, and only some questions need them. Names are the
 * server's text, so each is cut to one short line.
 */
export function sourceLines(text: string): string | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const list = Sources.safeParse(value)
  if (!list.success) return null
  const lines = list.data.sources.flatMap((entry) => {
    const source = Source.safeParse(entry)
    if (!source.success) return []
    const { kind, id, name } = source.data
    return [`- ${kind} \`${id}\`: ${name.replace(/\s+/g, ' ').slice(0, MAX_NAME)}`]
  })
  return lines.length > 0 ? lines.slice(0, MAX_SOURCES).join('\n') : null
}

/**
 * The run's sources, read once in a journaled step so the agent starts with a query and a replay writes the same prompt.
 * A read that fails is null, never a failed run: the agent lists the sources itself.
 */
export function readSources(
  ctx: Ctx,
  { registry, logger }: Pick<HostDeps, 'registry' | 'logger'>,
  env: 'local' | 'prod',
): Promise<string | null> {
  return ctx.step('sources', async ({ callContext, signal }) => {
    try {
      const out = await registry.call(
        'hdx.query',
        { env, tool: 'clickstack_list_sources', maxChars: MAX_CHARS },
        callContext,
      )
      const lines = out.isError ? null : sourceLines(out.text)
      if (lines === null) logger.warn('the sources could not be read before the agent step', { isError: out.isError })
      return lines
    } catch (error) {
      if (signal.aborted) throw error
      logger.warn('the sources could not be read before the agent step', { error: String(error) })
      return null
    }
  })
}
