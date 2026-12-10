import type {
  AnyWorkflow,
  Ctx,
  Json,
  Logger,
  StepScope,
  Workflow,
  WorkflowDefinition,
} from '../../../../runtime/src/index.ts'
import { Cancelled, defineWorkflow, InfraError, WorkflowError } from '../../../../runtime/src/index.ts'
import {
  type NotifyConfig,
  notifyConfigFromEnv,
  notifyPodcastResult,
  podcastFailureNotice,
} from '../podcast-produce/notify.ts'
import type { AgentRun } from './agent.ts'
import { type PodcastConfig, podcastConfigFromEnv } from './config.ts'
import { decideEpisodeBrief } from './editorial.ts'
import { iuModelPort } from './iu.ts'
import { lintNotes, lintSegments, renderLintReport } from './lint.ts'
import { Llm, type ModelPort } from './llm.ts'
import { log, setPodcastLogger } from './log.ts'
import type { BrainPort, EpisodeCost, HistoryPort, PodcastJournal, ResearchPort, Spent } from './ports.ts'
import { researchStepPrefix, startedByKey } from './ports.ts'
import type { ProduceInput, ProduceInputValue } from './produce-input.ts'
import {
  dropAnsweredOpenQuestions,
  type LoadBearingAnswer,
  loadBearingToRun,
  researchLoadBearingFact,
  runPodcastResearch,
} from './research.ts'
import {
  type House,
  planOutline,
  planSeriesOutline,
  reviewDraft,
  reviseSegment,
  type WriterOptions,
  type WrittenSegment,
  writeSegment,
} from './room.ts'
import {
  type HostValue,
  MAX_MINUTES,
  MAX_SOURCE_CHARS,
  MIN_MINUTES,
  PodcastInput,
  PodcastOutput,
  type PodcastPart,
  type PodcastRequest,
  type PodcastResult,
  ProduceResult,
} from './schema.ts'
import {
  buildEpisodeProfile,
  countWords,
  type EpisodeMetadata,
  lengthNotes,
  extendNotes,
  MAX_SEGMENTS,
  type Outline,
  openingFrameOf,
  outlineAsks,
  type PodcastScript,
  type PodcastScriptRequest,
  type ReviewerRole,
  type ReviewNote,
  type ScriptSegment,
  type ScriptTurn,
  segmentNotesFor,
  WORDS_PER_MINUTE,
  writeEpisodeMetadata,
} from './script.ts'
import { podcastScorer } from './scorer.ts'
import { type PartCtx, partContext, partRequest, partTitle } from './series.ts'
import { type SourceReader, vaultSourceReader } from './source.ts'
import type { Dossier, EpisodeBrief, EpisodeProfile, EpisodeSummary } from './types.ts'
import { EMPTY_DOSSIER } from './types.ts'
import { mapConcurrent } from './vocab.ts'

const PODCAST_VERSION = '2026-12-10.1'

/** What the workflow is apart from its body: the host process holds it to start and score eval runs (`foreignOf`). */
export const PODCAST_SHELL = {
  id: 'podcast',
  version: PODCAST_VERSION,
  input: PodcastInput,
  output: PodcastOutput,
  scorer: podcastScorer,
  // `agw run retry`: the room's finished steps are the paid script, about 90 % of an episode's cost.
  retryable: true,
} as const satisfies Omit<WorkflowDefinition<typeof PodcastInput, typeof PodcastOutput>, 'run' | 'concurrency' | 'arm'>
export { type ProduceInputValue } from './produce-input.ts'
export { PodcastInput } from './schema.ts'

/** What the workflow is built from. `history` and `journal` read the journal; the rest defaults to production. */
export interface PodcastDeps {
  /** The show's memory (`postgresHistory`). */
  history: HistoryPort
  /**
   * The journal (`postgresJournal`): the episode's recorded cost (the output's `cost` is read from it, never summed
   * here) and the research runs a step already started (a resumed step re-attaches to them).
   */
  journal: PodcastJournal
  /** The model transport. Default: IU (`iu.ts`). */
  models?: ModelPort
  /** The vault for the research agent's tools (`brain.ts`, the capability allowlist); absent: no brain tools. */
  brain?: BrainPort
  /** Where `sourcePaths` are read (`source.ts`, legacy's rule). Default: the vault at `config.vaultDir`. */
  sources?: SourceReader
  /** The host's `research` workflow (`research-client.ts`); absent: no `research` tool and no follow-up. */
  research?: ResearchPort
  /**
   * The internal child that turns the locked script into the published episode. Absent: the run ends after the
   * script with `produce: null` (the writers' room alone; the produce workflow lands separately).
   */
  produce?: Workflow<typeof ProduceInput, AnyWorkflow['output']>
  config?: Partial<PodcastConfig>
  /** The ntfy notice of a failed episode (`notify.ts`); default from the process env, null = none. */
  notify?: { config: NotifyConfig | null; fetch?: typeof fetch }
  logger?: Logger
}

// ---------------------------------------------------------------------------
// Step-id tables: step ids are literals (concept §3); a fan-out adds its index.
// ---------------------------------------------------------------------------

type Body = (scope: StepScope) => Promise<Json>
type StepAt = (ctx: PartCtx, body: Body) => Promise<Json>

const SEGMENT_STEPS: StepAt[] = [
  (ctx, body) => ctx.step('segment:0', body),
  (ctx, body) => ctx.step('segment:1', body),
  (ctx, body) => ctx.step('segment:2', body),
  (ctx, body) => ctx.step('segment:3', body),
  (ctx, body) => ctx.step('segment:4', body),
  (ctx, body) => ctx.step('segment:5', body),
  (ctx, body) => ctx.step('segment:6', body),
  (ctx, body) => ctx.step('segment:7', body),
  (ctx, body) => ctx.step('segment:8', body),
]
const REVISE_STEPS: StepAt[] = [
  (ctx, body) => ctx.step('revise:0', body),
  (ctx, body) => ctx.step('revise:1', body),
  (ctx, body) => ctx.step('revise:2', body),
  (ctx, body) => ctx.step('revise:3', body),
  (ctx, body) => ctx.step('revise:4', body),
  (ctx, body) => ctx.step('revise:5', body),
  (ctx, body) => ctx.step('revise:6', body),
  (ctx, body) => ctx.step('revise:7', body),
  (ctx, body) => ctx.step('revise:8', body),
]
const TIGHTEN_STEPS: StepAt[] = [
  (ctx, body) => ctx.step('tighten:0', body),
  (ctx, body) => ctx.step('tighten:1', body),
  (ctx, body) => ctx.step('tighten:2', body),
  (ctx, body) => ctx.step('tighten:3', body),
  (ctx, body) => ctx.step('tighten:4', body),
  (ctx, body) => ctx.step('tighten:5', body),
  (ctx, body) => ctx.step('tighten:6', body),
  (ctx, body) => ctx.step('tighten:7', body),
  (ctx, body) => ctx.step('tighten:8', body),
]
const EXTEND_STEPS: StepAt[] = [
  (ctx, body) => ctx.step('extend:0', body),
  (ctx, body) => ctx.step('extend:1', body),
  (ctx, body) => ctx.step('extend:2', body),
  (ctx, body) => ctx.step('extend:3', body),
  (ctx, body) => ctx.step('extend:4', body),
  (ctx, body) => ctx.step('extend:5', body),
  (ctx, body) => ctx.step('extend:6', body),
  (ctx, body) => ctx.step('extend:7', body),
  (ctx, body) => ctx.step('extend:8', body),
]
/** One step per load-bearing fact (at most `MAX_LOAD_BEARING_FACTS`): a resume never repeats a finished one. */
const FACT_STEPS: { id: string; at: StepAt }[] = [
  { id: 'research:fact:0', at: (ctx, body) => ctx.step('research:fact:0', body) },
  { id: 'research:fact:1', at: (ctx, body) => ctx.step('research:fact:1', body) },
  { id: 'research:fact:2', at: (ctx, body) => ctx.step('research:fact:2', body) },
]
const REVIEW_STEPS: Record<ReviewerRole, StepAt> = {
  dramaturge: (ctx, body) => ctx.step('review:dramaturge', body),
  'conversation-coach': (ctx, body) => ctx.step('review:conversation-coach', body),
  'fact-editor': (ctx, body) => ctx.step('review:fact-editor', body),
}
const REVIEWER_ROLES: ReviewerRole[] = ['dramaturge', 'conversation-coach', 'fact-editor']

/** A step's value as it replays: JSON round-tripped, so `undefined` fields drop exactly as the journal drops them. */
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json
const as = async <T>(value: Promise<Json>): Promise<T> => (await value) as unknown as T

/** A model-calling step: its calls bound to the step's `addUsage` (the journal records what they cost). */
function withLlm<T>(models: ModelPort, fn: (llm: Llm, scope: StepScope) => Promise<T>): Body {
  return async (scope) => json(await fn(new Llm(models, scope), scope))
}

/** A best-effort stage's failure: its fallback stands, unless the step was aborted (cancel, lease loss, shutdown). */
function fallBack<T>(stage: string, error: unknown, signal: AbortSignal, fallback: T): T {
  if (signal.aborted) throw error
  log.warn(`podcast ${stage} failed, using its fallback`, {
    error: error instanceof Error ? error.message : String(error),
  })
  return fallback
}

const usd = (value: number) => Math.round(value * 1e6) / 1e6
const total = (...parts: Spent[]): Spent => ({
  usd: usd(parts.reduce((n, p) => n + p.usd, 0)),
  unpriced: parts.reduce((n, p) => n + p.unpriced, 0),
})

/** What the `house` step journals: the texts and hosts every later step reads, fixed for the run. */
interface HouseStep extends House {
  hosts: [HostValue, HostValue]
  /** When the episode started: the produce stage's episode date. */
  createdAt: string
}

/** What the `script` step journals: the locked script as legacy persisted it (`script.json`), and its profile. */
interface ScriptStep {
  script: PodcastScript & { hosts: [HostValue, HostValue] }
  profile: EpisodeProfile
}

interface PartParams {
  request: PodcastRequest
  /** This part's writing request (`series.ts`); a single episode's is the run's. */
  req: PodcastScriptRequest
  house: HouseStep
  episodeId: string
  outline: Outline
  number: number
  total: number
}

/** A finished part, and its script for the next part to pick up from. */
type WrittenPart = PodcastPart & { segments: ScriptSegment[] }

const SHOW_BIBLE = new URL('./show-bible.md', import.meta.url)

async function readOptional(path: URL | string | null, what: string): Promise<string> {
  if (!path) return ''
  try {
    return await Bun.file(path).text()
  } catch (err) {
    log.warn(`podcast ${what} unreadable, continuing without it`, {
      error: err instanceof Error ? err.message : String(err),
    })
    return ''
  }
}

/** The loops' counters for the profile; the loops themselves are not journaled beyond these. */
function agentProfile(runs: AgentRun[]): EpisodeProfile['agent'] {
  return {
    runs: runs.length,
    rounds: runs.reduce((n, r) => n + r.rounds, 0),
    rejections: runs.reduce((n, r) => n + r.rejections, 0),
    fellBack: runs.filter((r) => r.fellBack).length,
  }
}

export function createPodcastWorkflow(deps: PodcastDeps) {
  const config: PodcastConfig = { ...podcastConfigFromEnv(), ...deps.config }
  const models = deps.models ?? iuModelPort()
  const sources = deps.sources ?? vaultSourceReader(config.vaultDir)
  if (deps.logger) setPodcastLogger(deps.logger)
  const writer: WriterOptions = {
    agentic: config.agentic,
    maxUnitChars: config.maxUnitChars,
    ...(deps.brain ? { brain: deps.brain } : {}),
  }

  /** The research runs one step already started (an earlier attempt, a run before a restart), by key. */
  async function startedIn(runId: string, stepId: string): Promise<Map<string, string>> {
    const prefix = researchStepPrefix(runId, stepId)
    return startedByKey(prefix, await deps.journal.startedResearch(prefix))
  }

  const notify = deps.notify ?? { config: notifyConfigFromEnv(process.env) }

  /**
   * The failure notice (ntfy) for a failed episode, room or production (its child's failure ends the room). Not for
   * a run that resumes (an infra error, a shutdown, a lost lease) or one that was cancelled. Best-effort: never masks
   * the failure itself.
   */
  async function noticeFailure(ctx: Ctx, error: unknown, purpose: string | undefined): Promise<void> {
    // An unknown purpose is no notice: the failure to learn it must not turn an eval run into a post.
    if (!notify.config || purpose === undefined || purpose === 'eval') return
    if (ctx.signal.aborted || error instanceof InfraError || error instanceof Cancelled) return
    try {
      await notifyPodcastResult(notify.config, podcastFailureNotice(error), notify.fetch)
    } catch (err) {
      log.warn('podcast failure notice failed', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  async function runWithNotice(ctx: Ctx, request: PodcastRequest): Promise<PodcastResult> {
    // The run's purpose, journaled once: a context has none, and an eval run never sends a notice.
    let purpose: string | undefined
    try {
      purpose = await ctx.step('purpose', ({ attribution }) => attribution.purpose)
      return await run(ctx, request)
    } catch (error) {
      await noticeFailure(ctx, error, purpose)
      throw error
    }
  }

  async function run(ctx: Ctx, stored: PodcastRequest): Promise<PodcastResult> {
    // A resumed run gets its input as stored, not parsed again: one started before `parts` existed has none.
    const request: PodcastRequest = Object.assign({ parts: 1 }, stored)
    // 0. The house texts and hosts, fixed for the run (a resume after a deploy writes with the same ones).
    const house = await as<HouseStep>(
      ctx.step('house', async () =>
        json({
          showBible: await readOptional(SHOW_BIBLE, 'show bible'),
          voice: await readOptional(config.voicePath, 'voice guide'),
          hosts: config.hosts,
          createdAt: new Date().toISOString(),
        } satisfies HouseStep),
      ),
    )
    const hosts = house.hosts
    // The episode's identity, kept by a retry: its stored audio and its Audiobookshelf upload are found again.
    const episodeId = await as<string>(ctx.step('episode', async () => ctx.runId))

    // 1. The source: the request's text plus the notes it names, raw, read by legacy's rule (`source.ts`).
    const source = await as<string>(
      ctx.step('source', async () => {
        let text = request.source
        for (const path of request.sourcePaths) {
          const note = await sources.read(path).catch((err: unknown) => {
            throw new WorkflowError('invalid_input', `sourcePaths: ${err instanceof Error ? err.message : String(err)}`)
          })
          text += `\n\n## ${path}\n${note}`
        }
        if (text.length > MAX_SOURCE_CHARS) {
          throw new WorkflowError('invalid_input', `source exceeds ${MAX_SOURCE_CHARS} characters`)
        }
        return text
      }),
    )

    // 2. Research: best-effort, an episode without a dossier beats no episode.
    const researched = await as<Dossier>(
      ctx.step(
        'research',
        withLlm(models, async (llm, scope) => {
          if (!request.research) return EMPTY_DOSSIER
          try {
            return await runPodcastResearch(
              llm,
              {
                source,
                language: request.language,
                series: request.series,
                ...(request.brief ? { brief: request.brief } : {}),
                ...(request.title ? { title: request.title } : {}),
              },
              {
                history: deps.history,
                series: request.series,
                signal: scope.signal,
                progress: scope.progress,
                ...(deps.brain ? { brain: deps.brain } : {}),
                ...(deps.research
                  ? {
                      research: {
                        port: deps.research,
                        origin: { runId: ctx.runId, stepId: 'research' },
                        started: await startedIn(ctx.runId, 'research'),
                        ...(config.researchMaxCalls > 0 ? { maxCalls: config.researchMaxCalls } : {}),
                      },
                    }
                  : {}),
              },
            )
          } catch (err) {
            return fallBack('research', err, scope.signal, EMPTY_DOSSIER)
          }
        }),
      ),
    )

    // 3. Editorial: the recent episodes, then one call; best-effort, the neutral default brief.
    const history = await as<EpisodeSummary[]>(
      ctx.step('history', async () => json(await deps.history.recent(request.series, config.historyDepth))),
    )
    const editorialInput = {
      dossier: researched,
      source,
      language: request.language,
      minutes: request.minutes,
      pinMinutes: request.pinMinutes,
      parts: request.parts,
      bounds: { minMinutes: MIN_MINUTES, maxMinutes: MAX_MINUTES },
      series: request.series,
      hosts,
      history,
      showBible: house.showBible,
      ...(request.brief ? { brief: request.brief } : {}),
      ...(request.title ? { title: request.title } : {}),
    }
    const brief = await as<EpisodeBrief>(
      ctx.step(
        'editorial',
        withLlm(models, (llm) => decideEpisodeBrief(llm, editorialInput)),
      ),
    )

    // 3b. Load-bearing follow-up: each fact the editor named, at standard depth, its own step; best-effort per fact.
    const research = deps.research
    const facts = request.research && research ? loadBearingToRun(brief.loadBearingFacts) : []
    const answers = await Promise.all(
      facts.map((fact, i) => {
        const step = FACT_STEPS[i] as (typeof FACT_STEPS)[number]
        return as<LoadBearingAnswer | null>(
          step.at(ctx, async ({ signal, progress }) => {
            try {
              return json(
                await researchLoadBearingFact(fact, {
                  research: research as ResearchPort,
                  origin: { runId: ctx.runId, stepId: step.id },
                  started: await startedIn(ctx.runId, step.id),
                  signal,
                  progress,
                }),
              )
            } catch (err) {
              return json(fallBack('load-bearing research', err, signal, null))
            }
          }),
        )
      }),
    )
    const dossier: Dossier = {
      ...researched,
      additions: [...researched.additions, ...answers.flatMap((a) => (a?.addition ? [a.addition] : []))],
      toolCalls: [...researched.toolCalls, ...answers.flatMap((a) => (a ? [a.toolCall] : []))],
      openQuestions: dropAnsweredOpenQuestions(
        researched.openQuestions,
        answers.flatMap((a) => (a?.answeredOpenQuestion ? [a.answeredOpenQuestion] : [])),
      ),
    }

    const req: PodcastScriptRequest = {
      source,
      language: request.language,
      minutes: request.minutes,
      pinMinutes: request.pinMinutes,
      hosts,
      series: request.series,
      dossier,
      episodeBrief: brief,
      ...(request.brief ? { brief: request.brief } : {}),
      ...(request.title ? { title: request.title } : {}),
    }

    // 4. Outline: required. The editor's segment count, clamped defensively; at most one step per segment. A series
    // has one outline for all its parts.
    const segmentCount = Math.min(MAX_SEGMENTS, Math.max(1, Math.round(brief.segments)))
    const targetWords = Math.round(brief.minutes * WORDS_PER_MINUTE)
    const planned = { req, house, segmentCount, targetWords, maxSegments: SEGMENT_STEPS.length }
    const outlines =
      request.parts === 1
        ? [
            await as<Outline>(
              ctx.step(
                'outline',
                withLlm(models, (llm) => planOutline(llm, planned)),
              ),
            ),
          ]
        : await as<Outline[]>(
            ctx.step(
              'outline:series',
              withLlm(models, (llm) => planSeriesOutline(llm, { ...planned, parts: request.parts })),
            ),
          )

    // 5 to 11, once per part and in order: a part is written knowing how the one before it ended.
    const written: WrittenPart[] = []
    for (const [index, outline] of outlines.entries()) {
      const previous = written.at(-1)?.segments
      written.push(
        // oxlint-disable-next-line no-await-in-loop -- sequential by design
        await writePart(partContext(ctx, index + 1, outlines.length), {
          request,
          house,
          episodeId,
          outline,
          number: index + 1,
          total: outlines.length,
          req: outlines.length === 1 ? req : partRequest({ req, outlines, index, ...(previous ? { previous } : {}) }),
        }),
      )
    }

    // 12. Cost: the journal's record of every call this episode made (retries, failed attempts, resumes included).
    const recorded = await as<EpisodeCost>(
      ctx.step('cost', async () => json(await deps.journal.episodeCost(ctx.runId))),
    )
    const all = total(recorded.script, recorded.research, recorded.produce)
    const parts = written.map(({ segments: _segments, ...part }) => part)
    const first = parts[0] as PodcastPart
    return {
      parts,
      title: first.title,
      description: first.description,
      chapters: first.chapters,
      profile: first.profile,
      cost: {
        scriptUsd: usd(recorded.script.usd),
        scriptUnpriced: recorded.script.unpriced,
        researchUsd: usd(recorded.research.usd),
        researchUnpriced: recorded.research.unpriced,
        researchRuns: recorded.research.runs,
        researchPending: recorded.research.pending,
        produceUsd: usd(recorded.produce.usd),
        produceUnpriced: recorded.produce.unpriced,
        totalUsd: all.usd,
        unpriced: all.unpriced,
        // Exact only when every call was priced and every research run had ended; otherwise a lower bound.
        complete: all.unpriced === 0 && recorded.research.pending === 0,
      },
      produce: first.produce,
    }
  }

  /** One episode from its outline to its published audio: the run's only one, or one part of a series. */
  async function writePart(ctx: PartCtx, params: PartParams): Promise<WrittenPart> {
    const { request, req, house, episodeId, outline, number, total } = params
    const { hosts, dossier, episodeBrief: brief } = req
    const indexes = outline.segments.map((_, i) => i)

    // 5. Segments: required, three at a time; the agentic writer, the single-shot call as its fallback.
    const drafted = await mapConcurrent(config.concurrency, indexes, (index) =>
      as<WrittenSegment>(
        (SEGMENT_STEPS[index] as StepAt)(
          ctx,
          withLlm(models, (llm) => writeSegment(llm, { req, outline, index, house, writer })),
        ),
      ),
    )
    const segments: ScriptSegment[] = drafted.map((d, i) => ({
      title: outline.segments[i]?.title ?? `Segment ${i + 1}`,
      turns: d.turns,
    }))

    // 6. Lint: deterministic, the reviewers read it and its unambiguous findings become notes.
    const lint = await as<{ report: string; notes: ReviewNote[]; findings: number }>(
      ctx.step('lint', async () => {
        const report = lintSegments(segments, {
          glossaryTerms: dossier.glossary.map((g) => g.term),
          hostNames: hosts.map((h) => h.name),
          source: req.source,
          asks: outlineAsks(outline),
          openingFrame: openingFrameOf(brief, outline),
        })
        log.info('podcast lint', {
          findings: report.findings.length,
          rules: [...new Set(report.findings.map((f) => f.rule))],
        })
        return json({ report: renderLintReport(report), notes: lintNotes(report), findings: report.findings.length })
      }),
    )

    // 7. Review: three roles on the reviewer route, in parallel, advisory (a failed reviewer is skipped).
    const reviews = await Promise.all(
      REVIEWER_ROLES.map((role) =>
        as<{ notes: ReviewNote[] } | null>(
          REVIEW_STEPS[role](
            ctx,
            withLlm(models, (llm) =>
              reviewDraft(llm, { req, outline, segments, role, house, lintReport: lint.report }),
            ),
          ),
        ),
      ),
    )
    const notes = [...reviews.flatMap((r) => r?.notes ?? []), ...lengthNotes(segments, outline), ...lint.notes]

    // 8. Revise every segment with notes, then tighten what is still over length; each best-effort per segment.
    const revisePass = async (steps: StepAt[], current: ScriptSegment[], passNotes: ReviewNote[], extend = false) => {
      const targets = indexes.filter((i) => segmentNotesFor(passNotes, i).length > 0)
      const done = await mapConcurrent(config.concurrency, targets, (index) =>
        as<WrittenSegment | null>(
          (steps[index] as StepAt)(
            ctx,
            withLlm(models, (llm) =>
              reviseSegment(llm, { req, outline, segments: current, index, notes: passNotes, house, writer, extend }),
            ),
          ),
        ),
      )
      const byIndex = new Map(targets.map((index, k) => [index, done[k]]))
      return {
        segments: current.map((seg, i) => {
          const turns = byIndex.get(i)?.turns
          // A lengthening pass that came back shorter is a failed one.
          return turns && !(extend && wordsIn(turns) < wordsIn(seg.turns)) ? { ...seg, turns } : seg
        }),
        written: done,
      }
    }
    const revised = notes.length > 0 ? await revisePass(REVISE_STEPS, segments, notes) : { segments, written: [] }
    const stillLong = lengthNotes(revised.segments, outline)
    if (stillLong.length > 0) {
      log.warn('podcast segments still over length after revision, tightening', {
        segments: stillLong.map((n) => n.segmentIndex),
      })
    }
    const tightened =
      stillLong.length > 0
        ? await revisePass(TIGHTEN_STEPS, revised.segments, stillLong)
        : { segments: revised.segments, written: [] }

    // 8b. A pinned length is a promise: lengthen the under-filled segments once.
    const short = request.pinMinutes ? extendNotes(tightened.segments, outline) : []
    if (short.length > 0) {
      log.warn('podcast pinned episode is short, lengthening', { segments: short.map((n) => n.segmentIndex) })
    }
    const extended =
      short.length > 0
        ? await revisePass(EXTEND_STEPS, tightened.segments, short, true)
        : { segments: tightened.segments, written: [] }
    const finalSegments = extended.segments

    // 9. Metadata: best-effort, field by field over the outline's drafts.
    const metadata = await as<EpisodeMetadata | null>(
      ctx.step(
        'metadata',
        withLlm(models, async (llm, scope) => {
          try {
            return await writeEpisodeMetadata(llm, { req, outline, segments: finalSegments })
          } catch (err) {
            return fallBack('metadata', err, scope.signal, null)
          }
        }),
      ),
    )

    // 10. The locked script and its profile: the transcript source of `past_transcript` and the editor's history. The
    // research spend in the profile is the journal's record of the research runs, all finished by now.
    const agentRuns: AgentRun[] = [...drafted, ...revised.written, ...tightened.written, ...extended.written].flatMap(
      (w) => (w?.agent ? [w.agent] : []),
    )
    const locked = await as<ScriptStep>(
      ctx.step('script', async () => {
        const assembled = assembleScript({ outline, segments: finalSegments, metadata, request, brief })
        const script = req.part
          ? {
              ...assembled,
              title: partTitle({ language: request.language, part: number, total, title: assembled.title }),
            }
          : assembled
        const recorded = await deps.journal.episodeCost(ctx.runId)
        const profile = buildEpisodeProfile({
          brief,
          script,
          dossier,
          hosts,
          requestedMinutes: request.minutes,
          ...(request.pinMinutes ? { pinned: { source: req.source } } : {}),
        })
        if (agentRuns.length > 0) profile.agent = agentProfile(agentRuns)
        // The research spend as recorded: with how many calls had no price, and null while a run has not ended.
        // The research is the series', counted on its first part only.
        if (number === 1 && recorded.research.runs > 0) {
          profile.researchUsd = recorded.research.pending > 0 ? null : usd(recorded.research.usd)
          profile.researchUnpriced = recorded.research.unpriced
        }
        return json({ script: { ...script, hosts }, profile } satisfies ScriptStep)
      }),
    )
    const { script, profile } = locked
    const chapterTitles = script.segments.map((s) => ({ title: s.title }))

    // 11. Produce: the internal child (synth, master, cover, publish, brain note). Required once wired.
    let produced: Produced | null = null
    if (deps.produce) {
      const input: ProduceInputValue = {
        // Part 1 keeps the run's id; the others derive theirs, so each has its own audio files and upload.
        episode: { id: number === 1 ? episodeId : `${episodeId}-p${number}`, createdAt: house.createdAt },
        ...(total > 1 ? { part: { number, total } } : {}),
        script: {
          language: script.language,
          segments: script.segments,
          wordCount: script.wordCount,
          ...(script.asks ? { asks: script.asks } : {}),
          ...(script.openingFrame ? { openingFrame: script.openingFrame } : {}),
        },
        hosts,
        metadata: {
          title: script.title,
          description: script.description,
          coverPrompt: script.coverPrompt,
          genres: script.genres,
          topics: script.topics,
        },
        request: {
          series: request.series,
          language: request.language,
          minutes: request.minutes,
          publish: request.publish,
          cover: request.cover,
          brainNote: request.brainNote,
        },
        profile,
      }
      const [result] = await ctx.workflow('produce', deps.produce, [input])
      if (result === null || result === undefined) {
        const which = total > 1 ? ` for part ${number} of ${total}` : ''
        throw new WorkflowError('step_failed', `podcast.produce failed${which}; its run record holds the error`)
      }
      produced = ProduceResult.parse(result)
    } else {
      log.warn('podcast.produce is not wired: the run ends with the script', { runId: ctx.runId })
    }

    return {
      part: number,
      title: script.title,
      description: script.description,
      chapters: produced?.chapters ?? chapterTitles,
      profile: { ...profile, durationSeconds: produced?.durationSeconds ?? profile.durationSeconds },
      produce: produced,
      segments: finalSegments,
    }
  }

  return defineWorkflow({
    ...PODCAST_SHELL,
    // Legacy ran one episode at a time (one queue); the produce stage's synth and mastering are the heavy part.
    concurrency: 1,
    run: runWithNotice,
  })
}

type Produced = ReturnType<typeof ProduceResult.parse>

const wordsIn = (turns: ScriptTurn[]): number => turns.reduce((n, turn) => n + countWords(turn.text), 0)

/** The final script: the metadata pass field by field over the outline's drafts, chapter titles per segment. */
function assembleScript(params: {
  outline: Outline
  segments: ScriptSegment[]
  metadata: EpisodeMetadata | null
  request: PodcastRequest
  brief: EpisodeBrief
}): PodcastScript {
  const { outline, segments, metadata, request, brief } = params
  const wordCount = segments.reduce((sum, seg) => sum + seg.turns.reduce((s, t) => s + countWords(t.text), 0), 0)
  const chapterTitle = new Map((metadata?.chapters ?? []).map((c) => [c.segmentIndex, c.title]))
  const asks = outlineAsks(outline)
  const openingFrame = openingFrameOf(brief, outline)
  return {
    title: metadata?.title || outline.title || request.title || request.series,
    description: metadata?.description || outline.description,
    coverPrompt: metadata?.coverPrompt || outline.coverPrompt,
    genres: metadata && metadata.genres.length > 0 ? metadata.genres : outline.genres,
    language: request.language,
    segments: segments.map((seg, i) => {
      const title = chapterTitle.get(i)
      return title ? { ...seg, title } : seg
    }),
    wordCount,
    topics: metadata?.topics ?? [],
    ...(asks.length > 0 ? { asks } : {}),
    ...(openingFrame.length > 0 ? { openingFrame } : {}),
  }
}
