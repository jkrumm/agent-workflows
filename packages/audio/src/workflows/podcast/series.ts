import type { Ctx } from '../../../../runtime/src/index.ts'
import {
  extractJsonObject,
  type Outline,
  outlineAsks,
  parseOutline,
  type PodcastScriptRequest,
  type ScriptSegment,
} from './script.ts'
import type { EpisodeBrief } from './types.ts'

// A series: one request, one editorial brief and one outline, several episodes. Pure: what the outline call is asked on
// top of a single episode's, how its reply splits into parts, and what each part's writers are told.

/** Spoken lines of the previous part its successor sees to pick up from. */
const PREVIOUS_ENDING_TURNS = 4

const LABEL: Record<'de' | 'en', string> = { de: 'Teil', en: 'Part' }

/** What writing one part needs of the run's context. */
export type PartCtx = Pick<Ctx, 'runId' | 'step' | 'workflow'>

/**
 * A part's view of the run: the same literal step ids, under `p<k>:` in a series (`p2:script`). The prefix is the part's
 * position, fixed by the request, so a replay finds the same steps; a single episode keeps the bare ids.
 */
export function partContext(run: Ctx, part: number, total: number): PartCtx {
  if (total === 1) return run
  const under = (id: string) => `p${part}:${id}`
  return {
    runId: run.runId,
    step: (id, fn, options) => run.step(under(id), fn, options),
    workflow: (id, workflow, inputs, options) => run.workflow(under(id), workflow, inputs, options),
  }
}

/** "Teil 2/3: <title>": the label first, so a name cut for a file system keeps it. */
export function partTitle(params: { language: 'de' | 'en'; part: number; total: number; title: string }): string {
  const { language, part, total } = params
  const title = params.title.replace(/^\s*(teil|part)\s*\d+(\s*(\/|von|of)\s*\d+)?\s*[:–—-]\s*/i, '').trim()
  return `${LABEL[language]} ${part}/${total}: ${title}`
}

/** A part label in a file name, where "/" cannot stand: "Teil 2/3" becomes "Teil 2-3". */
export const fileSafePartLabel = (title: string): string => title.replace(/^(Teil|Part) (\d)\/(\d)/, '$1 $2-$3')

/** Appended to the single episode's outline prompt: it replaces that prompt's reply shape. */
export function seriesOutlineInstruction(parts: number, segmentCount: number, targetWords: number): string {
  return `

THIS IS A SERIES OF ${parts} PARTS, and this is the ONE outline for all of them. Each part is its own episode of ${segmentCount} segments and about ${targetWords} words: read "this episode" above as one part. Divide the material between the parts: every fact, example and listener ask belongs to exactly one part, and no part retells another. The brief's OPENING belongs to part 1 and its CLOSING to part ${parts}; every earlier part ends on the hand-over to the next one, every later part opens by picking up the one before. A part's title names what that part covers, without a number or a "Teil"/"Part" label.

Return STRICT JSON only, no markdown, no commentary: {"parts":[ exactly ${parts} objects of the shape above, in order; "segment" indexes count from 0 within their part ]}`
}

/** The series reply as one outline per part. Fewer parts than asked is fatal (a retry can fix it); more are dropped. */
export function parseSeriesOutline(raw: string, parts: number): Outline[] {
  const parsed = JSON.parse(extractJsonObject(raw)) as { parts?: unknown }
  if (!Array.isArray(parsed.parts) || parsed.parts.length < parts) {
    throw new Error(`series outline returned fewer than ${parts} parts: ${raw.slice(0, 200)}`)
  }
  return parsed.parts.slice(0, parts).map((part) => parseOutline(JSON.stringify(part)))
}

/** A key fact an earlier part (or segment) already owns is dropped: no material twice. */
export function dropRepeatedFacts(outlines: Outline[]): Outline[] {
  const seen = new Set<string>()
  return outlines.map((outline) => ({
    ...outline,
    segments: outline.segments.map((segment) => ({
      ...segment,
      keyFacts: segment.keyFacts.filter((fact) => {
        const key = fact.toLowerCase().replace(/\s+/g, ' ').trim()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }),
    })),
  }))
}

const told = (outline: Outline): string[] =>
  outline.segments.map((s) => `${s.title}: ${[s.goal, ...s.keyFacts].filter(Boolean).join('; ')}`)

/**
 * One part's writing request: the series' brief with this part's opening, closing and asks. The open questions stay for
 * the last part's close; the earlier parts end on the hand-over instead.
 */
export function partRequest(params: {
  req: PodcastScriptRequest
  outlines: Outline[]
  index: number
  /** The previous part's final script; absent in part 1. */
  previous?: ScriptSegment[]
}): PodcastScriptRequest {
  const { req, outlines, index, previous } = params
  const outline = outlines[index]
  if (!outline) throw new Error(`series part ${index + 1} out of range`)
  const number = index + 1
  const total = outlines.length
  const next = outlines[index + 1]
  const brief: EpisodeBrief = {
    ...req.episodeBrief,
    asks: [...new Set(outlineAsks(outline).map((a) => a.ask))],
    ...(index > 0
      ? {
          opening: `A short pick-up of part ${index}: two or three lines on where it ended, then straight into this part. No re-introduction of the show or the hosts, no recap of the whole series.`,
        }
      : {}),
    ...(next
      ? {
          closing: `Hand over to part ${number + 1} ("${next.title}"): one or two lines that say what it takes up, without telling it. No final goodbye, no takeaways, no summary.`,
        }
      : {}),
  }
  const ending = (previous?.at(-1)?.turns ?? [])
    .slice(-PREVIOUS_ENDING_TURNS)
    .map((t) => `  ${req.hosts.find((h) => h.id === t.speaker)?.name ?? t.speaker}: ${t.text}`)
    .join('\n')
  return {
    ...req,
    episodeBrief: brief,
    dossier: next ? { ...req.dossier, openQuestions: [] } : req.dossier,
    part: {
      number,
      total,
      covered: outlines.slice(0, index).flatMap(told),
      ahead: outlines.slice(number).flatMap(told),
      previousEnding: ending,
    },
  }
}
