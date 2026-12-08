import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAgentHost } from '@agent-workflows/testing/agent-host'
import { freshSchema, inspector, testRuntime } from '@agent-workflows/testing/pg'
import { loadAgentDefinitions } from '../src/agents.ts'
import type { ToolGrant } from '../src/tool-gate/index.ts'
import { createFactoryThroughput, type ThroughputDeps } from '../src/workflows/factory-throughput/index.ts'
import throughputModule from '../src/workflows/factory-throughput/module.ts'
import type { FactoryThroughputOutput } from '../src/workflows/factory-throughput/schema.ts'
import { type Body, startTestHost } from './support.ts'

const db = freshSchema('factorythroughput')
const sql = inspector(db.schema)
const roots: string[] = []
let checkout = ''

beforeAll(async () => {
  const rt = testRuntime({ schema: db.schema, workflows: [] })
  await rt.open()
  await rt.close()
  checkout = mkdtempSync(join(tmpdir(), 'agw-throughput-'))
  const outside = mkdtempSync(join(tmpdir(), 'agw-throughput-outside-'))
  roots.push(checkout, outside)
  mkdirSync(join(checkout, 'src'))
  mkdirSync(join(checkout, '.github'))
  writeFileSync(join(checkout, 'src', 'land.ts'), "export const workflow = 'ci.yml'\nexport const only = true\n")
  writeFileSync(join(checkout, '.github', 'ci.yml'), 'on: push\n')
  writeFileSync(join(outside, 'secret.txt'), 'nothing\n')
  symlinkSync(outside, join(checkout, 'escape'))
})
afterAll(async () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  await sql.close()
  await db.drop()
})

const failed = { kpi: 'failed_run_minutes', value: 42, unit: 'slot-minutes/day' }
/** Three steps failing through the same CI path: the cluster the ranking cannot see. */
const packet = (over: Record<string, unknown> = {}) => ({
  at: '2026-12-08T03:00:00Z',
  repos: [{ repo: 'example-app', checkout }],
  candidates: [{ repo: 'example-app', subject: 'land waits for ci.yml', figure: failed }],
  steps: ['land', 'land-ship2', 'land-ship3'].map((step) => ({ repo: 'example-app', step, figure: failed })),
  ...over,
})

const item = (over: Record<string, unknown> = {}) => ({
  kind: 'file',
  repo: 'example-app',
  title: 'factory land reads only ci.yml',
  facts: 'Every failing land step waits on the same workflow file.',
  figure: { kpi: failed.kpi, before: 42, target: 20, unit: failed.unit, direction: 'down' },
  cites: ['src/land.ts:1', '.github/ci.yml', 'factory read throughput'],
  ...over,
})

function gate() {
  const grants: ToolGrant[] = []
  const toolGate: ThroughputDeps['toolGate'] = {
    open(grant) {
      grants.push(grant)
      return async () => {}
    },
    bindUsage: () => () => {},
  }
  return { toolGate, grants }
}

const answering = (output: unknown) => new FakeAgentHost(async () => ({ output: output as never }))

let n = 0
async function run(host: FakeAgentHost, input = packet(), tools = gate()) {
  const entry = createFactoryThroughput(tools)
  const rt = testRuntime({ schema: db.schema, workflows: [entry.workflow], host })
  await rt.open()
  try {
    // A distinct `at` per run, so no run is adopted from an earlier one.
    const at = new Date(Date.UTC(2026, 11, 8, 3, 0, n++)).toISOString()
    const { runId } = await rt.start(entry.workflow, { packet: { ...input, at } }, { purpose: 'test' })
    return { runId, result: await rt.wait(runId) }
  } finally {
    await rt.close()
  }
}
const outputOf = async (items: unknown[], input = packet()) => {
  const { result } = await run(answering({ items, reason: 'r' }), input)
  expect(result.status).toBe('done')
  return result.output as FactoryThroughputOutput
}
const whys = (out: FactoryThroughputOutput) => out.dropped.map((d) => d.why)

describe('factory-throughput workflow', () => {
  test('the module is registered, with its agent on factory.throughput, a shell and the telemetry reads', () => {
    expect(throughputModule.id).toBe('factory-throughput')
    expect(createFactoryThroughput(gate()).agents).toEqual([
      { agent: 'factory-throughput', route: 'factory.throughput' },
    ])
    const definition = loadAgentDefinitions(join(import.meta.dir, '..', '..', '..', 'agents')).find(
      (d) => d.name === 'factory-throughput',
    )
    expect(definition?.route).toBe('factory.throughput')
    expect(definition?.permissions?.shell).toBe(true)
    expect(definition?.permissions?.rules?.map((r) => r.action)).toEqual(['hdx_tools', 'hdx_query'])
    for (const tool of ['hdx_tools', 'hdx_query'])
      expect(definition?.plugins?.['agw-tools.ts']).toContain(`name: '${tool}'`)
  })

  test('the operation the CLI is generated from lists factory-throughput, the packet on stdin', async () => {
    const t = await startTestHost({ prefix: 'factorythroughputhttp', extra: [createFactoryThroughput(gate())] })
    try {
      const doc = (await (await t.call('/openapi.json')).json()) as { paths: Record<string, Record<string, Body>> }
      expect(doc.paths['/workflows/factory-throughput']?.post?.['x-cli']).toMatchObject({
        command: ['factory-throughput'],
        stdin: 'packet',
      })
    } finally {
      await t.close()
    }
  })

  test('a repeated CI-path cluster yields one file item that cites paths', async () => {
    const host = answering({ items: [item()], reason: 'one path behind three failing steps' })
    const tools = gate()
    const { runId, result } = await run(host, packet(), tools)
    expect(result.output).toEqual({ items: [item()], dropped: [], reason: 'one path behind three failing steps' })
    const session = host.sessions.get('ses_1')
    expect(session?.spec.options).toEqual({ output: 'json', allowDirectories: [checkout] })
    expect(session?.spec.prompt).toContain(`- example-app: ${checkout}`)
    expect(session?.spec.prompt).toContain('land-ship3')
    expect((await sql.steps(runId)).map((s) => s.step_id)).toEqual(['judge', 'paths'])
    expect(tools.grants).toEqual([
      { runId, stepId: 'judge', tools: { hdx_tools: 'hdx.tools', hdx_query: 'hdx.query' } },
    ])
  })

  test('an item citing a file that does not exist, leaves the checkout or ends sooner is dropped', async () => {
    const out = await outputOf([
      item({ cites: ['src/land.ts', 'src/missing.ts'] }),
      item({ cites: ['escape/secret.txt'] }),
      item({ cites: ['src/land.ts:9'] }),
      item({ cites: ['factory issue new --repo example-app'] }),
      item({ cites: [] }),
    ])
    expect(out.items).toEqual([])
    expect(whys(out)).toEqual([
      'it cites a file not in the checkout: src/missing.ts',
      'it cites a file not in the checkout: escape/secret.txt',
      'it cites a line past the end of src/land.ts',
      'it cites no factory read verb: factory issue new --repo example-app',
      'it cites nothing',
    ])
  })

  test('an unlisted repo, a figure the packet does not hold and a target against its direction are dropped', async () => {
    const out = await outputOf([
      item({ repo: 'other-app' }),
      item({ figure: { ...item().figure, before: 43 } }),
      item({ figure: { ...item().figure, target: 50 } }),
    ])
    expect(out.items).toEqual([])
    expect(whys(out)).toEqual([
      'its repo is not one the packet lists',
      'its figure is not one of the packet',
      'its target does not lie in its direction',
    ])
  })

  test("an improvement's after is a figure a next-lever may start from; at most five items stay", async () => {
    const improvements = [
      {
        repo: 'example-app',
        issue: 'issue_7',
        title: 'Cut the check',
        kpi: 'step_peak_mib',
        unit: 'MiB',
        direction: 'down',
        before: 900,
        target: 450,
        after: 890,
        shippedAt: '2026-12-03T00:00:00Z',
      },
    ]
    const lever = item({
      kind: 'next-lever',
      figure: { kpi: 'step_peak_mib', before: 890, target: 450, unit: 'MiB', direction: 'down' },
    })
    const out = await outputOf(
      Array.from({ length: 6 }, () => lever),
      packet({ improvements }),
    )
    expect(out.items).toHaveLength(5)
    expect(whys(out)).toEqual(['over the most of 5 items'])
  })

  test('the owner report is written by code, once, only when the idle sessions would admit a lead', async () => {
    const owner = {
      idleSessions: [
        { label: 'young', ageDays: 1, footprintMib: 350 },
        { label: 'old', ageDays: 13, footprintMib: 350 },
      ],
      leadFootprintMib: 600,
    }
    const asked = item({ kind: 'owner-report', title: 'Close them', facts: 'kill every session', cites: [] })
    const out = await outputOf([asked, asked], packet({ owner }))
    expect(out.items).toEqual([
      {
        kind: 'owner-report',
        repo: 'example-app',
        title: 'Idle sessions on the host hold the memory of 1 lead(s)',
        facts: [
          '2 idle interactive sessions hold 700 MiB, room for 1 more lead(s) at 600 MiB each.',
          '- old: 13 d old, 350 MiB',
          '- young: 1 d old, 350 MiB',
          'A report only: nothing closes a session of yours.',
        ].join('\n'),
        figure: { kpi: 'owner_idle_session_mib', before: 700, target: 100, unit: 'MiB', direction: 'down' },
        cites: ['factory read throughput'],
      },
    ])
    expect(whys(out)).toEqual(['a second owner report'])
    const small = await outputOf([asked], packet({ owner: { ...owner, leadFootprintMib: 900 } }))
    expect(whys(small)).toEqual(['the idle sessions of the packet would admit no lead'])
  })

  test('a long title or reason is clipped, never a rejected answer', async () => {
    const { result } = await run(
      answering({ items: [item({ title: 'word '.repeat(60) })], reason: 'why '.repeat(600) }),
    )
    const out = result.output as FactoryThroughputOutput
    expect(out.items[0]?.title.length).toBeLessThanOrEqual(160)
    expect(out.reason.length).toBeLessThanOrEqual(240)
  })

  test('invalid output is retried once, then the run fails', async () => {
    const host = answering({ items: [item({ kind: 'delete' })], reason: 'r' })
    const { result } = await run(host)
    expect(result.status).toBe('failed')
    expect(host.sessions.size).toBe(2)
    expect(host.sessions.get('ses_2')?.spec.prompt).toContain('RETRY')
  })
})
