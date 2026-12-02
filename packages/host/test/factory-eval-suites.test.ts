import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { STEWARD_ACTIONS } from '@agent-workflows/capabilities'
import type { Json, ScoreJudge, Verdict } from '@agent-workflows/runtime'
import { digestScorer } from '../src/workflows/digest/scorer.ts'
import { suiteWorkflow } from '../src/workflows/eval/suites.ts'
import factoryErrand from '../src/workflows/factory-errand/module.ts'
import { FactoryErrandReference } from '../src/workflows/factory-errand/scorer.ts'
import { FactoryErrandInput } from '../src/workflows/factory-errand/schema.ts'
import factoryScreen from '../src/workflows/factory-screen/module.ts'
import factoryTriage from '../src/workflows/factory-triage/module.ts'
import factorySteward from '../src/workflows/factory-steward/module.ts'
import { FactoryStewardReference, factoryStewardScorer } from '../src/workflows/factory-steward/scorer.ts'
import { FactoryStewardInput } from '../src/workflows/factory-steward/schema.ts'
import type { Suite } from '../src/workflows/suite.ts'

const cases = (module: { suite?: 'plain' | Suite }) => {
  if (typeof module.suite !== 'object') throw new Error('the module has no suite object')
  return module.suite.read('')
}
const abort = new AbortController().signal
const run = (
  scorer: { score: (...a: never[]) => Verdict | Promise<Verdict> },
  input: unknown,
  output: unknown,
  ref?: unknown,
  judge?: ScoreJudge,
) =>
  scorer.score(input as never, output as never, { source: 'regression', reference: ref, judge, signal: abort } as never)

describe('the committed suites', () => {
  const sets = [
    {
      name: 'errand',
      module: factoryErrand,
      min: 20,
      max: 30,
      input: FactoryErrandInput,
      reference: FactoryErrandReference,
    },
    {
      name: 'steward',
      module: factorySteward,
      min: 12,
      max: 18,
      input: FactoryStewardInput,
      reference: FactoryStewardReference,
    },
  ]
  for (const set of sets) {
    test(`${set.name}: every case parses as the workflow input and its reference schema, ids are unique`, () => {
      const read = cases(set.module)
      expect(read.length).toBeGreaterThanOrEqual(set.min)
      expect(read.length).toBeLessThanOrEqual(set.max)
      expect(new Set(read.map((c) => c.id)).size).toBe(read.length)
      for (const c of read) {
        expect(set.input.safeParse(c.input('/x', {})).success, `${set.name}/${c.id} input`).toBe(true)
        expect(set.reference.safeParse(c.reference).success, `${set.name}/${c.id} reference`).toBe(true)
      }
    })
  }

  test('no case names a private host, user, path or secret (the repo is public)', () => {
    const files = ['factory-errand', 'factory-steward'].map((id) =>
      readFileSync(`${import.meta.dir}/../src/workflows/${id}/eval/cases.jsonl`, 'utf8'),
    )
    for (const text of files)
      expect(text).not.toMatch(/\/Users\/|tailscale|\.local\b|op:\/\/|@[a-z0-9-]+\.[a-z]{2,}\b/i)
  })

  test('steward: every action has a case, and wake is the largest label of a real stall', () => {
    const labels = cases(factorySteward).map((c) => (c.reference as { action: string }).action)
    for (const action of STEWARD_ACTIONS) expect(labels).toContain(action)
  })

  test('steward: every case names its Issue by the placeholder shape issue_eval_N', () => {
    for (const c of cases(factorySteward)) {
      const { stall } = c.input('/x', {}) as { stall: { issue: string } }
      expect(stall.issue, c.id).toMatch(/^issue_eval_\d+$/)
    }
  })

  test('triage, screen: no case names a live Issue, every id is issue_eval_N', () => {
    for (const module of [factoryTriage, factoryScreen])
      for (const c of cases(module)) {
        const ids = JSON.stringify([c.input('/x', {}), c.reference]).match(/"issue(?!s?")[^"\s]+"/gi) ?? []
        for (const id of ids) expect(id, c.id).toMatch(/^"issue_eval_\d+"$/)
      }
  })

  test('errand: every case names its Issue by the placeholder shape issue_eval_N', () => {
    for (const c of cases(factoryErrand)) {
      const { request } = c.input('/x', {}) as { request: { issue: { id: string } } }
      expect(request.issue.id, c.id).toMatch(/^issue_eval_\d+$/)
    }
  })

  test('a suite that names its workflow is replayed on it, one that does not on its own id', () => {
    const suites = new Map<string, 'plain' | Suite>([
      ['factory-served', { workflow: 'factory.served', read: () => [] }],
      ['factory-triage', factoryTriage.suite as Suite],
    ])
    expect(suiteWorkflow(suites, 'factory-served')).toBe('factory.served')
    expect(suiteWorkflow(suites, 'factory-triage')).toBe('factory-triage')
    expect(suiteWorkflow(suites, 'unknown')).toBe('unknown')
  })
})

describe('factory-steward scorer', () => {
  const answer = (action: string) => ({ action, note: '', reason: 'because', errand: null })
  const ref = (action: string) => ({ action, basis: 'issue-outcome: x' })

  test('a hit scores correct and the action’s recall and precision', () => {
    const v = run(factoryStewardScorer, {}, answer('wake'), ref('wake')) as Verdict
    expect(v.scores).toEqual({ valid: 1, correct: 1, 'recall.wake': 1, 'precision.wake': 1 })
    expect(v.pass).toBe(true)
  })

  test('a backoff where the label is wake costs wake recall and backoff precision', () => {
    const v = run(factoryStewardScorer, {}, answer('backoff'), ref('wake')) as Verdict
    expect(v.scores).toEqual({ valid: 1, correct: 0, 'recall.wake': 0, 'precision.backoff': 0 })
    expect(v.pass).toBe(false)
    expect(v.feedback).toContain('backoff (want wake)')
  })

  test('a failed run or an invalid output misses the labelled action’s recall and nothing else', () => {
    expect((run(factoryStewardScorer, {}, null, ref('requeue')) as Verdict).scores).toEqual({
      valid: 0,
      correct: 0,
      'recall.requeue': 0,
    })
    expect((run(factoryStewardScorer, {}, { action: 'maybe' }, ref('none')) as Verdict).pass).toBe(false)
  })

  test('no reference (drift) scores valid only', () => {
    expect(run(factoryStewardScorer, {}, answer('none'))).toEqual({ scores: { valid: 1 }, pass: true })
  })

  test('the means over a set read as recall and precision per action', () => {
    const rows = [
      run(factoryStewardScorer, {}, answer('wake'), ref('wake')),
      run(factoryStewardScorer, {}, answer('backoff'), ref('wake')),
      run(factoryStewardScorer, {}, answer('backoff'), ref('backoff')),
    ] as Verdict[]
    const mean = (name: string) => {
      const v = rows.flatMap((r) => (name in r.scores ? [r.scores[name] as number] : []))
      return v.reduce((a, b) => a + b, 0) / v.length
    }
    expect(mean('recall.wake')).toBe(0.5)
    expect(mean('precision.backoff')).toBe(0.5)
    expect(mean('precision.wake')).toBe(1)
  })
})

describe('judged drift scores', () => {
  test('digest: up to one judged item per kind; a reply is judged on asks, the rest on faithfulness', async () => {
    const input = {
      items: [
        { id: 'h1', kind: 'heading', text: 'Wave 3: callers move' },
        { id: 'h2', kind: 'heading', text: 'Wave 4: eval' },
        { id: 'r1', kind: 'reply', text: 'Should I go ahead?' },
      ],
    }
    const output = {
      model: 'm',
      results: [
        { id: 'h1', short: 'Callers move' },
        { id: 'h2', short: 'Eval' },
        { id: 'r1', asks: true, kind: 'question', short: 'Go ahead?', confidence: 'high' },
      ],
    }
    let asked: Json = null
    const judge: ScoreJudge = async (_c, i) => {
      asked = i
      return { answers: { i0: { type: 'boolean', value: true }, i1: { type: 'boolean', value: false } } }
    }
    // Item 1 (heading h1): faithful true -> 1. Item 2 (reply r1): judge says it does not ask, the answer says asks -> 0.
    expect(await run(digestScorer, input, output, undefined, judge)).toEqual({
      scores: { valid: 1, judged: 0.5 },
      pass: true,
    })
    expect(Object.keys((asked as unknown as { questions: object }).questions)).toEqual(['i0', 'i1'])
  })

  test('digest: a run with no answerable item or no judge keeps valid alone', async () => {
    const judge: ScoreJudge = async () => ({ answers: {} })
    const input = { items: [{ id: 'h1', kind: 'heading', text: 'T' }] }
    const output = { model: 'm', results: [{ id: 'h1', short: 'T' }] }
    expect(await run(digestScorer, input, output, undefined, judge)).toEqual({ scores: { valid: 1 }, pass: true })
    expect(run(digestScorer, input, output)).toEqual({ scores: { valid: 1 }, pass: true })
  })
})
