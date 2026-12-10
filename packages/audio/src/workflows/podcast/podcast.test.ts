import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineWorkflow } from '../../../../runtime/src/index.ts'
import { freshSchema, inspector, testRuntime, until } from '@agent-workflows/testing/pg'
import { type PodcastDeps, createPodcastWorkflow, PodcastInput } from './index.ts'
import { ProduceInput, type ProduceInputValue } from './produce-input.ts'
import { MAX_MINUTES, MIN_MINUTES } from './schema.ts'
import { postgresJournal } from './history.ts'
import { fakeBrain, fakeHistory, fakeResearch, fakeRoom, type Stage } from './testing.ts'

// The room as journaled steps on a real runtime (Postgres) with a fake model transport: the full pass, resume after a
// kill between segments, the best-effort fallbacks, the `podcast.produce` hand-off, and the request clamps.

const db = freshSchema('podcast')
const sql = inspector(db.schema)
const journal = postgresJournal(sql.pool, db.schema)

beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
})

afterAll(async () => {
  await sql.close()
  await db.drop()
})

const config = (overrides: NonNullable<PodcastDeps['config']> = {}): NonNullable<PodcastDeps['config']> => ({
  hosts: [
    { id: 'A', name: 'Jonas', voice: 'voice-a', speed: 0.94 },
    { id: 'B', name: 'Lena', voice: 'voice-b', speed: 1 },
  ],
  historyDepth: 8,
  researchMaxCalls: 0,
  agentic: true,
  maxUnitChars: 3000,
  concurrency: 3,
  voicePath: null,
  ...overrides,
})

/** A produce stand-in: records its input, answers a duration and chapter times. */
function stubProduce(seen: ProduceInputValue[], fail = false) {
  return defineWorkflow({
    id: 'podcast.produce',
    version: 'test',
    input: ProduceInput,
    output: z.looseObject({
      durationSeconds: z.number(),
      chapters: z.array(z.object({ title: z.string(), startMs: z.number() })),
    }),
    async run(_ctx, input) {
      seen.push(input)
      if (fail) throw new Error('synth exploded')
      return {
        durationSeconds: 321,
        chapters: input.script.segments.map((s, i) => ({ title: s.title, startMs: i * 1000 })),
        mp3: 'episode.mp3',
      }
    },
  })
}

const REQUEST = { source: 'Notizen über Wochenplanung.', brief: 'Kurz und klar.', minutes: 5 }

describe('podcast workflow', () => {
  test('the full room: research, editorial, follow-up, outline, segments, lint, review, revise, metadata, produce', async () => {
    const room = fakeRoom({ segments: 2, loadBearing: [{ question: 'What is OKR?', open_question: 'Open one' }] })
    const research = fakeResearch()
    const produced: ProduceInputValue[] = []
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory([
        { id: 'old-1', createdAt: '2026-10-01T00:00:00.000Z', title: 'Old', description: 'Earlier.', profile: null },
      ]),
      models: room,
      research,
      brain: fakeBrain({}),
      produce: stubProduce(produced),
      config: config(),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, REQUEST, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('done')
      const output = result.output as Record<string, unknown>

      // Every stage ran, in the room's order of steps.
      const steps = (await sql.steps(runId)).map((s) => s.step_id)
      for (const id of [
        'house',
        'source',
        'research',
        'history',
        'editorial',
        'outline',
        'segment:0',
        'segment:1',
        'lint',
        'review:dramaturge',
        'review:fact-editor',
        'revise:0',
        'metadata',
        'script',
        'produce',
      ]) {
        expect(steps).toContain(id)
      }
      // The reviewers noted segment 0 only: segment 1 has no revision step.
      expect(steps).not.toContain('revise:1')
      expect(room.count('review')).toBe(3)

      // The research loop (Messages wire) echoed the assistant turn unchanged, thinking block included, and answered
      // its tool use with a tool_result in the next user turn.
      const second = room.rounds.find((m) => m.some((x) => x.role === 'assistant'))
      expect(second?.[1]).toMatchObject({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'opaque provider state' },
          { type: 'tool_use', id: 'c1' },
        ],
      })
      expect(second?.[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1' }] })

      // The editor's load-bearing fact ran at standard depth and closed its open question.
      expect(research.queries).toEqual(['standard:What is OKR?'])
      // Keyed to this run and the fact's own step: a resume re-attaches to the same host run.
      expect(research.keys[0]?.startsWith(`podcast:${runId}:research:fact:0:`)).toBe(true)
      expect(steps).toContain('research:fact:0')
      expect(steps).not.toContain('research:fact:1')

      expect(output.title).toBe('Final title')
      expect(output.chapters).toEqual([
        { title: 'Chapter 1', startMs: 0 },
        { title: 'Chapter 2', startMs: 1000 },
      ])
      expect(output.profile).toMatchObject({ format: 'Gespräch', durationSeconds: 321, segmentCount: 2 })
      expect((output.profile as { agent?: { runs: number } }).agent?.runs).toBeGreaterThanOrEqual(3)
      // Cost is the journal's record: every call priced on its step; the fake research runs are not in the journal.
      expect(output.cost).toEqual({
        scriptUsd: Number((room.calls.length * 0.001).toFixed(6)),
        scriptUnpriced: 0,
        researchUsd: 0,
        researchUnpriced: 0,
        researchRuns: 0,
        researchPending: 0,
        produceUsd: 0,
        produceUnpriced: 0,
        totalUsd: Number((room.calls.length * 0.001).toFixed(6)),
        unpriced: 0,
        complete: true,
      })

      // What the produce child received: the locked script with chapter titles, hosts, metadata, request, profile.
      expect(produced).toHaveLength(1)
      const input = produced[0] as ProduceInputValue
      expect(input.episode.id).toBe(runId)
      expect(input.script.segments.map((s) => s.title)).toEqual(['Chapter 1', 'Chapter 2'])
      expect(input.script.segments[0]?.turns[2]?.text).toContain('revised')
      expect(input.hosts.map((h) => h.name)).toEqual(['Jonas', 'Lena'])
      expect(input.metadata).toMatchObject({
        title: 'Final title',
        coverPrompt: 'a desk at dawn',
        topics: ['planning', 'weeks', 'time'],
      })
      expect(input.request).toEqual({
        series: 'Brain Sonderausgabe',
        language: 'de',
        minutes: 5,
        publish: false,
        cover: true,
        brainNote: true,
      })

      // Every model call is priced on its step (the run record sums the steps).
      const priced = (await sql.steps(runId)).filter((s) => s.cost !== null)
      const total = priced.reduce((n, s) => n + Number(s.cost), 0)
      expect(total).toBeCloseTo(room.calls.length * 0.001, 6)
      expect((await sql.step(runId, 'segment:0'))?.unpriced_calls ?? 0).toBe(0)
    } finally {
      await rt.close()
    }
  })

  test('a pinned length the writers fall short of is lengthened once, and the profile says why it is still short', async () => {
    const room = fakeRoom({ segments: 2 })
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, pinMinutes: true, research: false }, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('done')
      const steps = (await sql.steps(runId)).map((s) => s.step_id)
      expect(steps).toContain('extend:0')
      expect(steps).toContain('extend:1')
      expect(room.systems.filter((s) => s.includes('This revision LENGTHENS the segment'))).toHaveLength(2)
      const { profile } = result.output as { profile: { lengthReason?: string } }
      expect(profile.lengthReason).toContain('Pinned at 5 minutes (about 725 words)')
      expect(profile.lengthReason).toContain('too few to fill that length')
    } finally {
      await rt.close()
    }
  })

  test('a series: one editorial pass and outline, three scripts and three produced episodes', async () => {
    const room = fakeRoom({ segments: 2 })
    const produced: ProduceInputValue[] = []
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      produce: stubProduce(produced),
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, research: false, parts: 3 }, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('done')

      expect(room.count('editorial')).toBe(1)
      expect(room.count('outline')).toBe(1)
      const steps = (await sql.steps(runId)).map((s) => s.step_id)
      for (const id of ['outline:series', 'p1:script', 'p2:script', 'p3:script', 'p3:segment:1', 'p3:produce']) {
        expect(steps).toContain(id)
      }

      expect(produced.map((p) => p.episode.id)).toEqual([runId, `${runId}-p2`, `${runId}-p3`])
      expect(produced.map((p) => p.part)).toEqual([1, 2, 3].map((number) => ({ number, total: 3 })))
      expect(produced.map((p) => p.metadata.title)).toEqual([1, 2, 3].map((n) => `Teil ${n}/3: Final title`))
      expect(new Set(produced.map((p) => p.request.series)).size).toBe(1)
      for (const [i, input] of produced.entries()) {
        const spoken = input.script.segments.flatMap((s) => s.turns.map((turn) => turn.text)).join(' ')
        expect(spoken).toContain(`of part ${i + 1}`)
      }

      // Part 2's writers know what part 1 told and how it ended; only the last part keeps the research's close.
      const second = room.systems.find((s) => s.includes('ONE SEGMENT (1 of 2)') && s.includes('PART 2 OF 3')) ?? ''
      expect(second).toContain('A short pick-up of part 1')
      expect(second).toContain('Fact of part 1')
      expect(second).toContain('How part 1 ended')
      const closing = room.systems.find((s) => s.includes('ONE SEGMENT (2 of 2)') && s.includes('PART 2 OF 3')) ?? ''
      expect(closing).toContain('Hand over to part 3 ("Outline title 3")')

      // A fact two parts claimed stays with the first.
      const outlines = (await sql.step(runId, 'outline:series'))?.output as {
        segments: { keyFacts: string[] }[]
      }[]
      expect(
        outlines.flatMap((o) => o.segments.flatMap((s) => s.keyFacts)).filter((f) => f === 'A shared fact'),
      ).toEqual(['A shared fact'])

      const output = result.output as { title: string; parts: { part: number; title: string }[] }
      expect(output.title).toBe('Teil 1/3: Final title')
      expect(output.parts.map((p) => p.part)).toEqual([1, 2, 3])
    } finally {
      await rt.close()
    }
  })

  test('resume after a kill between segments re-runs no finished segment', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    const room = fakeRoom({
      segments: 4,
      // Segment 2 (third of the first window of three) is held on its first call only.
      hold: (stage, index) => {
        if (stage !== 'segment' || index !== 2 || held) return undefined
        held = true
        return gate
      },
    })
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      config: config({ agentic: false }),
    })
    const first = testRuntime({ schema: db.schema, workflows: [podcast] })
    await first.open()
    const { runId } = await first.start(podcast, { ...REQUEST, research: false }, { purpose: 'build' })
    await until(
      async () => (await sql.step(runId, 'segment:1'))?.status === 'done' && held,
      'segments 0 and 1 done, 2 held',
    )
    expect((await sql.step(runId, 'segment:0'))?.status).toBe('done')
    await first.close() // a deploy mid-run: the row stays running
    expect((await sql.run(runId))?.status).toBe('running')
    release()
    // The deploy brought `parts`: the stored input of a run started before it has none.
    await sql.pool.query(`update "${db.schema}".runs set input = input - 'parts' where id = $1`, [runId])

    const second = testRuntime({ schema: db.schema, workflows: [podcast] })
    await second.open()
    try {
      const result = await second.wait(runId)
      expect(result.status).toBe('done')
      // Finished segments were replayed from the journal; the interrupted one ran again; the rest once.
      expect(room.count('segment', 0)).toBe(1)
      expect(room.count('segment', 1)).toBe(1)
      expect(room.count('segment', 2)).toBe(2)
      expect(room.count('segment', 3)).toBe(1)
      expect(room.count('outline')).toBe(1)
      expect(room.count('editorial')).toBe(1)
      for (const id of ['segment:0', 'segment:1', 'outline', 'editorial']) {
        expect(await sql.step(runId, id)).toMatchObject({ status: 'done', attempts: 1 })
      }
      expect((result.output as { produce: unknown }).produce).toBeNull()
      // The output's cost is what the journal recorded, the resumed run's steps included.
      const recorded = (await sql.steps(runId)).reduce((n, s) => n + Number(s.cost ?? 0), 0)
      expect((result.output as { cost: { scriptUsd: number } }).cost.scriptUsd).toBeCloseTo(recorded, 6)
    } finally {
      await second.close()
    }
  })

  test('resume after a kill re-runs no finished research: the research step and each fact step replay', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    const room = fakeRoom({
      loadBearing: [
        { question: 'Fact one?', open_question: 'Open one' },
        { question: 'Fact two?', open_question: '' },
      ],
      hold: (stage) => {
        if (stage !== 'outline' || held) return undefined
        held = true
        return gate
      },
    })
    const research = fakeResearch()
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      research,
      config: config({ agentic: false }),
    })
    const first = testRuntime({ schema: db.schema, workflows: [podcast] })
    await first.open()
    const { runId } = await first.start(podcast, REQUEST, { purpose: 'build' })
    await until(() => held, 'the outline call to start')
    await first.close()
    release()
    const second = testRuntime({ schema: db.schema, workflows: [podcast] })
    await second.open()
    try {
      expect((await second.wait(runId)).status).toBe('done')
      expect(room.count('research')).toBe(2) // the loop's two rounds, once
      expect([...research.queries].sort()).toEqual(['standard:Fact one?', 'standard:Fact two?'])
      expect(room.count('outline')).toBe(2)
    } finally {
      await second.close()
    }
  })

  test('best-effort stages fall back: research, editorial, reviewers and metadata failing still yield an episode', async () => {
    const fail: Partial<Record<Stage, boolean>> = { research: true, editorial: true, review: true, metadata: true }
    const room = fakeRoom({ segments: 3, fail })
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, minutes: 12 }, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('done')
      const output = result.output as { title: string; chapters: { title: string }[]; profile: Record<string, unknown> }
      // The default brief: requested minutes, the neutral format, planSegmentCount(12) = 3 segments.
      expect(output.profile).toMatchObject({ format: 'Gespräch', minutes: 12, toolCalls: 0, segmentCount: 3 })
      // Metadata failed: the outline's drafts and working titles stand.
      expect(output.title).toBe('Outline title')
      expect(output.chapters.map((c) => c.title)).toEqual(['Working title 1', 'Working title 2', 'Working title 3'])
      // A failed reviewer is skipped, never fatal (a transport failure is not re-asked; only an unparseable answer is).
      expect(room.count('review')).toBe(3)
      expect((await sql.step(runId, 'review:dramaturge'))?.output).toBeNull()
    } finally {
      await rt.close()
    }
  })

  test('a required stage failing is fatal: the outline', async () => {
    const room = fakeRoom({ fail: { outline: true } })
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, research: false }, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('failed')
      expect(room.count('segment')).toBe(0)
    } finally {
      await rt.close()
    }
  })

  test('a failed produce child fails the run after the script is journaled', async () => {
    const produced: ProduceInputValue[] = []
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: fakeRoom(),
      produce: stubProduce(produced, true),
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, research: false }, { purpose: 'build' })
      const result = await rt.wait(runId)
      expect(result.status).toBe('failed')
      expect(produced).toHaveLength(1)
      expect((await sql.step(runId, 'script'))?.status).toBe('done')
    } finally {
      await rt.close()
    }
  })

  test('a run that failed in produce is continued to done without a script or metadata call', async () => {
    const produced: ProduceInputValue[] = []
    const room = fakeRoom({ segments: 2 })
    const deps = { journal, history: fakeHistory(), models: room, config: config({ agentic: false }) }
    const broken = createPodcastWorkflow({ ...deps, produce: stubProduce(produced, true) })
    const first = testRuntime({ schema: db.schema, workflows: [broken] })
    await first.open()
    const { runId } = await first.start(broken, { ...REQUEST, research: false }, { purpose: 'prod' })
    expect((await first.wait(runId)).status).toBe('failed')
    await first.close()
    const paid = room.calls.length

    // The fix deploys; the same run is continued.
    const fixed = createPodcastWorkflow({ ...deps, produce: stubProduce(produced) })
    const rt = testRuntime({ schema: db.schema, workflows: [fixed] })
    await rt.open()
    try {
      const next = await rt.retry(runId)
      expect(next.runId).not.toBe(runId)
      const result = await rt.wait(next.runId)
      expect(result.status).toBe('done')
      expect(room.calls).toHaveLength(paid)
      expect(result.output).toMatchObject({ title: 'Final title', cost: { scriptUsd: 0, complete: true } })
      // The same script and metadata, under the same episode id: stored audio and an upload are found again.
      expect(produced[1]).toEqual(produced[0] as ProduceInputValue)
      expect(produced[1]?.episode.id).toBe(runId)
    } finally {
      await rt.close()
    }
  })

  test('a run stopped at metadata is continued: only metadata is asked again', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    const room = fakeRoom({
      segments: 2,
      hold: (stage) => {
        if (stage !== 'metadata' || held) return undefined
        held = true
        return gate
      },
    })
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(podcast, { ...REQUEST, research: false }, { purpose: 'build' })
      await until(() => held, 'the metadata call to start')
      await rt.cancel(runId)
      expect((await rt.wait(runId)).status).toBe('cancelled')
      release()
      const paid = room.calls.length
      const result = await rt.wait((await rt.retry(runId)).runId)
      expect(result.status).toBe('done')
      expect(room.calls).toHaveLength(paid + 1)
      expect(room.count('metadata')).toBe(2)
    } finally {
      await rt.close()
    }
  })

  test('sourcePaths are read through the source reader and appended to the source', async () => {
    const room = fakeRoom()
    const podcast = createPodcastWorkflow({
      journal,
      history: fakeHistory(),
      models: room,
      sources: {
        read: async (path) => {
          if (path === 'Inbox/Plan.md') return 'Der Plan.'
          throw new Error(`"${path}": not found`)
        },
      },
      config: config({ agentic: false }),
    })
    const rt = testRuntime({ schema: db.schema, workflows: [podcast] })
    await rt.open()
    try {
      const { runId } = await rt.start(
        podcast,
        { sourcePaths: ['Inbox/Plan.md'], research: false },
        { purpose: 'build' },
      )
      expect((await rt.wait(runId)).status).toBe('done')
      expect((await sql.step(runId, 'source'))?.output).toBe('\n\n## Inbox/Plan.md\nDer Plan.')

      const missing = await rt.start(podcast, { sourcePaths: ['Areas/Nope.md'], research: false }, { purpose: 'build' })
      const failed = await rt.wait(missing.runId)
      expect(failed.status).toBe('failed')
      expect(failed.error?.message).toContain('Areas/Nope.md')
    } finally {
      await rt.close()
    }
  })
})

describe('podcast input', () => {
  test('takes 90 minutes as asked, and 1 to 6 parts', () => {
    expect(PodcastInput.parse({ source: 'two words', minutes: 90 })).toMatchObject({ minutes: 90, parts: 1 })
    expect(MAX_MINUTES).toBe(120)
    expect(PodcastInput.parse({ source: 'two words', parts: 6 }).parts).toBe(6)
    for (const parts of [0, 7, 1.5]) expect(PodcastInput.safeParse({ source: 'two words', parts }).success).toBe(false)
  })

  test('clamps minutes, defaults the flags and the series, as legacy did', () => {
    const parsed = PodcastInput.parse({ source: 'Ein kurzer Text.', minutes: 500, series: '  ' })
    expect(parsed).toMatchObject({
      minutes: MAX_MINUTES,
      series: 'Brain Sonderausgabe',
      language: 'de',
      publish: false,
      cover: true,
      research: true,
      pinMinutes: false,
      brainNote: true,
      sourcePaths: [],
    })
    expect(PodcastInput.parse({ source: 'Ein kurzer Text.', minutes: 1 }).minutes).toBe(MIN_MINUTES)
    expect(PodcastInput.parse({ source: 'Ein kurzer Text.' }).minutes).toBe(20)
  })

  test('refuses what legacy refused: no source, more than 20 paths, a blank path, an unknown language, a long source', () => {
    expect(PodcastInput.safeParse({ source: '  ' }).success).toBe(false)
    expect(PodcastInput.safeParse({ sourcePaths: Array.from({ length: 21 }, (_, i) => `a/${i}.md`) }).success).toBe(
      false,
    )
    expect(PodcastInput.safeParse({ sourcePaths: [' '] }).success).toBe(false)
    expect(PodcastInput.safeParse({ source: 'Ein kurzer Text.', language: 'fr' }).success).toBe(false)
    expect(PodcastInput.safeParse({ source: 'x '.repeat(100_001) }).success).toBe(false)
    expect(PodcastInput.safeParse({ source: 'Ein kurzer Text.', unknown: 1 }).success).toBe(false)
    expect(PodcastInput.safeParse({ sourcePaths: ['Areas/a.md'] }).success).toBe(true)
  })

  test('refuses a one-word source with no notes named, so a stray subcommand word starts no run', () => {
    expect(PodcastInput.safeParse({ source: 'list' }).success).toBe(false)
    expect(PodcastInput.safeParse({ source: 'list', sourcePaths: ['Areas/a.md'] }).success).toBe(true)
    expect(PodcastInput.safeParse({ source: 'Notizen zum Kompost' }).success).toBe(true)
  })
})
