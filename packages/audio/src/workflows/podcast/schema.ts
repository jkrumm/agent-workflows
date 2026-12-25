import { z } from 'zod'

// The `podcast` workflow's input (audio-gateway's `POST /v1/podcasts` body, same clamps) and output, and the shared
// shapes of a script. Legacy coerced a wrong-typed flag to its default; here a wrong type is a typed `invalid_input`.

/** audio-gateway `podcasts.ts`: MAX_SOURCE_CHARS, MIN_MINUTES, MAX_MINUTES; `config.ts`: the defaults. */
export const MAX_SOURCE_CHARS = 200_000
export const MIN_MINUTES = 3
export const MAX_MINUTES = 120
const MAX_PARTS = 6
const DEFAULT_MINUTES = 20
const MAX_SOURCE_PATHS = 20
const DEFAULT_SERIES = 'Brain Sonderausgabe'

export const Language = z.enum(['de', 'en'])

export const PodcastInput = z
  .object({
    source: z
      .string()
      .max(MAX_SOURCE_CHARS)
      .default('')
      .describe('The notes the episode is about; may be blank when sourcePaths name notes'),
    sourcePaths: z
      .array(z.string().refine((p) => p.trim().length > 0, 'a source path must not be blank'))
      .max(MAX_SOURCE_PATHS)
      .default([])
      .describe('Vault-relative note paths, read in-process and appended to the source'),
    brief: z.string().optional().describe('Who the listener is and what they want from this episode'),
    title: z.string().optional().describe('A title hint; the metadata pass decides the final title'),
    language: Language.default('de'),
    minutes: z
      .number()
      .default(DEFAULT_MINUTES)
      .transform((m) => Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, m)))
      .describe(`Requested length per episode, clamped to ${MIN_MINUTES}..${MAX_MINUTES}`),
    parts: z
      .number()
      .int()
      .min(1)
      .max(MAX_PARTS)
      .default(1)
      .describe(`Episodes of one series (1..${MAX_PARTS}) from one outline, each \`minutes\` long`),
    series: z
      .string()
      .default('')
      .transform((s) => s.trim() || DEFAULT_SERIES)
      .describe('The show (Audiobookshelf podcast) this episode belongs to'),
    publish: z.boolean().default(false).describe('Publish to Audiobookshelf'),
    cover: z.boolean().default(true).describe('Generate and embed a cover'),
    research: z.boolean().default(true).describe('Run the research stage'),
    pinMinutes: z.boolean().default(false).describe('The editor may not deviate from minutes'),
    brainNote: z.boolean().default(true).describe('Write the transcript note back into the vault'),
  })
  .strict()
  .refine((input) => input.source.trim().length > 0 || input.sourcePaths.length > 0, {
    message: 'source or sourcePaths is required',
  })
  // A one-word source is how a subcommand typed at the CLI (`agw podcast list`) starts a paid run: refused before any step.
  .refine((input) => input.sourcePaths.length > 0 || input.source.trim().split(/\s+/).length >= 2, {
    message: 'a one-word source is refused: give a sentence, or name notes with sourcePaths',
  })
export type PodcastRequest = z.output<typeof PodcastInput>

const Speaker = z.enum(['A', 'B'])

const Turn = z.object({
  speaker: Speaker,
  text: z.string(),
  /** A delivery key where the moment changes; absent = the host's baseline. */
  delivery: z.string().optional(),
})

export const Segment = z.object({ title: z.string(), turns: z.array(Turn) })

export const Host = z.object({
  id: Speaker,
  name: z.string(),
  /** The synth voice, as the produce stage's TTS lane names it. */
  voice: z.string(),
  /** ElevenLabs-lane speed (0.7..1.2); absent = the voice's own pace. */
  speed: z.number().optional(),
})
export type HostValue = z.output<typeof Host>

/** What the show remembers per episode (legacy `EpisodeProfile`); `durationSeconds` is filled by the produce stage. */
export const Profile = z.object({
  format: z.string(),
  /** Computed from word share, not asked: within 10 points → "balanced". */
  lead: z.enum(['A', 'B', 'balanced']),
  humor: z.enum(['none', 'sparse', 'natural']),
  /** The brief's opening, one line. */
  opening: z.string(),
  /** Planned minutes. */
  minutes: z.number(),
  /** Measured, filled after mastering. */
  durationSeconds: z.number().nullable(),
  topics: z.array(z.string()),
  segmentCount: z.number(),
  toolCalls: z.number(),
  researchCalls: z.number(),
  /**
   * Research spend, USD, from the journal (absent before 2026-10-26). Null when a research run had not ended when the
   * script was locked (the spend was not all recorded yet).
   */
  researchUsd: z.number().nullable().optional(),
  /** Research calls recorded without a price; above 0, `researchUsd` is a lower bound. */
  researchUnpriced: z.number().optional(),
  /** Expression lint of the final script (`lint.ts`): allowed tags, writer-set deliveries, findings per rule. Absent before 2026-10-26. */
  expression: z
    .object({ tags: z.number(), deliveries: z.number(), findings: z.record(z.string(), z.number()) })
    .optional(),
  /** The agentic writer's loops: runs, model rounds, rejected submits, loops without an accepted submit. Absent when the single-shot writer ran. */
  agent: z.object({ runs: z.number(), rounds: z.number(), rejections: z.number(), fellBack: z.number() }).optional(),
  /** The length the caller asked for; `minutes` is what the editor planned (it may shorten by at most 20%). */
  requestedMinutes: z.number().optional(),
  /** Final spoken words, and their ratio to the requested length at 145 words/minute; `lengthShort` when under 80%. */
  words: z.number().optional(),
  lengthVsRequested: z.number().optional(),
  lengthShort: z.boolean().optional(),
  /** Only on a pinned length missed by more than 10%: how far, and why. */
  lengthReason: z.string().optional(),
  /** Listener asks: how many, how many have no verdict turn in their segment, and whether the opening frames the question. */
  asks: z
    .object({ total: z.number(), uncovered: z.number().nullable(), openingFramed: z.boolean().nullable() })
    .optional(),
  /** Request segmentation of the synth stage (`lintSegmentation`); absent on the ElevenLabs lane and older episodes. */
  segmentation: z
    .object({
      units: z.number(),
      minChars: z.number(),
      meanChars: z.number(),
      maxChars: z.number(),
      findings: z.array(z.string()),
    })
    .optional(),
})

const Chapter = z.object({ title: z.string(), startMs: z.number().optional() })

/** What the room reads back from `podcast.produce`'s output; everything else it returns is passed through as is. */
export const ProduceResult = z.looseObject({
  durationSeconds: z.number().nullable().optional(),
  chapters: z.array(z.object({ title: z.string(), startMs: z.number() })).optional(),
})

/** One episode of the run: the run's only one, or part k of a series. */
const Part = z.object({
  part: z.number(),
  title: z.string(),
  description: z.string(),
  chapters: z.array(Chapter),
  profile: Profile,
  produce: ProduceResult.nullable(),
})
export type PodcastPart = z.output<typeof Part>

export const PodcastOutput = z.object({
  /** `title` down to `profile`, and `produce`, are the first part's; `parts` lists every one. */
  parts: z.array(Part),
  title: z.string(),
  description: z.string(),
  /** With start times when the produce stage ran, else the chapter titles alone. */
  chapters: z.array(Chapter),
  profile: Profile,
  /**
   * Read from the journal's step records, never summed in memory: retries, failed attempts and resumed steps are in it.
   * A call without a price counts as unpriced; above 0, the matching USD is a lower bound.
   */
  cost: z.object({
    /** Every model call of the room (the research loop included). */
    scriptUsd: z.number(),
    scriptUnpriced: z.number(),
    /** The host `research` runs this episode started, found by their idempotency key. */
    researchUsd: z.number(),
    researchUnpriced: z.number(),
    researchRuns: z.number(),
    /** Research runs (or their steps) not ended when the cost was read: their spend is not all in yet. */
    researchPending: z.number(),
    /** The `podcast.produce` child. */
    produceUsd: z.number(),
    produceUnpriced: z.number(),
    totalUsd: z.number(),
    unpriced: z.number(),
    /** False: a lower bound (an unpriced call, or a research run not ended), never an exact figure. */
    complete: z.boolean(),
  }),
  /** `podcast.produce`'s output; null when no produce workflow is wired (the writers' room ran alone). */
  produce: ProduceResult.nullable(),
})
export type PodcastResult = z.output<typeof PodcastOutput>
