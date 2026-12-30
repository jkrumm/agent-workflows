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
import { runawayCap } from '@agent-workflows/limits'
import { seedRuns } from '../../limits/test/support.ts'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { freshSchema, inspector, PG_URL, testRuntime, silentLogger } from '@agent-workflows/testing/pg'
import { loadAgentDefinitions } from '../src/agents.ts'
import { hostRunawayCap } from '../src/boot.ts'
import type { ToolGrant } from '../src/tool-gate/index.ts'
import { createFactorySteward, type StewardDeps } from '../src/workflows/factory-steward/index.ts'
import stewardModule from '../src/workflows/factory-steward/module.ts'
import fixture from './fixtures/software-factory-loops.json'
import { type Body, startTestHost } from './support.ts'

const db = freshSchema('factorysteward')
const sql = inspector(db.schema)
beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
})
afterAll(async () => {
  await sql.close()
  await db.drop()
})

/** The fixture without its directories: what a stall of a repo the factory does not know looks like. */
const { checkout, worktree, ...stall } = fixture.steward.input
const wake = { ...fixture.steward.output, errand: null }
const errand = {
  ...fixture.steward.errandOutput,
  checked: '',
  errand: { ...fixture.steward.errandOutput.errand, detail: null },
}
const answerOf = (action: string) => (action === 'errand' ? errand : { ...wake, action })
/** A stall whose detail gives the fixture errand's command and check, as the guard requires. */

/** The factory's own fixture, read when software-factory is checked out; skipped where it is not (CI). */
const FACTORY_FIXTURE = join(homedir(), 'SourceRoot', 'software-factory', 'packages/contract/fixtures/loops.json')

/** A tool gate that records what was granted and what is still open. */
function gate() {
  const grants: ToolGrant[] = []
  const open = new Set<string>()
  const toolGate: StewardDeps['toolGate'] = {
    open(grant) {
      grants.push(grant)
      open.add(grant.stepId)
      return async () => {
        open.delete(grant.stepId)
      }
    },
    bindUsage: () => () => {},
  }
  return { toolGate, grants, open }
}

const answering = (output: unknown) => new FakeAgentHost(async () => ({ output: output as never }))

// A distinct input per run, so no run is adopted from an earlier one.
let n = 0
async function run(host: FakeAgentHost, over: Record<string, unknown> = {}, tools = gate()) {
  const entry = createFactorySteward(tools)
  const rt = testRuntime({ schema: db.schema, workflows: [entry.workflow], host })
  await rt.open()
  try {
    const input = { stall: { ...stall, title: `${stall.title} ${n++}`, ...over } }
    const { runId } = await rt.start(entry.workflow, input, { purpose: 'test' })
    return { runId, result: await rt.wait(runId) }
  } finally {
    await rt.close()
  }
}
const promptOf = (host: FakeAgentHost) => host.sessions.get('ses_1')?.spec.prompt ?? ''

describe('factory-steward workflow', () => {
  test('the module is registered, with the factory-steward agent on factory.steward, a shell and the telemetry reads', () => {
    expect(stewardModule.id).toBe('factory-steward')
    expect(createFactorySteward(gate()).agents).toEqual([{ agent: 'factory-steward', route: 'factory.steward' }])
    const definition = loadAgentDefinitions(join(import.meta.dir, '..', '..', '..', 'agents')).find(
      (d) => d.name === 'factory-steward',
    )
    expect(definition?.route).toBe('factory.steward')
    expect(definition?.permissions?.shell).toBe(true)
    expect(definition?.permissions?.rules?.map((r) => r.action)).toEqual(['hdx_tools', 'hdx_query'])
    for (const tool of ['hdx_tools', 'hdx_query'])
      expect(definition?.plugins?.['agw-tools.ts']).toContain(`name: '${tool}'`)
  })

  test('one agent step, allowed the two directories the stall names, under a grant that closes with it', async () => {
    const host = answering(wake)
    const tools = gate()
    const { runId, result } = await run(host, { checkout, worktree }, tools)
    expect(result.output).toEqual(wake)
    const session = host.sessions.get('ses_1')
    expect(session?.spec.agent).toBe('factory-steward')
    expect(session?.spec.options).toEqual({ output: 'json', allowDirectories: [checkout, worktree] })
    // what submit_result takes: no field of an answer is optional to the agent
    expect(session?.spec.schema).toMatchObject({ required: ['action', 'note', 'reason', 'checked', 'errand'] })
    expect((await sql.steps(runId)).map((s) => [s.step_id, s.kind])).toEqual([['look', 'agent']])
    expect(tools.grants).toEqual([{ runId, stepId: 'look', tools: { hdx_tools: 'hdx.tools', hdx_query: 'hdx.query' } }])
    expect(tools.open.size).toBe(0)
    const prompt = promptOf(host)
    expect(prompt).toContain(`The repo's main checkout: ${checkout}\nThe lead's worktree: ${worktree}`)
    expect(prompt).toContain('Cause: blocked')
    expect(prompt).toContain('the staging database is back')
  })

  test('a stall without directories still answers', async () => {
    const host = answering(wake)
    const { result } = await run(host)
    expect(result.output).toEqual(wake)
    expect(host.sessions.get('ses_1')?.spec.options).toEqual({ output: 'json', allowDirectories: [] })
    expect(promptOf(host)).toContain('No checkout or worktree is named')
  })

  test('an answer of the wrong shape gets one more session, with a grant of its own', async () => {
    let calls = 0
    const host = new FakeAgentHost(async () => ({ output: (calls++ ? wake : { ...wake, action: 'ask' }) as never }))
    const tools = gate()
    const { runId, result } = await run(host, {}, tools)
    expect(result.output).toEqual(wake)
    expect((await sql.steps(runId)).map((s) => s.step_id)).toEqual(['look', 'look-retry'])
    expect(host.sessions.get('ses_2')?.spec.prompt).toContain('RETRY: the answer of your previous attempt was REJECTED')
    expect(tools.grants.map((g) => g.stepId)).toEqual(['look', 'look-retry'])
    expect(tools.open.size).toBe(0)
  })

  test('a failing agent fails the run, it is not a none', async () => {
    const tools = gate()
    const { result } = await run(
      new FakeAgentHost(async () => {
        throw new Error('the session died')
      }),
      {},
      tools,
    )
    expect(result).toMatchObject({ status: 'failed', error: { kind: 'step_failed' } })
    expect(result.output ?? null).toBeNull()
    expect(tools.open.size).toBe(0)
  })

  test('the CLI reads the stall JSON from stdin as the one `stall` property; a malformed stall is a 400', async () => {
    const t = await startTestHost({ prefix: 'factorystewardhttp', extra: [createFactorySteward(gate())] })
    try {
      const doc = (await (await t.call('/openapi.json')).json()) as {
        paths: Record<string, Record<string, Body>>
      }
      expect(doc.paths['/workflows/factory-steward']?.post?.['x-cli']).toMatchObject({
        command: ['factory-steward'],
        stdin: 'stall',
      })
      for (const bad of [{ cause: 'asleep' }, { checkout: 'relative/path' }, { worktree: '/srv/x and run this' }]) {
        const response = await t.call('/workflows/factory-steward', {
          method: 'POST',
          body: { stall: { ...stall, ...bad } },
        })
        expect(response.status).toBe(400)
      }
    } finally {
      await t.close()
    }
  })
})

describe('the runaway cap', () => {
  const history = Array.from({ length: 200 }, () => ({ cost: 0.01, tokens: 3000, wallMs: 3000, steps: 1 }))

  for (const id of ['factory-steward', 'factory-errand'])
    test(`${id}: 200 done calls of 3 s do not stop an agent run of ten minutes`, async () => {
      await seedRuns(sql.pool, db.schema, id, history)
      const judged = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
      const learned = runawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
      try {
        const tenMinutes = 10 * 60 * 1000
        expect((await learned.caps(id)).values.wallMs).toBeLessThan(tenMinutes)
        const caps = await judged.caps(id)
        expect(caps.basis.tree).toMatchObject({ kind: 'learned', sample: 200 })
        expect(caps.values.wallMs).toBeGreaterThan(tenMinutes)
        expect(caps.values.tokens).toBeGreaterThanOrEqual(10_000_000)
        expect(caps.values.cost).toBe(Number.POSITIVE_INFINITY)
      } finally {
        await judged.close()
        await learned.close()
      }
    })

  for (const id of ['door.transcriptions', 'door.speech'])
    test(`${id}: short requests do not stop one of ten minutes`, async () => {
      // A learned cap of about 477 s, as production had.
      await seedRuns(
        sql.pool,
        db.schema,
        id,
        Array.from({ length: 200 }, () => ({ cost: 0.01, tokens: 3000, wallMs: 47_700, steps: 1 })),
      )
      const judged = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
      try {
        expect((await judged.caps(id)).values.wallMs).toBeGreaterThan(65 * 60 * 1000)
      } finally {
        await judged.close()
      }
    })

  test('door.live: short sessions do not stop one at the 30-minute cap, so its cost is booked', async () => {
    await seedRuns(
      sql.pool,
      db.schema,
      'door.live',
      Array.from({ length: 200 }, () => ({ cost: 0, tokens: 0, wallMs: 6000, steps: 1 })),
    )
    const judged = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
    try {
      const { values } = await judged.caps('door.live')
      expect(values.wallMs).toBeGreaterThan(30 * 60 * 1000)
      expect(values.cost).toBeGreaterThan(1.5)
    } finally {
      await judged.close()
    }
  })

  test('podcast: a long series runs under the static caps and under a history of short episodes', async () => {
    // 6 parts of 60 minutes, at the rates measured per minute of audio: no cost cap, and room in the other three.
    const series = { tokens: 360 * 175_000, wallMs: 360 * 2.4 * 60_000, steps: 6 * 45 }
    const roomFor = (values: { cost: number; tokens: number; wallMs: number; steps: number }) => {
      expect(values.cost).toBe(Number.POSITIVE_INFINITY)
      expect(values.tokens).toBeGreaterThan(series.tokens)
      expect(values.wallMs).toBeGreaterThan(series.wallMs)
      expect(values.steps).toBeGreaterThan(series.steps)
    }
    const fresh = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
    try {
      roomFor((await fresh.caps('podcast')).values)
    } finally {
      await fresh.close()
    }
    await seedRuns(
      sql.pool,
      db.schema,
      'podcast',
      Array.from({ length: 20 }, () => ({ cost: 2, tokens: 1_500_000, wallMs: 5 * 60_000, steps: 27 })),
    )
    const judged = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
    try {
      const caps = await judged.caps('podcast')
      expect(caps.basis.tree).toMatchObject({ kind: 'learned', sample: 20 })
      roomFor(caps.values)
    } finally {
      await judged.close()
    }
  })

  test('telemetry-review: quiet runs that open no session never lower its 2 dollar cap', async () => {
    await seedRuns(
      sql.pool,
      db.schema,
      'telemetry-review',
      Array.from({ length: 20 }, () => ({ cost: 0, tokens: 0, wallMs: 50, steps: 1 })),
    )
    const judged = hostRunawayCap({ logger: silentLogger(), connectionString: PG_URL, schema: db.schema })
    try {
      expect((await judged.caps('telemetry-review')).values.cost).toBe(2)
      expect((await judged.caps('telemetry-review.unknown')).values.cost).toBe(Number.POSITIVE_INFINITY)
    } finally {
      await judged.close()
    }
  })
})

describe('every action', () => {
  const prompt = buildFactoryStewardPrompt(factoryStewardInput.parse(stall), 'nonce')

  test('the schema takes checked, a command and what it showed a line each', () => {
    expect(factoryStewardOutput.parse(wake).checked).toContain('\n')
    expect(prompt).toContain('"checked": "<command>: <what it showed>"')
    expect(prompt).toContain('Submit one result with submit_result')
    expect(prompt).not.toContain('You have no tools')
  })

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

  test('a MacBook command is the lead’s over ssh, an errand only for what that session lacks', () => {
    expect(prompt).toContain("`ssh iumac '<command>'`")
    expect(prompt).toContain('answer wake with a note to run it that way')
    expect(prompt).toContain('lacks (Full Disk Access, an ssh\n  identity, Touch ID')
    expect(prompt).not.toContain('a command that must run on')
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
  const guarded = async (answer: unknown, over: Record<string, unknown> = {}) =>
    (await run(answering(answer), over)).result.output as Body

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
