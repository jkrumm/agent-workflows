import type { HostWorkflow } from '@agent-workflows/host'
import { defineWorkflow } from '@agent-workflows/runtime'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { stepsTraced } from '../../run/index.ts'
import { cleanRun, cutClip } from '../../voices/clip.ts'
import type { VoiceLibrary } from '../../voices/library.ts'

// The voice library's four verbs (`agw audio voices list|add|name|forget`): each one code step, no model, no cost, as
// `audio.ping`. A run record keeps only names, counts and times: never a clip's bytes or path.

const DEFAULT_CLIP_SEC = 12
/** `voices name` cuts up to this much of a clean run: the stored clip, of which the reference sends at most 15 s. */
const NAME_CLIP_SEC = 20

const absolutePath = (what: string) => z.string().min(1).refine(isAbsolute, `${what} must be an absolute path`)

const Name = z
  .string()
  .min(1)
  .describe('The person (a letter, then letters, digits, "_" or "-"; at most 40; not speaker_N)')
const Counted = z.object({ name: z.string(), clips: z.number() })

const MeetingFile = z.object({
  appTrack: z.object({
    path: absolutePath('appTrack.path'),
    segments: z.array(z.object({ speaker: z.string(), start: z.number(), end: z.number() })),
  }),
})

export function createVoiceWorkflows(library: VoiceLibrary): HostWorkflow[] {
  const list = defineWorkflow({
    id: 'audio.voices.list',
    version: '2026-12-14.1',
    input: z.object({}),
    output: z.object({
      people: z.array(
        z.object({
          name: z.string(),
          clips: z.number(),
          seconds: z.number(),
          matches: z.number(),
          lastMatch: z.string().nullable(),
        }),
      ),
    }),
    async run(ctx) {
      return ctx.step('list', async () => ({ people: await library.list() }))
    },
  })

  const add = defineWorkflow({
    id: 'audio.voices.add',
    version: '2026-12-09.1',
    input: z.object({
      name: Name,
      from: absolutePath('from').describe('Absolute path of the audio file the clip is cut from'),
      at: z.number().min(0).describe('Where the clip starts, in seconds'),
      len: z.number().min(1).max(30).default(DEFAULT_CLIP_SEC).describe('Clip length in seconds'),
    }),
    output: Counted,
    run: stepsTraced(async (ctx, input) => {
      const { name, from, at, len } = input
      return ctx.step('add', async ({ signal }) => library.addClip(name, await cutClip(from, at, len, signal)))
    }),
  })

  const nameWorkflow = defineWorkflow({
    id: 'audio.voices.name',
    version: '2026-12-14.1',
    input: z.object({
      meeting: absolutePath('meeting').describe('Absolute path of the JSON file `agw audio meeting` printed'),
      speaker: z.string().min(1).describe('The speaker label to name, as the meeting output shows it'),
      name: Name,
    }),
    output: Counted.extend({ from: z.object({ speaker: z.string(), start: z.number(), seconds: z.number() }) }),
    run: stepsTraced(async (ctx, input) => {
      const { meeting, speaker, name } = input
      return ctx.step('name', async ({ signal }) => {
        const parsed = MeetingFile.safeParse(JSON.parse(await Bun.file(meeting).text()))
        if (!parsed.success) throw new Error('the meeting file has no appTrack with a path and segments')
        const { path, segments } = parsed.data.appTrack
        const run = cleanRun(segments, speaker)
        if (!run) throw new Error(`no clean run of at least 10 s for "${speaker}"`)
        const seconds = Math.min(NAME_CLIP_SEC, run.end - run.start)
        const stored = await library.addClip(name, await cutClip(path, run.start, seconds, signal))
        return { ...stored, from: { speaker, start: run.start, seconds } }
      })
    }),
  })

  const forget = defineWorkflow({
    id: 'audio.voices.forget',
    version: '2026-12-09.1',
    input: z.object({ name: Name }),
    output: z.object({ name: z.string(), removed: z.literal(true) }),
    async run(ctx, input) {
      const { name } = input
      return ctx.step('forget', async () => {
        await library.forget(name)
        return { name, removed: true as const }
      })
    },
  })

  return [
    { workflow: list, summary: 'List the people in the voice library: name, clip count, matches; never a clip' },
    {
      workflow: add,
      summary: 'Cut a clip of one person out of an audio file and add it to the voice library on this host',
      cli: { positional: ['name'], mutating: true, defaultFormat: 'json' },
    },
    {
      workflow: nameWorkflow,
      summary: "Name a meeting's speaker: cut the speaker's longest clean run into the voice library under a name",
      cli: { positional: ['meeting', 'speaker', 'name'], mutating: true, defaultFormat: 'json' },
    },
    {
      workflow: forget,
      summary: "Delete a person's clips and index entry from the voice library",
      cli: { positional: ['name'], mutating: true, defaultFormat: 'json' },
    },
  ]
}
