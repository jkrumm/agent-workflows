import { isAbsolute } from 'node:path'
import type { HostWorkflow } from '@agent-workflows/host'
import { type CallContext, defineWorkflow, type Logger, type StepScope } from '@agent-workflows/runtime'
import { z } from 'zod'
import { type ChunkReport, MEETING_STT_ROUTE, type TrackSegment, transcribeTrack } from '../../meeting/transcribe.ts'
import { demoteBriefNames, type MeetingSegment, mergeTurns, speakingTime, type Track } from '../../meeting/turns.ts'
import { stepsTraced } from '../../run/index.ts'
import { createAudioScope } from '../../scope.ts'
import type { AudioDeps } from '../../scope.ts'
import { folderOf, type VoiceLibrary } from '../../voices/library.ts'
import { tally } from '../speech-roundtrip/index.ts'

// `agw audio meeting`: a meeting recorded as two tracks (the owner's microphone, the call app's audio) becomes named
// speaker turns. One transcription per track on Voxtral small; the attendee track is diarized with the enrolled
// people's reference clips. One model call (`meeting.record`, best effort) writes title, summary, decisions and actions from the
// turns; speaking time stays code. Steps `mic`, `app`, `matches` and `record` are journaled, so a resumed run never pays
// a finished one twice.

const MEETING_VERSION = '2026-12-15.1'
const CALLER = 'meeting'
const DEFAULT_OWNER = 'Me'
const MAX_REFERENCES = 8
const ANONYMOUS_SPEAKER = /^Speaker [0-9]+$/

/** `--people a,b`: the trimmed, non-empty names; absent stays absent. */
const nameList = (raw: string | undefined): string[] | undefined =>
  raw === undefined
    ? undefined
    : raw
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '')

const absolutePath = (what: string) => z.string().min(1).refine(isAbsolute, `${what} must be an absolute path`)

export const MeetingInput = z
  .object({
    mic: absolutePath('mic').describe("Absolute path of the owner's microphone track"),
    app: absolutePath('app').describe("Absolute path of the call app's audio track (the attendees)"),
    owner: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe('The microphone speaker\'s name; absent: MEETING_OWNER_NAME, else "Me"'),
    people: z
      .string()
      .optional()
      .refine((raw) => nameList(raw)?.length !== 0, 'people names no one: list enrolled names, or leave it out')
      .describe(
        'Comma-separated enrolled names: only their voices are sent as references (any case); a name not enrolled is listed in unenrolled. Absent: every enrolled voice, the most heard first, up to 8',
      ),
    exclude: z
      .string()
      .optional()
      .describe('Comma-separated names whose voices are never sent, with or without people'),
  })
  .strict()
type MeetingInputValue = z.output<typeof MeetingInput>

const Chunk = z.object({
  track: z.enum(['mic', 'app']),
  index: z.int().nonnegative(),
  start: z.number(),
  end: z.number(),
  attempts: z.int().nonnegative().describe('Requests made to Voxtral for the chunk, each one a priced call'),
  fallback: z.boolean().describe('The chunk came from the OpenAI route as one unnamed segment'),
  segments: z.int().nonnegative(),
})

const MeetingRecord = z.object({
  title: z
    .string()
    .min(1)
    .optional()
    .describe('Short descriptive title; absent in a record journaled before it existed'),
  summary: z.string(),
  decisions: z.array(z.string()),
  actions: z.array(z.object({ text: z.string(), owner: z.string().nullable() })),
})
type MeetingRecordValue = z.output<typeof MeetingRecord>

/** The `meeting.record` capability, structurally: called in-process, its usage on the `record` step. */
export type RecordCall = {
  call(
    input: { turns: { speaker: string; start: number; text: string }[] },
    context: CallContext,
  ): Promise<MeetingRecordValue>
}

export const MeetingOutput = z.object({
  record: MeetingRecord.nullable().describe(
    'Title, summary, decisions and actions; null when the call failed or never ran',
  ),
  turns: z.array(z.object({ speaker: z.string(), start: z.number(), end: z.number(), text: z.string() })),
  speakers: z.array(z.object({ speaker: z.string(), seconds: z.number() })).describe('Speaking time, longest first'),
  chunks: z.array(Chunk),
  appTrack: z.object({
    path: z.string(),
    segments: z.array(z.object({ speaker: z.string(), start: z.number(), end: z.number() })),
  }),
  costUsd: z.number().nullable().describe('Null when any call was unpriced'),
  unenrolled: z
    .array(z.string())
    .describe('Names in people that are not enrolled: none of their voices was sent; empty without people'),
})
export type MeetingOutputValue = z.output<typeof MeetingOutput>

type RecordResult = { record: MeetingRecordValue | null; unpricedCalls: number; costUsd: number }

type TrackResult = {
  segments: TrackSegment[]
  chunks: ChunkReport[]
  calls: number
  unpricedCalls: number
  costUsd: number
}

const round2 = (n: number): number => Math.round(n * 100) / 100

const armed = (scope: StepScope) => (scope.arm?.routes ? { routes: scope.arm.routes } : {})

/** The owner's label: the input, else `MEETING_OWNER_NAME` of the audio env, else `Me`. */
export function ownerLabel(input: { owner?: string | undefined }, env: Record<string, string | undefined>): string {
  return input.owner?.trim() || env.MEETING_OWNER_NAME?.trim() || DEFAULT_OWNER
}

export function createMeetingWorkflow(deps: {
  audio: Omit<AudioDeps, 'usage'>
  library: VoiceLibrary
  /** Absent: no record (`record` is null). */
  record?: RecordCall
  logger?: Logger
}): HostWorkflow {
  /** The app track's references: the enrolled people `people` names (all when absent) less `exclude`, and the names not enrolled. */
  const referencesFor = async (input: MeetingInputValue) => {
    const people = nameList(input.people)
    const exclude = nameList(input.exclude) ?? []
    const enrolled = new Set((await deps.library.list()).map((p) => folderOf(p.name)))
    const unenrolled = [...new Set((people ?? []).filter((name) => !enrolled.has(folderOf(name))))]
    const references = await deps.library.selectReferences({
      max: MAX_REFERENCES,
      ...(people ? { people } : {}),
      exclude,
    })
    return { references, unenrolled }
  }

  /** Best effort: a failed call leaves the turns without a record, never the run without its turns. */
  const writeRecord = async (scope: StepScope, turns: MeetingOutputValue['turns']): Promise<RecordResult> => {
    const spent = { unpricedCalls: 0, costUsd: 0 }
    if (!deps.record || turns.length === 0) return { record: null, ...spent }
    try {
      const record = await deps.record.call(
        { turns: turns.map(({ speaker, start, text }) => ({ speaker, start, text })) },
        {
          ...scope.callContext,
          addUsage: (usage) => {
            if (typeof usage.cost === 'number') spent.costUsd += usage.cost
            else spent.unpricedCalls++
            scope.addUsage(usage)
          },
        },
      )
      return { record, ...spent }
    } catch (error) {
      // A cancel, a lost lease or a shutdown is not a failed record: the step must not journal null for it.
      if (scope.signal.aborted) throw error
      // The error's code only: its message could quote the meeting.
      deps.logger?.warn('meeting record failed, continuing without it', {
        error: error instanceof Error && 'code' in error ? String(error.code) : 'unknown',
      })
      return { record: null, ...spent }
    }
  }

  /** One track in its own priced scope: its calls land on the step's usage. */
  const track = (
    scope: StepScope,
    file: string,
    options: { diarize: boolean; label: string; references: Awaited<ReturnType<VoiceLibrary['selectReferences']>> },
  ): Promise<TrackResult> => {
    const { usage, totals } = tally(scope.addUsage)
    const audio = createAudioScope(
      { ...deps.audio, ...armed(scope), usage },
      { requestId: scope.key, caller: CALLER, attribution: scope.attribution, signal: scope.signal },
    )
    return (async () => {
      const bytes = await Bun.file(file).bytes()
      const done = await transcribeTrack(audio, {
        file: bytes,
        name: options.diarize ? 'app' : 'mic',
        diarize: options.diarize,
        references: options.references,
        label: options.label,
        onProgress: scope.progress,
      })
      return { segments: done.segments, chunks: done.chunks, ...totals }
    })()
  }

  const workflow = defineWorkflow({
    id: 'audio.meeting',
    version: MEETING_VERSION,
    input: MeetingInput,
    output: MeetingOutput,
    run: stepsTraced(async (ctx, input: MeetingInputValue): Promise<MeetingOutputValue> => {
      const owner = ownerLabel(input, deps.audio.env ?? process.env)
      const mic: TrackResult = await ctx.step('mic', (scope) =>
        track(scope, input.mic, { diarize: false, label: owner, references: [] }),
      )
      // `unenrolled` is optional here: an app step journaled before it existed replays without the field.
      const app: TrackResult & { unenrolled?: string[] } = await ctx.step('app', async (scope) => {
        const { references, unenrolled } = await referencesFor(input)
        return { ...(await track(scope, input.app, { diarize: true, label: owner, references })), unenrolled }
      })
      const enrolled = new Set(
        app.segments
          .map((s) => s.speaker)
          .filter((speaker) => speaker !== 'Unknown' && !ANONYMOUS_SPEAKER.test(speaker)),
      )
      const all = demoteBriefNames(
        [
          ...mic.segments.map((s) => ({ ...s, track: 'mic' as Track })),
          ...app.segments.map((s) => ({ ...s, track: 'app' as Track })),
        ],
        enrolled,
      )
      const attendees: MeetingSegment[] = all.filter((s) => s.track === 'app')
      const named = [...new Set(attendees.map((s) => s.speaker))].filter((speaker) => enrolled.has(speaker))
      await ctx.step('matches', async () => {
        await deps.library.recordMatches(named, new Date())
        return { named }
      })

      const turns = mergeTurns(all)
      const written: RecordResult = await ctx.step('record', (scope) => writeRecord(scope, turns))

      const calls = [mic, app, written]
      const costs = calls.some((c) => c.unpricedCalls > 0) ? null : calls.reduce((sum, c) => sum + c.costUsd, 0)
      return {
        record: written.record,
        turns,
        speakers: speakingTime(all),
        chunks: [
          ...mic.chunks.map((c) => ({ track: 'mic' as const, ...c })),
          ...app.chunks.map((c) => ({ track: 'app' as const, ...c })),
        ],
        appTrack: {
          path: input.app,
          segments: attendees.map((s) => ({ speaker: s.speaker, start: round2(s.start), end: round2(s.end) })),
        },
        unenrolled: app.unenrolled ?? [],
        costUsd: costs === null ? null : Number(costs.toFixed(8)),
      }
    }),
  })
  return {
    workflow,
    summary: `Turn a meeting's microphone track and app track into named speaker turns on ${MEETING_STT_ROUTE}; enrolled voices are sent as references`,
    cli: { defaultFormat: 'json' },
  }
}
