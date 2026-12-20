import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CapabilityError, createCapabilities, createRegistry } from '@agent-workflows/capabilities'
import { fakeTransports } from '@agent-workflows/testing/transports'
import { wordsOutsideExamples } from '../src/workflows/prose/lint.ts'
import { createProsePolish } from '../src/workflows/prose-polish/index.ts'
import { ProsePolishOutput } from '../src/workflows/prose-polish/schema.ts'
import { freshSchema, testRuntime } from '@agent-workflows/testing/pg'
import { rejection } from './support.ts'

const dir = mkdtempSync(join(tmpdir(), 'agw-prose-polish-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const VOICE = join(dir, 'voice.md')
writeFileSync(VOICE, 'SECRET-VOICE-RULES: write plainly.')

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
// Same facts, no banned word.
const REWRITE = DRAFT.replace('We leverage the new cache.', 'We use the new cache.')
const SHEET = 'POINT: the new cache is faster.\nSTRUCTURE: Release notes\nFACTS:\n- The cache is faster.'
const DRAINED = () =>
  new CapabilityError('UPSTREAM_ERROR', 'anthropic provider balance exhausted (402): payment required', { status: 402 })

type Script = NonNullable<Parameters<typeof fakeTransports>[0]>
type Reply = NonNullable<Script['anthropic']>[number]

/** Both calls of `prose.write` are on the Messages wire: the sheet first, then the writer. */
function setup(
  script: { sheet?: Reply; writer?: Reply } = {},
  env: Record<string, string> = { AGW_VOICE_PATH: VOICE },
) {
  const transports = fakeTransports({
    anthropic: [script.sheet ?? { text: SHEET, cost: 0.002 }, script.writer ?? { text: REWRITE, cost: 0.05 }],
  })
  const registry = createRegistry(createCapabilities({ transports, env }))
  const { workflow } = createProsePolish({ registry, env })
  return { transports, registry, workflow }
}

const db = freshSchema('prose_polish')
afterAll(() => db.drop())
async function run(workflow: ReturnType<typeof setup>['workflow'], input: Record<string, unknown>) {
  const rt = testRuntime({ schema: db.schema, workflows: [workflow] })
  await rt.open()
  try {
    const { runId } = await rt.start(workflow, input, { purpose: 'build' })
    return await rt.wait(runId)
  } finally {
    await rt.close()
  }
}

describe('prose-polish', () => {
  test('lint, sheet, write and the gate: the rewrite is kept, with the sheet, the model and the summed cost', async () => {
    const w = setup()
    const result = await run(w.workflow, { text: DRAFT, medium: 'article' })
    expect(result.status).toBe('done')
    const out = ProsePolishOutput.parse(result.output)
    expect(out.kept).toBe('rewrite')
    expect(out.text).toBe(REWRITE)
    expect(out.reason).toBeUndefined()
    expect(out.language).toBe('en')
    expect(out.format).toBe('markdown')
    expect(out.mediumNote).toBe('Narrative paragraphs; the h-level sections are kept.')
    expect(out.lint.before).toBe(1)
    expect(out.lint.after).toBe(0)
    expect(out.lint.findings).toEqual([])
    expect(out.needs).toEqual([])
    expect(out.sheet).toBe(SHEET)
    expect(out.models.writer).toBeTruthy()
    expect(out.cost).toBeCloseTo(0.052, 6)
    expect(w.transports.chatCalls.map((c) => c.wire)).toEqual(['anthropic', 'anthropic'])
  })

  test('the writer is told the draft’s words outside examples', async () => {
    const w = setup()
    const sent: unknown[] = []
    const { workflow } = createProsePolish({
      env: { AGW_VOICE_PATH: VOICE },
      registry: {
        call: (id, input, options) => {
          sent.push(input)
          return w.registry.call(id, input, options)
        },
      },
    })
    await run(workflow, { text: DRAFT, medium: 'article' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ words: wordsOutsideExamples(DRAFT), register: 'peer-technical' })
  })

  test('a rewrite longer than the draft keeps the original byte for byte, with the gate’s reason and lint', async () => {
    const w = setup({ writer: { text: `${REWRITE}\n\nAnd here are several more words.`, cost: 0.05 } })
    const out = ProsePolishOutput.parse((await run(w.workflow, { text: DRAFT, medium: 'article' })).output)
    expect(out.kept).toBe('original')
    expect(out.text).toBe(DRAFT)
    expect(out.reason).toContain('rewrite is longer than the draft')
    expect(out.lint.after).toBe(out.lint.before)
    expect(out.lint.findings.map((f) => f.rule)).toContain('banned-leverage')
    // The writer was paid for regardless.
    expect(out.cost).toBeCloseTo(0.052, 6)
  })

  test('a rewrite that asks for a missing fact keeps the original: nobody is there to fill the marker', async () => {
    const marked = REWRITE.replace('The cache is faster.', '[NEED: how much] faster.')
    const w = setup({ writer: { text: marked, cost: 0.05 } })
    const out = ProsePolishOutput.parse((await run(w.workflow, { text: DRAFT, medium: 'article' })).output)
    expect(out.kept).toBe('original')
    expect(out.text).toBe(DRAFT)
    expect(out.reason).toBe('the rewrite needs a fact the draft lacks: [NEED: how much]')
    expect(out.needs).toEqual(['[NEED: how much]'])
  })

  test.each([
    ['empty text', { text: '' }, 'writer returned empty text'],
    ['a truncated answer', { text: 'half a sent', stop: 'length' as const }, 'writer failed: the answer stops mid-way'],
  ])('%s from the writer keeps the original with the writer’s reason', async (_name, reply, reason) => {
    const w = setup({ writer: { ...reply, cost: 0.01 } })
    const result = await run(w.workflow, { text: DRAFT, medium: 'article' })
    expect(result.status).toBe('done')
    const out = ProsePolishOutput.parse(result.output)
    expect(out.kept).toBe('original')
    expect(out.text).toBe(DRAFT)
    expect(out.reason).toBe(reason)
  })

  test('a drained credit keeps the original with the failure and does not fail the run', async () => {
    const w = setup({ sheet: DRAINED() })
    const result = await run(w.workflow, { text: DRAFT, medium: 'article' })
    expect(result.status).toBe('done')
    const out = ProsePolishOutput.parse(result.output)
    expect(out).toMatchObject({ kept: 'original', text: DRAFT, reason: 'writer failed: the credit is drained' })
    expect(out.models.writer).toBe('')
    expect(out.cost).toBeNull()
  })

  test('a transport failure fails the run: an infra failure is not a verdict on the draft', async () => {
    const w = setup({ writer: new Error('connection reset') })
    const result = await run(w.workflow, { text: DRAFT, medium: 'article' })
    expect(result.status).toBe('failed')
  })

  test('a missing voice guide fails before any model call', async () => {
    const w = setup({}, { AGW_VOICE_PATH: join(dir, 'missing.md') })
    const result = await run(w.workflow, { text: DRAFT, medium: 'article' })
    expect(result.status).toBe('failed')
    expect(result.error?.message).toContain('AGW_VOICE_PATH')
    expect(w.transports.chatCalls).toHaveLength(0)
  })

  test('a blank draft is refused at admission', async () => {
    const w = setup()
    expect(await rejection(run(w.workflow, { text: '   ', medium: 'article' }))).toContain('must not be empty')
    expect(w.transports.chatCalls).toHaveLength(0)
  })

  test('is a CLI command', () => {
    const entry = createProsePolish({
      registry: createRegistry(createCapabilities({ transports: fakeTransports({}), env: {} })),
    })
    expect(entry.workflow.id).toBe('prose-polish')
    expect(entry.cli).toMatchObject({ positional: ['text'], stdin: 'text' })
  })
})
