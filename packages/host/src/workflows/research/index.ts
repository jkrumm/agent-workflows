import { cleanUrl, parseJsonLoose } from '@agent-workflows/capabilities'
import { type Ctx, defineWorkflow, type Json, type Logger, WorkflowError } from '@agent-workflows/runtime'
import { z } from 'zod'
import type { HostWorkflow } from '../../operations.ts'
import type { HostDeps } from '../index.ts'
import { memoryToolLedger, type ToolLedger } from './ledger.ts'
import { type EarlierResearch, JSON_ONLY_REASK, researchTask, TOOL_BUDGET } from './prompts.ts'
import { Blocked, Citation, Draft, ResearchInput, ResearchOutput, type ResearchResult } from './schema.ts'
import { researchScorer } from './scorer.ts'
import { evidence, normalizeUrl, researchGrant } from './tools.ts'

export const RESEARCH_VERSION = '2026-11-29.2'

/** The agent's definition (`agents/research`) allows exactly the gate's tools. */
const AGENT = 'research'

/** A citation share at or above this dropped for lack of a retrieved page makes the report `partial`. */
const PARTIAL_DROP_SHARE = 0.1

export type ResearchOptions = {
  /** Where the gate records every call; default the host's (`deps.research.ledger`), else in memory. */
  ledger?: ToolLedger
  /** Where a failed ledger write is logged; default `deps.logger`. */
  logger?: Logger
  /** Wait before the agent step's second attempt. Default 1 s. */
  agentBackoffMs?: number
}

/**
 * One literal step id per context run (`ResearchInput.contextRuns` holds at most six): a computed id would silently make a
 * new step on replay (`runtime/test/step-id-literal.test.ts`).
 */
type ContextStep = (ctx: Ctx, body: () => Promise<Json>) => Promise<Json>
const CONTEXT_STEP: ContextStep[] = [
  (ctx, body) => ctx.step('context-run:0', body),
  (ctx, body) => ctx.step('context-run:1', body),
  (ctx, body) => ctx.step('context-run:2', body),
  (ctx, body) => ctx.step('context-run:3', body),
  (ctx, body) => ctx.step('context-run:4', body),
  (ctx, body) => ctx.step('context-run:5', body),
]

/** One retry of the agent step: a flaky attempt (a died session, an idle kill) must not decide the run. */
const AGENT_ATTEMPTS = 2

/** What the `tools` step journals: the evidence of the step's recorded tool calls, summed. */
const Evidence = z.object({
  retrieved: z.array(z.string()),
  seen: z.array(z.string()),
  failed: z.number().int(),
  counts: z.record(z.string(), z.number().int()),
  calls: z.number().int(),
  blocked: z.array(Blocked).default([]),
})
export type Evidence = z.output<typeof Evidence>

/** What the `followup` step journals: the finished run a follow-up continues, or why it cannot. */
const Followed = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    question: z.string(),
    report: z.string(),
    citations: z.array(Citation),
    retrieved: z.array(z.string()),
  }),
  z.object({ ok: z.literal(false), reason: z.string() }),
])

/**
 * An agent's draft against what its tools retrieved: a citation whose URL the run never retrieved nor saw as a
 * search result is dropped and restated in `unverified`; dropping 10 % or more, or retrieving nothing at all, makes
 * the report `partial`. `grounding` counts before the drop. `earlier` is what a follow-up may also rest on (the pages
 * its earlier run retrieved and the URLs of that run's final citations): a citation of one is grounded, but they are
 * not this run's retrievals and are not counted. `earlier` is undefined for a run that is not a follow-up.
 */
export function assemble(draft: Draft, ev: z.input<typeof Evidence>, earlier?: readonly string[]): ResearchResult {
  const retrieved = new Set(ev.retrieved)
  const seen = new Set(ev.seen)
  const before = new Set((earlier ?? []).map(normalizeUrl))
  const never = earlier ? 'neither read this run nor carried from the earlier run' : 'never retrieved this run'
  const known = (url: string) => {
    const key = normalizeUrl(url)
    return retrieved.has(key) || seen.has(key) || before.has(key)
  }
  // A bot-challenge redirect's URL (Reddit's `js_challenge`) is the clean permalink in everything handed back.
  const kept = draft.citations.filter((c) => known(c.url)).map((c) => ({ ...c, url: cleanUrl(c.url) }))
  const dropped = draft.citations.filter((c) => !known(c.url))
  const warnings: string[] = []
  if (dropped.length) warnings.push(`${dropped.length} citation(s) dropped: their URL was ${never}`)
  const nothingNew = retrieved.size === 0 && seen.size === 0
  const noPages = nothingNew && before.size === 0
  const blocked = ev.blocked ?? []
  if (blocked.length) warnings.push(`${blocked.length} page(s) turned the reader away: see blocked`)
  if (noPages) warnings.push('nothing was retrieved this run')
  else if (nothingNew && earlier) warnings.push('no new pages were read for this follow-up')
  // Pages were read and not one citation stands (none submitted, or every one dropped): the report rests on nothing a
  // caller can check, so it is not `ok`.
  const uncited = kept.length === 0 && (retrieved.size > 0 || seen.size > 0)
  if (uncited) warnings.push('no citation survived: the report cites no page this run read')
  const unanswered = draft.unanswered.map((part) => part.trim()).filter(Boolean)
  if (unanswered.length) warnings.push(`${unanswered.length} part(s) of the question are not answered: see unanswered`)
  const partial =
    noPages || uncited || (draft.citations.length > 0 && dropped.length / draft.citations.length >= PARTIAL_DROP_SHARE)
  // One entry per page: the agent's own spelling first, then the pages the tools retrieved.
  const sources: string[] = []
  const listed = new Set<string>()
  for (const url of [...draft.sources.filter(known).map(cleanUrl), ...ev.retrieved]) {
    if (listed.has(normalizeUrl(url))) continue
    listed.add(normalizeUrl(url))
    sources.push(url)
  }
  return {
    report: draft.report,
    citations: kept,
    sources,
    unverified: [
      ...draft.unverified.map((u) => (u.url === null ? u : { ...u, url: cleanUrl(u.url) })),
      ...dropped.map((c) => ({
        topic: c.claim,
        url: cleanUrl(c.url),
        reason: `cited, but the page was ${never}`,
      })),
    ],
    unanswered,
    status: partial ? 'partial' : 'ok',
    warnings,
    grounding: {
      citations: draft.citations.length,
      grounded: kept.length,
      pagesRetrieved: retrieved.size,
      pagesFailed: ev.failed,
    },
    tools: ev.counts,
    blocked,
  }
}

/** The report of a run whose agent failed after its retries: the evidence its tools collected, marked `degraded`. */
export function degrade(ev: z.input<typeof Evidence>, failure: unknown, query: string): ResearchResult {
  const reason = failure instanceof Error ? failure.message : String(failure)
  const retrieved = ev.retrieved
  const blocked = ev.blocked ?? []
  return {
    report: `The research agent failed before it wrote a report (${reason}). The pages it retrieved are listed as sources.`,
    citations: [],
    sources: retrieved,
    unverified: [],
    unanswered: [query],
    status: 'partial',
    warnings: [`the research agent failed after its retries: ${reason}`],
    grounding: { citations: 0, grounded: 0, pagesRetrieved: new Set(retrieved).size, pagesFailed: ev.failed },
    tools: ev.counts,
    blocked,
    degraded: reason,
  }
}

/** A report that is a stand-in word, not a report: the schema's own `<markdown>`, `PLACEHOLDER`, `TBD`, `...`. */
const PLACEHOLDER_REPORT = /^(placeholder|markdown|report|todo|tbd|text|none|null|n\/?a|empty|your report here)$/

/** The report text with case, punctuation, markup and whitespace removed down to its words. */
export function isPlaceholderReport(report: string): boolean {
  const words = report
    .toLowerCase()
    .replace(/[^a-z/ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return words === '' || PLACEHOLDER_REPORT.test(words)
}

/**
 * A citation the agent wrote without a URL (`null`, missing, empty) cannot be grounded: it moves to `unverified` instead
 * of failing the whole report, which is what the agent's rules say to do with a claim it could not source. Production's
 * re-asks were mostly this (a replay of the whole session to fix one entry).
 */
function moveUnsourcedCitations(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { citations?: unknown }).citations)) return raw
  const draft = raw as { citations: unknown[]; unverified?: unknown }
  const hasUrl = (c: unknown) =>
    typeof c === 'object' &&
    c !== null &&
    typeof (c as { url?: unknown }).url === 'string' &&
    (c as { url: string }).url.trim() !== ''
  const unsourced = draft.citations.filter((c) => !hasUrl(c))
  if (unsourced.length === 0) return raw
  const topic = (c: unknown) => {
    const claim = typeof c === 'object' && c !== null ? (c as { claim?: unknown }).claim : undefined
    return typeof claim === 'string' && claim !== '' ? claim : '(a claim cited without a URL)'
  }
  return {
    ...draft,
    citations: draft.citations.filter(hasUrl),
    unverified: [
      ...(Array.isArray(draft.unverified) ? draft.unverified : []),
      ...unsourced.map((c) => ({ topic: topic(c), url: null, reason: 'cited without a URL' })),
    ],
  }
}

/** The draft from an agent's text answer, or null when it is not the JSON object or its report is a placeholder. */
function parseDraft(text: string): Draft | null {
  const parsed = Draft.safeParse(moveUnsourcedCitations(parseJsonLoose(text)))
  return parsed.success && !isPlaceholderReport(parsed.data.report) ? parsed.data : null
}

/** `done`, or the signal's reason once it aborts; the listener goes with it, and none is added when already aborted. */
async function untilAborted(done: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([done, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export function createResearchWorkflows(deps: HostDeps, options: ResearchOptions = {}): HostWorkflow[] {
  const ledger = options.ledger ?? deps.research?.ledger ?? memoryToolLedger()
  const grant = researchGrant(ledger, options.logger ?? deps.logger)
  const toolGate = deps.toolGate

  /**
   * The finished research run a follow-up continues: its question, report and citations, and the URLs a new citation
   * may rest on: the pages its tools retrieved (its ledger rows) and the URLs of its final citations, which passed its
   * own grounding (a search result it saw, a page its own earlier run retrieved), so a chain of follow-ups stays
   * grounded. Journaled as a step, so a resumed run sees the same context. Anything else than a `done` research run is
   * `invalid_input`.
   */
  async function loadEarlier(
    step: (body: () => Promise<Json>) => Promise<Json>,
    runId: string,
    what = 'follow up',
  ): Promise<EarlierResearch> {
    const out = await step(async (): Promise<Json> => {
      if (!ledger.hasJournal) return { ok: false, reason: 'this host keeps no run journal' }
      const run = await ledger.run(runId)
      if (!run) return { ok: false, reason: `run ${runId} does not exist` }
      if (run.workflow !== 'research')
        return { ok: false, reason: `run ${runId} is a ${run.workflow} run, not research` }
      if (run.status !== 'done') return { ok: false, reason: `run ${runId} is ${run.status}, not done` }
      const input = z.object({ query: z.string() }).safeParse(run.input)
      const output = ResearchOutput.safeParse(run.output)
      if (!input.success || !output.success) return { ok: false, reason: `run ${runId} holds no research report` }
      if (output.data.degraded) return { ok: false, reason: `run ${runId} is degraded: its agent wrote no report` }
      const { report, citations } = output.data
      // The agent sees the URLs as the ledger rows and the citations hold them (raw), one per normalized page.
      const retrieved: string[] = []
      const have = new Set<string>()
      const rows = await ledger.read(runId, 'research')
      for (const url of [...rows.flatMap((row) => row.retrieved), ...citations.map((c) => c.url)]) {
        if (have.has(normalizeUrl(url))) continue
        have.add(normalizeUrl(url))
        retrieved.push(url)
      }
      return { ok: true, question: input.data.query, report, citations, retrieved }
    })
    const followed = Followed.parse(out)
    if (!followed.ok) throw new WorkflowError('invalid_input', `cannot ${what}: ${followed.reason}`)
    const { question, report, citations, retrieved } = followed
    return { question, report, citations, retrieved }
  }

  async function runAgent(ctx: Ctx, input: z.output<typeof ResearchInput>): Promise<ResearchResult> {
    const runId = ctx.runId
    const followed = input.followUp
      ? await loadEarlier((body) => ctx.step('followup', body), input.followUp)
      : undefined
    // Parallel runs of one task, read one after the other (each a journaled step, so a resumed run sees the same context).
    const siblings: EarlierResearch[] = []
    for (const [i, id] of [...new Set(input.contextRuns ?? [])].entries())
      siblings.push(await loadEarlier((body) => (CONTEXT_STEP[i] as ContextStep)(ctx, body), id, 'use as context'))
    const close = toolGate.open({ runId, stepId: 'research', ...grant, budget: TOOL_BUDGET[input.depth] })
    let agentEnded!: () => void
    const ended = new Promise<void>((resolve) => {
      agentEnded = resolve
    })
    // The one teardown, from wherever the run leaves first: the agent has ended, so its calls in flight are served
    // (bounded; not on a cancel) and the grant closes, a late call refused. Idempotent: later callers await the same.
    let teardown: Promise<void> | undefined
    const endAgent = (drain = !ctx.signal.aborted) => {
      agentEnded()
      teardown ??= (drain ? toolGate.settle(runId, 'research') : Promise.resolve()).then(close)
      return teardown
    }
    let toolsBound!: () => void
    const bound = new Promise<void>((resolve) => {
      toolsBound = resolve
    })
    // The grant is closed on every path out, the early ones included (the tools step failing before it binds).
    try {
      // The tools step lives as long as the agent's turns: every gate call books its usage here as it is reported, so
      // a cancelled or failed run keeps its spend (the step records its usage whatever its end). Its output is the
      // evidence from the ledger, read once the agent has ended and every call in flight is served.
      const tools = ctx.step('tools', async ({ addUsage, signal, attribution, arm }) => {
        const unbind = toolGate.bindUsage(runId, 'research', addUsage, attribution, arm)
        toolsBound()
        try {
          await untilAborted(ended, signal)
        } finally {
          // The grant ends before the step does: a late call is refused, and every booked usage is on this step.
          await endAgent(!signal.aborted)
          unbind()
        }
        const entries = await ledger.read(runId, 'research')
        const ev = evidence(entries)
        return {
          retrieved: [...ev.retrieved],
          seen: [...ev.seen],
          failed: ev.failed,
          counts: ev.counts,
          calls: entries.length,
          blocked: ev.blocked,
        } satisfies Evidence
      })
      tools.catch(() => {}) // awaited below; a rejection before that is not unhandled
      // A replayed tools step never runs its body: the step itself resolves.
      await Promise.race([bound, tools.then(() => {})])

      let draft: Draft | null = null
      let failure: unknown = null
      try {
        const prompt = researchTask({
          query: input.query,
          depth: input.depth,
          ...(input.context ? { context: input.context } : {}),
          ...(followed ? { earlier: followed } : {}),
          ...(siblings.length ? { siblings } : {}),
        })
        const text = await ctx.agent('research', {
          agent: AGENT,
          prompt,
          output: z.string(),
          options: { output: 'text' },
          retry: { attempts: AGENT_ATTEMPTS, backoffMs: options.agentBackoffMs ?? 1_000 },
        })
        draft = parseDraft(text)
        // One re-ask in the same session (concept §4: one re-ask, then invalid_output).
        if (!draft)
          draft = parseDraft(await ctx.continue('research:reask', 'research', JSON_ONLY_REASK, { output: z.string() }))
      } catch (error) {
        failure = error
      } finally {
        await endAgent()
      }
      const recorded = await tools
      const ev = Evidence.parse(recorded)
      // A failed agent that had already read pages hands those over (the spend is on the run either way); a cancel,
      // or a failure with nothing collected, is still the run's failure.
      if (failure && (ctx.signal.aborted || ev.calls === 0)) throw failure
      if (failure) return degrade(ev, failure, input.query)
      if (!draft) throw new WorkflowError('invalid_output', 'the research agent did not answer with the report JSON')
      return assemble(
        draft,
        ev,
        followed || siblings.length
          ? [...(followed?.retrieved ?? []), ...siblings.flatMap((s) => s.retrieved)]
          : undefined,
      )
    } finally {
      await endAgent()
    }
  }

  const research = defineWorkflow({
    id: 'research',
    version: RESEARCH_VERSION,
    input: ResearchInput,
    output: ResearchOutput,
    scorer: researchScorer,
    run: runAgent,
  })

  return [
    {
      workflow: research,
      summary:
        'Research a question into a cited report; with --follow-up, continue a finished report with a new question',
      cli: { positional: ['query'], defaultFormat: 'json' },
      agents: [{ agent: AGENT, route: 'research.agent' }],
    },
  ]
}
