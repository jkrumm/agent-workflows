import { afterAll, beforeAll, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineWorkflow } from '@agent-workflows/runtime'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'
import { postgresJournal } from '../podcast/history.ts'
import { createPodcastWorkflow } from '../podcast/index.ts'
import { ProduceInput } from '../podcast/produce-input.ts'
import { fakeHistory, fakeRoom } from '../podcast/testing.ts'

// The ntfy failure notice for a failed episode (title "Podcast fehlgeschlagen", the message as body, no id), posted once
// at the root when production fails; none without the ntfy env.

const db = freshSchema('notice')
const sql = inspector(db.schema)
const journal = postgresJournal(sql.pool, db.schema)
const NOTIFY = { url: 'https://ntfy.example.com', token: 'test-token' }

beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
})

afterAll(async () => {
  await sql.close()
  await db.drop()
})

const failingProduce = defineWorkflow({
  id: 'podcast.produce',
  version: 'test',
  input: ProduceInput,
  output: z.looseObject({}),
  async run() {
    throw new Error('synth exploded')
  },
})

const config = {
  hosts: [
    { id: 'A' as const, name: 'Jonas', voice: 'voice-a', speed: 0.94 },
    { id: 'B' as const, name: 'Lena', voice: 'voice-b', speed: 1 },
  ] as [
    { id: 'A'; name: string; voice: string; speed: number },
    { id: 'B'; name: string; voice: string; speed: number },
  ],
  agentic: false,
  voicePath: null,
}

test('a failed episode posts the failure notice once; without the ntfy env nothing is sent', async () => {
  const posts: { url: string; title: string | null; body: string }[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(url), title: new Headers(init?.headers).get('title'), body: String(init?.body) })
    return Response.json({ ok: true })
  }) as unknown as typeof fetch
  const notified = createPodcastWorkflow({
    journal,
    history: fakeHistory(),
    models: fakeRoom(),
    produce: failingProduce,
    config,
    notify: { config: NOTIFY, fetch: fetchImpl },
  })
  const rt = testRuntime({ schema: db.schema, workflows: [notified] })
  await rt.open()
  try {
    const { runId } = await rt.start(
      notified,
      { source: 'Notizen zum Kompost im Balkonkasten.', research: false },
      { purpose: 'build' },
    )
    expect((await rt.wait(runId)).status).toBe('failed')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.url).toBe('https://ntfy.example.com/updates')
    expect(posts[0]?.title).toBe('Podcast fehlgeschlagen')
    expect(posts[0]?.body).toContain('podcast.produce failed')
    expect(posts[0]?.body).not.toContain(runId)
  } finally {
    await rt.close()
  }

  const silent = createPodcastWorkflow({
    journal,
    history: fakeHistory(),
    models: fakeRoom(),
    produce: failingProduce,
    config,
    notify: { config: null, fetch: fetchImpl },
  })
  const quiet = testRuntime({ schema: db.schema, workflows: [silent] })
  await quiet.open()
  try {
    const { runId } = await quiet.start(
      silent,
      { source: 'Notizen zum Kompost im Balkonkasten.', research: false },
      { purpose: 'build' },
    )
    expect((await quiet.wait(runId)).status).toBe('failed')
    expect(posts).toHaveLength(1)
  } finally {
    await quiet.close()
  }
}, 60_000)

test('a failed eval episode posts nothing; the same failure under another purpose posts', async () => {
  const posts: string[] = []
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    posts.push(String(init?.body))
    return Response.json({ ok: true })
  }) as unknown as typeof fetch
  const workflow = createPodcastWorkflow({
    journal,
    history: fakeHistory(),
    models: fakeRoom(),
    produce: failingProduce,
    config,
    notify: { config: NOTIFY, fetch: fetchImpl },
  })
  const rt = testRuntime({ schema: db.schema, workflows: [workflow] })
  await rt.open()
  try {
    const input = { source: 'Notizen zum Kompost im Balkonkasten.', research: false }
    const evalRun = await rt.start(workflow, input, { purpose: 'eval' })
    expect((await rt.wait(evalRun.runId)).status).toBe('failed')
    expect(posts).toHaveLength(0)
    const prod = await rt.start(workflow, input, { purpose: 'prod' })
    expect((await rt.wait(prod.runId)).status).toBe('failed')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toContain('podcast.produce failed')
  } finally {
    await rt.close()
  }
}, 60_000)

test('when the purpose cannot be learned no failure notice is posted (unknown is not prod)', async () => {
  const posts: string[] = []
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    posts.push(String(init?.body))
    return Response.json({ ok: true })
  }) as unknown as typeof fetch
  const workflow = createPodcastWorkflow({
    journal,
    history: fakeHistory(),
    models: fakeRoom(),
    produce: failingProduce,
    config,
    notify: { config: NOTIFY, fetch: fetchImpl },
  })
  const rt = testRuntime({
    schema: db.schema,
    workflows: [workflow],
    middleware: [
      {
        name: 'purpose-down',
        stepPre: ({ stepId }) => {
          if (stepId === 'purpose') throw new Error('purpose unavailable')
        },
      },
    ],
  })
  await rt.open()
  try {
    const { runId } = await rt.start(
      workflow,
      { source: 'Notizen zum Kompost im Balkonkasten.', research: false },
      { purpose: 'prod' },
    )
    const end = await rt.wait(runId)
    expect(end.status).toBe('failed')
    expect(end.error?.message).toContain('purpose unavailable')
    expect(posts).toHaveLength(0)
  } finally {
    await rt.close()
  }
}, 60_000)
