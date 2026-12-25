// clones.txt: the copies a change touches, from `fallow dupes` over the diff. A hint for the reviewer, never a gate, so
// every failure is a logged line and no file.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { tail } from '../process.ts'
import type { ReviewContext } from './context.ts'
import { TEST } from './route.ts'

/** The bin of the pinned dependency: the LaunchAgent's PATH has no fnm, so fallow is never called by name. */
export const DUPES_DEFAULTS = {
  bin: join(dirname(Bun.resolveSync('fallow/package.json', import.meta.dir)), 'bin', 'fallow'),
  timeoutMs: 10_000,
}

const CONFIGS = ['.fallowrc.json', '.fallowrc.jsonc']
/** Places that repeat by design. */
const EXPECTED = /(^|\/)(__fixtures__|fixtures|__generated__|generated)\/|\.tokens\.css$/
const MAX_GROUPS = 10

const Report = z.object({
  clone_groups: z.array(
    z.object({ instances: z.array(z.object({ file: z.string(), start_line: z.number(), end_line: z.number() })) }),
  ),
})

/** The text of clones.txt, or null: no fallow config at the head, no group left, or a fallow that failed. */
export async function cloneGroups(ctx: ReviewContext, worktree: string, diff: string): Promise<string | null> {
  if (!CONFIGS.some((name) => existsSync(join(worktree, name)))) return null
  const flags = ['--diff-stdin', '--format', 'json', '--no-fragments', '--quiet', '--no-cache', '--no-type-aware']
  const run = await ctx.exec([process.execPath, ctx.dupes.bin, 'dupes', ...flags], {
    cwd: worktree,
    timeoutMs: ctx.dupes.timeoutMs,
    stdin: diff,
  })
  const failed = (why: string) => {
    console.warn(`[agw-review] no clones.txt: ${why}`)
    return null
  }
  if (run.timedOut) return failed(`fallow ran past ${ctx.dupes.timeoutMs} ms`)
  // 1 is a full report that trips a gate of the reviewed repo's own config (a duplication threshold).
  if (run.code !== 0 && run.code !== 1) return failed(`fallow exit ${run.code}: ${tail(run.stderr)}`)
  let report: z.infer<typeof Report>
  try {
    report = Report.parse(JSON.parse(run.stdout))
  } catch (error) {
    return failed(`fallow's report does not parse: ${error instanceof Error ? error.message : String(error)}`)
  }
  const groups = report.clone_groups
    .map((group) => group.instances.filter((at) => !TEST.test(at.file) && !EXPECTED.test(at.file)))
    .filter((places) => places.length >= 2)
    .slice(0, MAX_GROUPS)
  if (groups.length === 0) return null
  const text = groups.map((places) => places.map((at) => `${at.file}:${at.start_line}-${at.end_line}`).join('\n'))
  return `Code that the change touches and that stands in more than one place, one block per group (fallow; a hint, read it before you report it).\n\n${text.join('\n\n')}\n`
}
