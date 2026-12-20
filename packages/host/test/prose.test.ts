import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { defineWorkflow } from '@agent-workflows/runtime'
import { freshSchema, testRuntime } from '@agent-workflows/testing/pg'
import { z } from 'zod'
import { workflowOperation } from '../src/operations.ts'
import { keepGate } from '../src/workflows/prose/gate.ts'
import { createProseWorkflows } from '../src/workflows/prose/index.ts'
import { wordsOutsideExamples } from '../src/workflows/prose/lint.ts'
import { startTestHost, type TestHost } from './support.ts'

const DRAFT = [
  '# Release notes',
  '',
  'We leverage the new cache. See https://example.com/docs/cache for details.',
  '',
  '```ts',
  'const x = 1',
  '```',
  '',
  'The cache is faster.',
].join('\n')

const gate = createProseWorkflows()[0]!.workflow

const db = freshSchema('prose')
afterAll(() => db.drop())
async function run(workflow: typeof gate, input: Record<string, unknown>) {
  const rt = testRuntime({ schema: db.schema, workflows: [workflow] })
  await rt.open()
  try {
    const { runId } = await rt.start(workflow, input, { purpose: 'build' })
    return await rt.wait(runId)
  } finally {
    await rt.close()
  }
}

describe('prose-gate (keep decision, no model)', () => {
  const REWRITE = [
    '# Release notes',
    '',
    'The new cache is faster. Details: https://example.com/docs/cache',
    '',
    '```ts',
    'const x = 1',
    '```',
  ].join('\n')

  test('a faithful rewrite is kept; the lint tallies are before and after', () => {
    const verdict = keepGate({ original: DRAFT, rewrite: REWRITE, language: 'auto' })
    expect(verdict.kept).toBe('rewrite')
    expect(verdict.text).toBe(REWRITE)
    expect(verdict.reason).toBeUndefined()
    expect(verdict.before.map((f) => f.rule)).toContain('banned-leverage')
    expect(verdict.after.map((f) => f.rule)).not.toContain('banned-leverage')
  })

  test.each([
    ['a lost URL', REWRITE.replace('https://example.com/docs/cache', 'the docs'), 'rewrite lost'],
    ['a lost fenced block', REWRITE.replace(/```ts[\s\S]*```/, ''), 'rewrite lost'],
    ['an added fence', `${REWRITE}\n\n\`\`\`sh\nrm -rf x\n\`\`\``, 'rewrite added'],
    ['an added URL', `${REWRITE}\nAlso https://example.org/new`, 'rewrite added'],
    ['an open fence', `${REWRITE}\n\n\`\`\`ts\nunclosed`, 'rewrite left a code fence open'],
    [
      'a worsened lint rule',
      `${REWRITE.replace('Details: ', '')}\nWe leverage it. We leverage it again.`,
      'rewrite has more lint findings',
    ],
    ['a format switch', '<h1>Release notes</h1><p>The new cache is faster. https://example.com/docs/cache</p>', ''],
  ])('%s keeps the original', (_name, rewrite, reason) => {
    const verdict = keepGate({ original: DRAFT, rewrite, language: 'auto' })
    expect(verdict.kept).toBe('original')
    expect(verdict.reason).toContain(reason)
  })

  test('a longer rewrite keeps the original; an equal one passes', () => {
    const longer = keepGate({ original: 'One two three.', rewrite: 'One two three four five.', language: 'en' })
    expect(longer).toMatchObject({ kept: 'original', text: 'One two three.', dropped: [] })
    expect(longer.reason).toBe('rewrite is longer than the draft (5 words against 3)')
    expect(keepGate({ original: 'One two three.', rewrite: 'Four five six.', language: 'en' }).kept).toBe('rewrite')
  })

  test('list and table markup is no word; a caller with its own band can switch the rule off', () => {
    expect(wordsOutsideExamples('- A\n- B\n| C | D |\n|-|-|')).toBe(4)
    const longer = { original: 'One two three.', rewrite: 'One two three four five.', language: 'en' as const }
    expect(keepGate({ ...longer, lengthRule: false }).kept).toBe('rewrite')
  })

  test('fenced code and > lines are not counted', () => {
    const example = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ')
    const original = 'Short text here.'
    const fenced = `Short text.\n\n\`\`\`txt\n${example}\n\`\`\``
    const draft = `${original}\n\n\`\`\`txt\n${example}\n\`\`\``
    expect(keepGate({ original: draft, rewrite: fenced, language: 'en' }).kept).toBe('rewrite')
    const quoted = keepGate({ original: 'Short text here.', rewrite: `Short text.\n> ${example}`, language: 'en' })
    expect(quoted).toMatchObject({ kept: 'rewrite' })
    expect(wordsOutsideExamples(fenced)).toBe(2)
  })

  test('the dropped list is split off, kept with a kept rewrite and reported', () => {
    const answer = `${REWRITE}\n\n---\nDropped:\n- the cache history`
    const verdict = keepGate({ original: DRAFT, rewrite: answer, language: 'auto' })
    expect(verdict).toMatchObject({ kept: 'rewrite', text: REWRITE, dropped: ['the cache history'], needs: [] })
  })

  test('a [NEED: …] marker is reported in needs, never refused', () => {
    const verdict = keepGate({
      original: 'The cache is fast and good enough for most of our users today.',
      rewrite: 'The cache is [NEED: the speedup in ms].',
      language: 'en',
    })
    expect(verdict).toMatchObject({ kept: 'rewrite', needs: ['[NEED: the speedup in ms]'], dropped: [] })
  })

  test('an empty rewrite keeps the original', () => {
    expect(keepGate({ original: DRAFT, rewrite: '  \n ', language: 'auto' })).toMatchObject({
      kept: 'original',
      reason: 'rewrite is empty',
    })
  })

  test('the verdict carries the judged text: the trimmed rewrite when kept, the original as given when not', () => {
    const kept = keepGate({ original: DRAFT, rewrite: `\n  ${REWRITE}  \n\n`, language: 'auto' })
    expect(kept).toMatchObject({ kept: 'rewrite', text: REWRITE })
    const original = `${DRAFT}\n\n`
    const refused = keepGate({ original, rewrite: 'The docs.', language: 'auto' })
    expect(refused).toMatchObject({ kept: 'original', text: original })
  })

  test('a whitespace-only original or text is refused; the gate takes no medium', async () => {
    for (const [workflow, input] of [
      [gate, { original: '  \n', rewrite: 'x' }],
      [gate, { original: DRAFT, rewrite: 'x', medium: 'article' }],
    ] as const) {
      const rt = testRuntime({ schema: db.schema, workflows: [workflow] })
      await rt.open()
      try {
        const error = await rt.start(workflow, input, { purpose: 'build' }).then(
          () => undefined,
          (e: unknown) => e,
        )
        expect(error).toBeInstanceOf(Error)
      } finally {
        await rt.close()
      }
    }
  })

  test('an empty rewrite is valid input and keeps the original, as a workflow too', async () => {
    const result = await run(gate, { original: DRAFT, rewrite: '' })
    expect(result.status).toBe('done')
    expect(result.output).toMatchObject({ kept: 'original', reason: 'rewrite is empty' })
  })

  test('a new text (no original) is kept with lint only: before equals after, a banned word is reported', () => {
    const verdict = keepGate({ rewrite: '  We leverage the new cache.  ', language: 'en' })
    expect(verdict).toMatchObject({ kept: 'rewrite', text: 'We leverage the new cache.', dropped: [] })
    expect(verdict.reason).toBeUndefined()
    expect(verdict.before.map((f) => f.rule)).toContain('banned-leverage')
    expect(verdict.after).toEqual(verdict.before)
  })

  test('a new text reports its [NEED: …] markers and its dropped list', () => {
    const verdict = keepGate({
      rewrite: 'We use the new cache. [NEED: the cache size]\n\n---\nDropped:\n- the old docs',
      language: 'en',
    })
    expect(verdict).toMatchObject({ kept: 'rewrite', needs: ['[NEED: the cache size]'], dropped: ['the old docs'] })
  })

  test('a new text in German is detected from the rewrite', () => {
    const verdict = keepGate({
      rewrite: 'Der neue Cache ist schneller, und die Anfragen laufen jetzt über das Netz.',
      language: 'auto',
    })
    expect(verdict).toMatchObject({ kept: 'rewrite', language: 'de' })
  })

  test('a new text that leaves a code fence open throws, so lint never misses the rest of it', () => {
    expect(() => keepGate({ rewrite: 'We ship it.\n```ts\nWe leverage the cache.', language: 'en' })).toThrow(
      'rewrite left a code fence open',
    )
  })

  test('a new text whose rewrite is only a dropped list throws; a blank new rewrite is refused at admission', async () => {
    expect(() => keepGate({ rewrite: '---\nDropped:\n- the old docs', language: 'en' })).toThrow('rewrite is empty')
    const rt = testRuntime({ schema: db.schema, workflows: [gate] })
    await rt.open()
    try {
      const error = await rt.start(gate, { rewrite: '  \n' }, { purpose: 'build' }).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(Error)
    } finally {
      await rt.close()
    }
  })

  test('as a workflow: a recorded run at cost 0', async () => {
    const result = await run(gate, { original: DRAFT, rewrite: REWRITE })
    expect(result.status).toBe('done')
    expect(result.output).toMatchObject({ kept: 'rewrite', language: 'en', format: 'markdown' })
  })
})

describe('workflow ids', () => {
  const entry = (id: string) =>
    workflowOperation(
      {
        workflow: defineWorkflow({
          id,
          version: 'v1',
          input: z.object({}),
          output: z.object({}),
          run: async () => ({}),
        }),
      },
      {} as never,
    )

  test('a hyphen only between alphanumerics and before a letter', () => {
    expect(entry('prose-gate').cli.command).toEqual(['prose-gate'])
    expect(entry('a.b-c').cli.command).toEqual(['a', 'b-c'])
    for (const id of ['prose-', '-prose', 'prose--gate', 'prose-1', 'a.-b', 'a-.b', 'Prose-gate', 'prose_gate', 'a..b'])
      expect(() => entry(id), id).toThrow(/dotted lowercase/)
  })
})

describe('the host surface', () => {
  let t: TestHost
  beforeAll(async () => {
    t = await startTestHost({ prefix: 'prose', extra: createProseWorkflows() })
  })
  afterAll(async () => {
    await t.close()
  })

  test('the only prose command is the gate', async () => {
    const doc = (await t.host.openapi()) as {
      paths: Record<string, Record<string, { 'x-cli': { command: string[] } }>>
    }
    const commands = Object.values(doc.paths).flatMap((item) =>
      Object.values(item).map((op) => op['x-cli'].command.join(' ')),
    )
    expect(commands.filter((c) => c.startsWith('prose'))).toEqual(['prose-gate'])
    // The route's operation id and the uniqueness check's are one helper: the spec says what the check compares.
    const route = doc.paths['/workflows/prose-gate']?.post as unknown as { operationId: string } | undefined
    expect(route?.operationId).toBe('proseGate')
  })

  test('a new text (no original) answers over HTTP with kept: rewrite', async () => {
    const { status, body } = await t.json(
      await t.call('/workflows/prose-gate', {
        body: { rewrite: DRAFT },
        headers: { prefer: 'wait=20' },
      }),
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ workflowId: 'prose-gate', status: 'done', output: { kept: 'rewrite' } })
  })

  test('the gate answers over HTTP, an empty rewrite included', async () => {
    const { status, body } = await t.json(
      await t.call('/workflows/prose-gate', {
        body: { original: DRAFT, rewrite: DRAFT },
        headers: { prefer: 'wait=20' },
      }),
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ workflowId: 'prose-gate', status: 'done', output: { kept: 'rewrite' } })
    const empty = await t.json(
      await t.call('/workflows/prose-gate', {
        body: { original: DRAFT, rewrite: '' },
        headers: { prefer: 'wait=20' },
      }),
    )
    expect(empty.body).toMatchObject({ status: 'done', output: { kept: 'original', reason: 'rewrite is empty' } })
  })
})
