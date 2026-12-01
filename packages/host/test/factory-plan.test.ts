import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { factoryPlanKey, MAX_PLAN_OPS } from '@agent-workflows/capabilities'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'
import { loadAgentDefinitions } from '../src/agents.ts'
import { createFactoryPlan } from '../src/workflows/factory-plan/index.ts'
import planModule from '../src/workflows/factory-plan/module.ts'

const db = freshSchema('factoryplan')
const sql = inspector(db.schema)
const roots: string[] = []
let checkout = ''

/** The fixture checkout: a steward module one directory below where the facts say, a shared file, docs, a link that leaves. */
beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
  checkout = mkdtempSync(join(tmpdir(), 'agw-plan-'))
  roots.push(checkout)
  mkdirSync(join(checkout, 'src', 'plan'), { recursive: true })
  mkdirSync(join(checkout, 'docs'))
  writeFileSync(
    join(checkout, 'src', 'plan', 'steward.ts'),
    'export function steward() {\n  return removeAfter() // from the chain module issue_9 builds\n}\n',
  )
  writeFileSync(join(checkout, 'src', 'shared.ts'), 'export const shared = 1\n')
  writeFileSync(join(checkout, 'docs', 'plan.md'), '# Plan\n\nA held row is freed by removing its after edge.\n')
  const outside = mkdtempSync(join(tmpdir(), 'agw-plan-outside-'))
  roots.push(outside)
  writeFileSync(join(outside, 'secret.txt'), 'nothing\n')
  symlinkSync(outside, join(checkout, 'escape'))
})
afterAll(async () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  await sql.close()
  await db.drop()
})

const plan = (over: Record<string, unknown> = {}) => ({
  project: 'example-app',
  checkout,
  event: {
    kind: 'issue_blocked' as const,
    subject: 'issue_12',
    version: '7',
    detail: 'The lead blocked: cannot find the module.',
  },
  members: ['issue_9', 'issue_12', 'issue_13', 'row-a'],
  facts: 'what: src/steward.ts holds the steward.\nchange:\n1. Add the loop.\n2. Add the route.\n3. Add the CLI verb.',
  notes: [{ at: '2026-11-30T07:00:00Z', text: 'Blocked: src/steward.ts does not exist.' }],
  ...over,
})
const none = { path: '', line: null, quote: '' }

async function run(host: FakeAgentHost, input = plan(), options: { idempotencyKey?: string } = {}) {
  const entry = createFactoryPlan()
  const rt = testRuntime({ schema: db.schema, workflows: [entry.workflow], host })
  await rt.open()
  try {
    const { runId } = await rt.start(entry.workflow, { plan: input }, { purpose: 'build', ...options })
    return { runId, result: await rt.wait(runId) }
  } finally {
    await rt.close()
  }
}
const answering = (output: unknown) => new FakeAgentHost(async () => ({ output: output as never }))
const outputOf = async (ops: unknown[], input = plan()) => {
  const { result } = await run(answering({ ops, reason: 'r' }), input)
  expect(result.status).toBe('done')
  return result.output as {
    ops: Array<Record<string, unknown> & { id: string; kind: string }>
    removed: Array<{ kind: string; target: string; why: string }>
    reason: string
  }
}

const amendRight = {
  kind: 'amend',
  target: 'issue_12',
  text: 'The steward lives in `src/plan/steward.ts` (src/plan/steward.ts:1).',
  proof: { path: 'src/plan/steward.ts', line: 1, quote: 'export function steward() {' },
}
const split = {
  kind: 'split',
  target: 'issue_12',
  parts: ['Add the loop', 'Add the route', 'Add the CLI verb'],
  proof: { path: '', line: null, quote: '1. Add the loop.' },
}
const edgeRemove = {
  kind: 'edge_remove',
  target: 'issue_13',
  after: 'issue_12',
  proof: { path: '', line: null, quote: 'issue_13 changes only the docs and uses nothing issue_12 builds' },
}

describe('factory-plan workflow', () => {
  test('the module is registered, with the factory-plan agent on factory.plan and a shell', () => {
    expect(planModule.id).toBe('factory-plan')
    expect(createFactoryPlan().agents).toEqual([{ agent: 'factory-plan', route: 'factory.plan' }])
    const definition = loadAgentDefinitions(join(import.meta.dir, '..', '..', '..', 'agents')).find(
      (d) => d.name === 'factory-plan',
    )
    expect(definition?.route).toBe('factory.plan')
    expect(definition?.permissions).toEqual({ shell: true })
  })

  test('the agent works in the checkout; the facts and notes reach it fenced; the paths step follows the agent', async () => {
    const host = answering({ ops: [], reason: 'nothing to change' })
    const { runId, result } = await run(host)
    expect(result.output).toEqual({ ops: [], reason: 'nothing to change', removed: [] })
    const session = host.sessions.get('ses_1')
    expect(session?.spec.agent).toBe('factory-plan')
    expect(session?.spec.options).toEqual({ output: 'json', allowDirectories: [checkout] })
    const prompt = session?.spec.prompt ?? ''
    const begin = /\n<<<EVENT_([0-9a-f]{32})_BEGIN>>>\n/.exec(prompt)
    expect(begin).not.toBeNull()
    const block = prompt.slice(begin?.index ?? 0, prompt.indexOf(`\n<<<EVENT_${begin?.[1]}_END>>>\n`))
    expect(block).toContain('3. Add the CLI verb.')
    expect(block).toContain('Blocked: src/steward.ts does not exist.')
    expect(prompt).toContain(`factory project plan example-app`)
    expect(prompt).toContain("members (the project's open Issues and unfiled rows): issue_9, issue_12, issue_13, row-a")
    expect((await sql.steps(runId)).map((s) => s.step_id)).toEqual(['ops', 'paths'])
  })

  test('a wrong path in the facts: an amend with the right path and its proof stands; one that repeats the wrong path is removed', async () => {
    const wrong = { ...amendRight, text: 'Not `src/steward.ts` but `src/plan/steward.ts`.' }
    const out = await outputOf([amendRight, wrong])
    expect(out.ops).toHaveLength(1)
    expect(out.ops[0]).toMatchObject({
      kind: 'amend',
      target: 'issue_12',
      text: amendRight.text,
      proof: { path: 'src/plan/steward.ts', line: 1, quote: 'export function steward() {' },
    })
    expect(out.ops[0]?.id).toMatch(/^op_[0-9a-f]{16}$/)
    expect(out.removed).toEqual([
      { kind: 'amend', target: 'issue_12', why: 'amend names a path not in the checkout: src/steward.ts' },
    ])
  })

  test('facts that number three changes return a split; a split whose quote is not in the facts is removed', async () => {
    const unproven = {
      ...split,
      target: 'issue_12',
      parts: ['a', 'b'],
      proof: { ...none, quote: 'touches five files' },
    }
    // A quote that is only quote marks, or one short word, is in any text and proves nothing.
    const marks = { ...unproven, proof: { ...none, quote: ' "`" ' } }
    const short = { ...unproven, proof: { ...none, quote: 'Add' } }
    const out = await outputOf([split, unproven, marks, short])
    expect(out.ops).toEqual([expect.objectContaining({ kind: 'split', parts: split.parts })])
    expect(out.removed.map((r) => r.why)).toEqual(['split not proven by a quote of the facts', 'no proof', 'no proof'])
  })

  test('an edge_add proven only by a shared file is removed; one proven by a quoted need stands', async () => {
    const shared = {
      kind: 'edge_add',
      target: 'issue_13',
      after: 'issue_9',
      proof: { ...none, quote: 'both change src/shared.ts' },
    }
    const fileOnly = { ...shared, proof: { path: 'src/shared.ts', line: 1, quote: '' } }
    const needed = {
      ...shared,
      proof: {
        path: 'src/plan/steward.ts',
        line: 2,
        quote: 'return removeAfter() // from the chain module issue_9 builds',
      },
    }
    const out = await outputOf([shared, fileOnly, needed])
    expect(out.ops).toEqual([expect.objectContaining({ kind: 'edge_add', target: 'issue_13', after: 'issue_9' })])
    expect(out.ops[0]?.proof).toEqual(needed.proof)
    expect(out.removed.map((r) => r.why)).toEqual([
      'edge_add proven only by a file, not by a quoted need',
      'edge_add proven only by a file, not by a quoted need',
    ])
  })

  test('a path outside the checkout is removed: up and out, absolute, through a link; a line past the end too', async () => {
    const at = (path: string, line: number | null = 1) => ({ ...edgeRemove, proof: { path, line, quote: '' } })
    const out = await outputOf([
      at('../outside.txt'),
      at('/etc/hosts'),
      at('escape/secret.txt'),
      at('src/plan/steward.ts', 99),
      at(join(checkout, 'src/plan/steward.ts:2'), null),
    ])
    expect(out.removed.map((r) => r.why)).toEqual([
      'proof path outside the checkout',
      'proof path outside the checkout',
      'proof path outside the checkout',
      'proof line past the end of the file',
    ])
    // An absolute path below the checkout, its line written path:line, is a path in it.
    expect(out.ops).toEqual([
      expect.objectContaining({
        kind: 'edge_remove',
        proof: { path: join(checkout, 'src/plan/steward.ts'), line: 2, quote: '' },
      }),
    ])
  })

  test('no proof, a target outside the project, a join into a stranger or a quote not in the file each remove the op', async () => {
    const out = await outputOf([
      { ...edgeRemove, proof: none },
      { ...edgeRemove, target: 'issue_99' },
      { kind: 'join', target: 'issue_13', into: 'issue_77', proof: { ...none, quote: 'same title' } },
      { ...edgeRemove, proof: { path: 'docs/plan.md', line: 3, quote: 'a line nobody wrote' } },
      { ...edgeRemove, proof: { path: 'docs/plan.md', line: 3, quote: 'edge' } },
      { kind: 'join', target: 'issue_13', into: 'issue_9', proof: { ...none, quote: 'same title, same change' } },
    ])
    expect(out.removed.map((r) => r.why)).toEqual([
      'no proof',
      'target outside the project',
      'join into itself or into a node outside the project',
      'quote not in the proof file',
      'quote too short to prove anything',
    ])
    expect(out.ops).toEqual([expect.objectContaining({ kind: 'join', target: 'issue_13', into: 'issue_9' })])
  })

  test('a prio up to the head stands; one on the subject, above the head or with no head priority is removed', async () => {
    const lift = {
      kind: 'prio',
      target: 'issue_13',
      prio: 60,
      proof: { ...none, quote: 'issue_13 waits only for issue_12' },
    }
    const out = await outputOf(
      [lift, { ...lift, target: 'issue_9', prio: 61 }, { ...lift, target: 'issue_12' }, { ...lift, prio: 40 }],
      plan({ prio: 60 }),
    )
    expect(out.ops).toEqual([
      { id: expect.stringMatching(/^op_/), kind: 'prio', target: 'issue_13', prio: 60, proof: lift.proof },
    ])
    expect(out.removed.map((r) => r.why)).toEqual([
      "prio above the subject's 60",
      'prio on the subject itself',
      'a second prio for one target',
    ])
    const unbounded = await outputOf([lift])
    expect(unbounded.removed.map((r) => r.why)).toEqual(["prio without the subject's priority to bound it"])
  })

  test("a seat quoting the subject's facts stands; a quote not in them, or another target, removes it", async () => {
    const light = {
      kind: 'seat',
      target: 'issue_12',
      tier: 'haiku',
      effort: 'high',
      why: 'src/steward.ts holds the steward.',
    }
    const out = await outputOf([
      light,
      { ...light, effort: 'low', why: 'a docs edit, one line' },
      // A note is no fact.
      { ...light, effort: 'medium', why: 'Blocked: src/steward.ts does not exist.' },
      { ...light, effort: 'xhigh', why: 'steward' },
      { ...light, target: 'issue_13' },
    ])
    expect(out.ops).toEqual([{ id: expect.stringMatching(/^op_/), ...light }])
    expect(out.removed.map((r) => r.why)).toEqual([
      "seat not proven by a quote of the subject's facts",
      "seat not proven by a quote of the subject's facts",
      "seat not proven by a quote of the subject's facts",
      'seat of another node than the subject',
    ])
  })

  test(`at most ${MAX_PLAN_OPS} ops remain; a duplicate keeps its first`, async () => {
    const members = Array.from({ length: 20 }, (_, i) => `issue_${100 + i}`)
    const ops = [edgeRemove, edgeRemove, ...members.map((target) => ({ ...edgeRemove, target }))]
    const out = await outputOf(ops, plan({ members: [...members, 'issue_13'] }))
    expect(out.ops).toHaveLength(MAX_PLAN_OPS)
    expect(new Set(out.ops.map((o) => o.id)).size).toBe(MAX_PLAN_OPS)
    expect(out.removed.filter((r) => r.why === `over ${MAX_PLAN_OPS} ops`)).toHaveLength(21 - MAX_PLAN_OPS)
  })

  test('the same input twice gives the same op ids; under the same key the journaled answer returns', async () => {
    const ops = [amendRight, split, edgeRemove]
    const first = await outputOf(ops)
    const second = await outputOf(ops)
    expect(first.ops.map((o) => o.id)).toEqual(second.ops.map((o) => o.id))
    expect(new Set(first.ops.map((o) => o.id)).size).toBe(3)

    const input = plan()
    const key = factoryPlanKey(input)
    expect(key).toBe('factory-plan:example-app:issue_blocked:issue_12:7')
    const host = answering({ ops, reason: 'r' })
    const a = await run(host, input, { idempotencyKey: key })
    const b = await run(host, input, { idempotencyKey: key })
    expect(b.runId).toBe(a.runId)
    expect(b.result.output).toEqual(a.result.output)
    expect(host.sessions.size).toBe(1)
  })

  test('an answer of the wrong shape is retried once with the directive, then the run fails', async () => {
    const host = answering({ ops: [{ kind: 'reorder', target: 'issue_12', proof: none }], reason: 'r' })
    const { result } = await run(host)
    expect(result.status).toBe('failed')
    expect(host.sessions.size).toBe(2)
    expect(host.sessions.get('ses_2')?.spec.prompt).toContain('RETRY')
  })
})
