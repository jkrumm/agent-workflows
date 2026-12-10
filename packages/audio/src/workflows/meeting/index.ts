import { isAbsolute } from 'node:path'
import type { HostWorkflow } from '@agent-workflows/host'
import { defineWorkflow, type StepScope } from '@agent-workflows/runtime'
import { z } from 'zod'
import { type ChunkReport, MEETING_STT_ROUTE, type TrackSegment, transcribeTrack } from '../../meeting/transcribe.ts'
import { demoteBriefNames, type MeetingSegment, mergeTurns, speakingTime, type Track } from '../../meeting/turns.ts'
import { createAudioScope } from '../../scope.ts'
import type { AudioDeps } from '../../scope.ts'
import type { VoiceLibrary } from '../../voices/library.ts'
import { tally } from '../speech-roundtrip/index.ts'

// `agw audio meeting`: a meeting recorded as two tracks (the owner's microphone, the call app's audio) becomes named
// speaker turns. One transcription per track on Voxtral small; the attendee track is diarized with the enrolled
// people's reference clips. Steps `mic`, `app` and `matches` are journaled, so a resumed run never pays a finished track twice.

const MEETING_VERSION = '2026-12-10.1'
const CALLER = 'meeting'
const DEFAULT_OWNER = 'Me'
const MAX_REFERENCES = 8
const ANONYMOUS_SPEAKER = /^Speaker [0-9]+$/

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

export const MeetingOutput = z.object({
  turns: z.array(z.object({ speaker: z.string(), start: z.number(), end: z.number(), text: z.string() })),
  speakers: z.array(z.object({ speaker: z.string(), seconds: z.number() })).describe('Speaking time, longest first'),
  chunks: z.array(Chunk),
  appTrack: z.object({
    path: z.string(),
    segments: z.array(z.object({ speaker: z.string(), start: z.number(), end: z.number() })),
  }),
  costUsd: z.number().nullable().describe('Null when any call was unpriced'),
})
export type MeetingOutputValue = z.output<typeof MeetingOutput>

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

export function createMeetingWorkflow(deps: { audio: Omit<AudioDeps, 'usage'>; library: VoiceLibrary }): HostWorkflow {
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
    async run(ctx, input: MeetingInputValue): Promise<MeetingOutputValue> {
      const owner = ownerLabel(input, deps.audio.env ?? process.env)
      const mic: TrackResult = await ctx.step('mic', (scope) =>
        track(scope, input.mic, { diarize: false, label: owner, references: [] }),
      )
      const app: TrackResult = await ctx.step('app', async (scope) =>
        track(scope, input.app, {
          diarize: true,
          label: owner,
          references: await deps.library.selectReferences(MAX_REFERENCES),
        }),
      )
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

      const calls = [mic, app]
      const costs = calls.some((c) => c.unpricedCalls > 0) ? null : calls.reduce((sum, c) => sum + c.costUsd, 0)
      return {
        turns: mergeTurns(all),
        speakers: speakingTime(all),
        chunks: [
          ...mic.chunks.map((c) => ({ track: 'mic' as const, ...c })),
          ...app.chunks.map((c) => ({ track: 'app' as const, ...c })),
        ],
        appTrack: {
          path: input.app,
          segments: attendees.map((s) => ({ speaker: s.speaker, start: round2(s.start), end: round2(s.end) })),
        },
        costUsd: costs === null ? null : Number(costs.toFixed(8)),
      }
    },
  })
  return {
    workflow,
    summary: `Turn a meeting's microphone track and app track into named speaker turns on ${MEETING_STT_ROUTE}; enrolled voices are sent as references`,
    cli: { defaultFormat: 'json' },
  }
}
