import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildFactoryStewardPrompt,
  factoryStewardInput,
  factoryStewardOutput,
  STEWARD_ACTIONS,
} from '@agent-workflows/capabilities'
import { messageResponse, startFakeGateway } from '@agent-workflows/testing/gateway'
import { createFactorySteward } from '../src/workflows/factory-steward/index.ts'
import stewardModule from '../src/workflows/factory-steward/module.ts'
import fixture from './fixtures/software-factory-loops.json'
import { type Body, startTestHost, type TestHost } from './support.ts'

const stall = fixture.steward.input
const wake = { ...fixture.steward.output, errand: null }
const errand = fixture.steward.errandOutput
const answerOf = (action: string) => (action === 'errand' ? errand : { ...wake, action })
/** A stall whose detail gives the fixture errand's command and check, as the guard requires. */
const grounded = { detail: `run \`${errand.errand.command}\`, still needed while \`${errand.errand.check}\` exits 0` }

/** The factory's own fixture, read when software-factory is checked out; skipped where it is not (CI). */
const FACTORY_FIXTURE = join(homedir(), 'SourceRoot', 'software-factory', 'packages/contract/fixtures/loops.json')
const tokens = { input_tokens: 900, output_tokens: 80 }

const promptOf = (request: { body: Record<string, unknown> } | undefined) =>
  String(((request?.body.messages ?? []) as Body[])[0]?.content)

let t: TestHost
let broken: Error | null = null
beforeAll(async () => {
  const iu = startFakeGateway({ messages: () => messageResponse(JSON.stringify(wake), tokens) })
  t = await startTestHost({
    prefix: 'factorysteward',
    iu,
    extra: [
      createFactorySteward({
        registry: {
          call: (...args: unknown[]) =>
            broken ? Promise.reject(broken) : Reflect.apply(t.registry.call, t.registry, args),
        } as never,
      }),
    ],
  })
})
afterAll(() => t.close())

// A distinct input per run, so no run is adopted from an earlier one.
let n = 0
const run = async (over: Record<string, unknown> = {}) =>
  t.json(
    await t.call('/workflows/factory-steward', {
      method: 'POST',
      body: { stall: { ...stall, title: `${stall.title} ${n++}`, ...over } },
      headers: { prefer: 'wait=20' },
    }),
  )
const answers = (answer: unknown) => t.iu.on('messages', () => messageResponse(JSON.stringify(answer), tokens))

describe('factory-steward workflow', () => {
  test('the module is registered under the workflow id', () => {
    expect(stewardModule.id).toBe('factory-steward')
  })

  test('one run, one call: the fixture answer passes through and the step scope reached the wire', async () => {
    const { status, body } = await run()
    expect(status).toBe(200)
    expect(body.status).toBe('done')
    expect(body.output).toEqual(wake)
    const sent = t.iu.requests.filter((r) =>
      String((r.body.messages as Body[])[0]?.content).includes('staging database'),
    )
    expect(sent).toHaveLength(1)
    expect(Object.fromEntries(sent[0]?.headers ?? [])).toMatchObject({
      'x-agw-run-id': body.runId,
      'x-agw-workflow': 'factory-steward',
      'x-agw-step': 'steward-3',
    })
    const prompt = promptOf(sent[0])
    expect(prompt).toContain('Cause: blocked')
    expect(prompt).toContain('the staging database is back')
  })

  test('the CLI reads the stall JSON from stdin as the one `stall` property', async () => {
    const doc = (await (await t.call('/openapi.json')).json()) as {
      paths: Record<string, Record<string, { 'x-cli': { command: string[]; stdin?: string } }>>
    }
    expect(doc.paths['/workflows/factory-steward']?.post?.['x-cli']).toMatchObject({
      command: ['factory-steward'],
      stdin: 'stall',
    })
  })

  test('an errand passes through with its command and check', async () => {
    answers(errand)
    const { body } = await run(grounded)
    // every field is on the wire: what the model leaves out comes back as its default
    expect(body.output).toEqual({ ...errand, checked: '', errand: { ...errand.errand, detail: null } })
    answers(wake)
  })

  test('a malformed stall is a 400, nothing runs', async () => {
    const response = await t.call('/workflows/factory-steward', {
      method: 'POST',
      body: { stall: { ...stall, cause: 'asleep' } },
    })
    expect(response.status).toBe(400)
  })
})

describe('every action', () => {
  const prompt = buildFactoryStewardPrompt(factoryStewardInput.parse(stall), 'nonce')

  for (const action of STEWARD_ACTIONS)
    test(`${action}: the prompt names it and the schema takes it`, () => {
      expect(prompt).toContain(`\n- ${action}: `)
      expect(prompt).toContain(`"${action}"`)
      expect(factoryStewardOutput.safeParse(answerOf(action)).success).toBe(true)
    })

  test('the schema takes no other action, an errand only with errand, and a whole one', () => {
    expect(factoryStewardOutput.safeParse({ ...wake, action: 'ask' }).success).toBe(false)
    expect(factoryStewardOutput.safeParse({ ...wake, action: 'errand' }).success).toBe(false)
    expect(factoryStewardOutput.safeParse({ ...errand, action: 'backoff' }).success).toBe(false)
    for (const missing of ['summary', 'need', 'command', 'check'])
      expect(factoryStewardOutput.safeParse({ ...errand, errand: { ...errand.errand, [missing]: '' } }).success).toBe(
        false,
      )
  })

  test('a repeated wake names backoff, then drop', () => {
    expect(prompt).toMatch(/is not a fix: choose backoff\. The factory drops the Issue itself/)
    expect(prompt).toMatch(/repeated wakes alone is no drop/)
  })
})

describe('software-factory’s fixture', () => {
  test.skipIf(!existsSync(FACTORY_FIXTURE))('its steward examples parse with the workflow’s schemas', () => {
    const theirs = JSON.parse(readFileSync(FACTORY_FIXTURE, 'utf8')).steward
    expect(factoryStewardInput.safeParse(theirs.input).success).toBe(true)
    for (const answer of [theirs.output, theirs.errandOutput])
      expect(factoryStewardOutput.parse(answer)).toMatchObject(answer)
  })
})

describe('the guard', () => {
  const guarded = async (answer: unknown, over: Record<string, unknown> = {}) => {
    answers(answer)
    const { body } = await run(over)
    answers(wake)
    return body.output
  }

  test('requeue ends only a lead_gone stall', async () => {
    const output = await guarded(answerOf('requeue'))
    expect(output).toMatchObject({ action: 'none', errand: null })
    expect(output.reason).toContain('requeue ends only a lead_gone stall')
  })

  test('a lead_gone stall is requeued', async () => {
    expect(await guarded(answerOf('requeue'), { cause: 'lead_gone' })).toMatchObject({ action: 'requeue' })
  })

  for (const action of ['wake', 'backoff', 'drop', 'errand'])
    test(`a lead_gone stall gets no ${action}`, async () => {
      const output = await guarded(answerOf(action), { cause: 'lead_gone' })
      expect(output).toMatchObject({ action: 'none', errand: null })
      expect(output.reason).toContain(`ended by requeue, not ${action}`)
    })

  test('an errand’s command and check are taken from the detail or a note, never written by the model', async () => {
    const { command, check } = errand.errand
    expect(await guarded(errand, { notes: [command, check] })).toMatchObject({ action: 'errand' })
    for (const [part, over] of [
      ['command', { detail: check }],
      ['check', { detail: command }],
      // cut out of a longer span or line: the model would have chosen where it ends
      ['command', { detail: `\`${command} --and-more\`\n${check}` }],
      ['check', { detail: `${command}\nstill needed while ${check}` }],
    ] as const) {
      const output = await guarded(errand, over)
      expect(output).toMatchObject({ action: 'none', errand: null })
      expect(output.reason).toContain(`the errand's ${part} is no whole line`)
    }
  })

  test('backoff and drop end a blocked stall', async () => {
    for (const action of ['backoff', 'drop']) expect(await guarded(answerOf(action))).toMatchObject({ action })
  })
})

describe('a failing call', () => {
  test('fails the run, it is not a none', async () => {
    broken = new Error('gateway exploded sk-secret-token')
    try {
      const { body } = await run()
      expect(body.status).toBe('failed')
      expect(body.output ?? null).toBeNull()
      expect(body.error).toMatchObject({ kind: 'step_failed' })
    } finally {
      broken = null
    }
  })
})
