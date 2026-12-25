// The gateway part of scripts/verify.sh (sections 8 and 9), run by the real zsh against a stand-in gateway (Bun.serve)
// with psql and secrets-run replaced. The script's header (constants, fail/ok) and the sections are cut out of the file,
// so the rest of verify.sh (which needs the journal and the installed CLI) is not involved.
import { tempDir } from '@agent-workflows/testing/tmp'
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../../..')
import { describeZsh, ZSH } from '@agent-workflows/testing/zsh'
const VERIFY = readFileSync(join(ROOT, 'scripts', 'verify.sh'), 'utf8')
// The snippet below is not at verify.sh's path, so its sibling scripts are named from here.
const HEADER = VERIFY.slice(0, VERIFY.indexOf('for tool in')).replace(
  `SCRIPTS_DIR="\${0:A:h}"`,
  `SCRIPTS_DIR='${join(ROOT, 'scripts')}'`,
)
const SECTION = VERIFY.slice(VERIFY.indexOf('# 8. the gateway'), VERIFY.indexOf('# 9. the runs'))
const RUNS = VERIFY.slice(VERIFY.indexOf('# 9. the runs'), VERIFY.indexOf('\nprint "verify: PASS'))
const THROUGH_PASS = VERIFY.slice(VERIFY.indexOf('# 8. the gateway'))
const JOURNAL_STUB = `journal() { local sql=$1; shift; psql "$@" <<< "$sql" || fail "journal query failed"; }\n`
const OC_TOKEN = 'agw-opencode-token-0123456789abcdef-0123'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

type Request = { headers: Record<string, string>; body: unknown }
type Options = {
  pools?: string[] // x-agw-pool per call
  cacheRead?: number[] // usage.cache_read_input_tokens per call
  status?: number[]
  build?: string
  health?: Array<{ status: string; reasons?: string[] }> // /health answer per read, the last one repeats; default ok
  rows?: string[] // psql rows for usage.records (pipe separated)
  picks?: number
  runRows?: string[] // section 9: psql rows for the runs' usage.records (run_id|source|lane|billing|account|key|workflow|step|cost)
  healthPools?: Array<{ id: string; eligible: boolean }> // /health pools (section 9)
  synced?: Record<string, string> // section 9: the outbox query's answer per run id (steps|unsynced|errored), default 1|0|0
  doorTokens?: string
  only?: 'gateway' | 'runs' | 'both' // 'both': sections 8 and 9 through the PASS line
}

const DEFAULT_ROWS = [
  'req-1|api_credit|iu||0.0001|0|120|agw_workflow|agw',
  'req-2|api_credit|iu||0.00002|120|0|agw_workflow|agw',
  'req-3|api_key||personal|0.0001|0|0|agw_workflow|agw',
  'req-4|api_credit|iu||0.0001|0|0|agw_workflow|agw-opencode',
]
const DEFAULT_RUN_ROWS = [
  'run-1|gateway|agw_workflow|api_key||personal|smoke|title|0.00001',
  'run-2|gateway|agw_workflow|api_credit|iu||cap.llm.title|call|0.00002',
]
const lines = (rows: string[]) => rows.map((row) => `${row}\n`).join('')

/** A stand-in gateway: /health, and one answer per call from the per-call options; every call is recorded. */
function standInGateway(options: Options, requests: Request[]) {
  const { pools = ['iu', 'iu', 'iu-api', 'iu'], cacheRead = [0, 120, 0, 0], status = [200, 200, 200, 200] } = options
  const answers = options.health ?? [{ status: 'ok' }]
  let reads = 0
  const health = {
    version: 'x',
    build: options.build ?? 'b1',
    pools: options.healthPools ?? [{ id: 'iu', eligible: true }],
  }
  return Bun.serve({
    port: 0,
    // Loopback only: on macOS a wildcard bind can share its port with another process's 127.0.0.1 bind, which then takes the requests.
    hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/health') {
        const answer = answers[Math.min(reads++, answers.length - 1)]
        return Response.json({ ...health, ...answer }, { status: answer?.reasons?.includes('ledger') ? 503 : 200 })
      }
      const n = requests.length
      requests.push({ headers: Object.fromEntries(request.headers), body: await request.json() })
      return Response.json(
        { usage: { cache_read_input_tokens: cacheRead[n] ?? 0 } },
        {
          status: status[n] ?? 200,
          headers: { 'x-agw-request-id': `req-${n + 1}`, 'x-agw-pool': pools[n] ?? 'iu' },
        },
      )
    },
  })
}

/** The fake HOME: data files, the CLI env file, the psql rows and the stand-in secrets-run and psql. */
function writeHome(home: string, root: string, options: Options) {
  mkdirSync(join(root, 'data'), { recursive: true })
  writeFileSync(join(root, 'data', 'gateway-build'), 'b1\n')
  writeFileSync(
    join(root, 'data', 'door-tokens'),
    options.doorTokens ?? `hermes=${'h'.repeat(64)}\n agw-opencode = ${OC_TOKEN}\r\n`,
  )
  mkdirSync(join(home, '.config', 'agw'), { recursive: true })
  writeFileSync(join(home, '.config', 'agw', 'env'), 'AGW_URL=http://127.0.0.1:7791\nAGW_API_SECRET=the-secret\n')
  writeFileSync(join(home, 'rows'), lines(options.rows ?? DEFAULT_ROWS))
  writeFileSync(join(home, 'run-rows'), lines(options.runRows ?? DEFAULT_RUN_ROWS))
  for (const run of ['run-1', 'run-2'])
    writeFileSync(join(home, `synced-${run}`), `${options.synced?.[run] ?? '1|0|0'}\n`)
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  stub('secrets-run', '#!/bin/sh\necho usage-password\n')
  // psql: the picks query (it names gateway_picks) answers a count, the runs query (it binds runs) the run rows, the
  // records query the rows; the -v bindings are logged.
  stub(
    'psql',
    `#!/bin/sh\necho "$*" >> "$HOME/psql-args"\nsql=$(cat)\nid=$(printf '%s\\n' "$@" | sed -n 's/^id=//p')\ncase "$sql" in *gateway_picks*) echo ${options.picks ?? 4} ;; *argo_synced_at*) cat "$HOME/synced-$id" ;; *":'runs'"*) cat "$HOME/run-rows" ;; *) cat "$HOME/rows" ;; esac\n`,
  )
}

// Section 9 alone needs what section 8 leaves behind: the gateway's /health and the usage query.
const RUNS_PRELUDE = `run_health=$(curl -fsS "$GATEWAY_URL/health"); usage_password=p
usage_q() { local sql=$1; shift; PGPASSWORD=p psql "$@" <<< "$sql" || fail "usage query failed"; }
${JOURNAL_STUB}`

async function verify(options: Options = {}) {
  const requests: Request[] = []
  const server = standInGateway(options, requests)
  const home = tempDir('agw-verify-gateway-')
  cleanups.push(() => {
    void server.stop(true)
    rmSync(home, { recursive: true, force: true })
  })
  const root = join(home, '.agent-workflows')
  writeHome(home, root, options)
  const bodies = {
    gateway: SECTION,
    runs: `${RUNS_PRELUDE}${RUNS}`,
    both: `${JOURNAL_STUB}audio_run=run-audio\n${THROUGH_PASS}`,
  }
  const body = bodies[options.only ?? 'gateway']
  const script = `${HEADER}\npsql_err=$(mktemp); agw_err=$(mktemp); door_body=$(mktemp); run_id=run-1; cap_id=run-2\n${body}\nprint "verify: gateway part done"\n`
  const proc = Bun.spawn([ZSH, '-c', script], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      AGW_ROOT: root,
      AGW_GATEWAY_URL: `http://127.0.0.1:${server.port}`,
      GATEWAY_POLL_SECS: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out, err, requests, home }
}

describeZsh('verify.sh gateway section', () => {
  test('three calls, the shapes the brief names, and the usage rows: passes and prints ids and pool', async () => {
    const r = await verify()
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('credit pool iu, request req-1')
    expect(r.out).toContain('request req-2')
    expect(r.out).toContain('pool iu-api, request req-3')
    expect(r.out).toContain('request req-4')
    expect(r.out).toContain('req-4 agw_workflow as agw-opencode')
    expect(r.out).toContain('gateway part done')
    expect(r.requests).toHaveLength(4)
    expect(r.requests.map((request) => request.headers['x-api-key'])).toEqual([
      'the-secret',
      'the-secret',
      'the-secret',
      OC_TOKEN,
    ])
    expect(r.out + r.err).not.toContain(OC_TOKEN)
    for (const request of r.requests) {
      expect(request.headers['anthropic-version']).toBe('2023-06-01')
      expect(request.headers['x-agw-purpose']).toBe('verify')
      expect(request.headers['x-agw-session']).toMatch(/^verify-(oc-)?\d+$/)
      const body = request.body as {
        model: string
        max_tokens: number
        system: Array<{ text: string; cache_control: unknown }>
        messages: unknown
      }
      expect(body.model).toBe('haiku')
      expect(body.max_tokens).toBe(8)
      expect(body.system[0]?.cache_control).toEqual({ type: 'ephemeral' })
      expect(body.system[0]?.text.length).toBeGreaterThan(3000) // well past 700 tokens
      expect(body.messages).toEqual([{ role: 'user', content: 'Reply with OK.' }])
    }
    expect(r.requests.map((request) => request.headers['x-app'])).toEqual([undefined, undefined, 'cli', undefined])
    // The same session and the same body on the three cache calls (the cache needs the same prefix); agw-opencode its own.
    expect(new Set(r.requests.slice(0, 3).map((request) => request.headers['x-agw-session'])).size).toBe(1)
    expect(r.requests[3]?.headers['x-agw-session']).toMatch(/^verify-oc-\d+$/)
    expect(new Set(r.requests.map((request) => JSON.stringify(request.body))).size).toBe(1)
  })

  test('a build that differs from data/gateway-build fails naming both', async () => {
    const r = await verify({ build: 'other' })
    expect(r.code).toBe(1)
    expect(r.err).toContain('reports build other')
    expect(r.err).toContain('gateway-build says b1')
  })

  test('call 1 paid by IU, not a credit pool, fails', async () => {
    const r = await verify({ pools: ['iu-api', 'iu-api', 'iu-api'] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('not paid from a credit pool')
  })

  test('call 2 without a cache read fails', async () => {
    const r = await verify({ cacheRead: [0, 0, 0] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('read no cache')
  })

  test('call 2 on another pool fails', async () => {
    const r = await verify({ pools: ['iu', 'me', 'iu-api'] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('call 1 to iu')
  })

  test('call 3 (Claude-Code-shaped) that does not reach iu-api fails', async () => {
    const r = await verify({ pools: ['iu', 'iu', 'me'] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('not iu-api')
  })

  test('a non-200 names the call', async () => {
    const r = await verify({ status: [200, 502, 200] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('gateway call 2')
    expect(r.err).toContain('502')
  })

  test('a missing usage row names the request id', async () => {
    const r = await verify({
      rows: [
        'req-1|api_credit|iu||0.0001|0|120|agw_workflow|agw',
        'req-3|api_key||personal|0.0001|0|0|agw_workflow|agw',
        'req-4|api_credit|iu||0.0001|0|0|agw_workflow|agw-opencode',
      ],
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain('no usage.records row')
    expect(r.err).toContain('req-2')
  })

  test('wrong billing, account, cost or key are each named', async () => {
    const cases: Array<[string[], string]> = [
      [
        [
          'req-1|api_key||personal|0.1|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'expected api_credit',
      ],
      [
        [
          'req-1|api_credit|me||0.1|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'expected the pool iu',
      ],
      [
        [
          'req-1|api_credit|iu||0|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'expected > 0',
      ],
      [
        [
          'req-1|api_credit|iu||0.1|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_credit|iu||0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'expected api_key',
      ],
      [
        [
          'req-1|api_credit|iu||0.1|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_key||athena-team|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'expected personal',
      ],
    ]
    for (const [rows, message] of cases) {
      const r = await verify({ rows })
      expect(r.code).toBe(1)
      expect(r.err).toContain(message)
    }
  })

  test('cache columns of 0 fail naming the request id', async () => {
    const cases: Array<[string[], string]> = [
      [
        [
          'req-1|api_credit|iu||0.1|0|0|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
          'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'request req-1: cache_write_5m_tokens',
      ],
      [
        [
          'req-1|api_credit|iu||0.1|0|120|agw_workflow|agw',
          'req-2|api_credit|iu||0.1|0|120|agw_workflow|agw',
          'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
          'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
        ],
        'request req-2: cache_read_tokens',
      ],
    ]
    for (const [rows, message] of cases) {
      const r = await verify({ rows })
      expect(r.code).toBe(1)
      expect(r.err).toContain(message)
    }
  })

  test('call 1 that hit an existing cache passes', async () => {
    const r = await verify({
      rows: [
        'req-1|api_credit|iu||0.1|120|0|agw_workflow|agw',
        'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
        'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
        'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw-opencode',
      ],
    })
    expect(r.code).toBe(0)
  })

  test('a missing gateway_picks row fails', async () => {
    const r = await verify({ picks: 3 })
    expect(r.code).toBe(1)
    expect(r.err).toContain('gateway_picks has 3 of 4')
  })

  test('the agw-opencode call that lands in another lane, or as another caller, fails naming the request', async () => {
    const base = [
      'req-1|api_credit|iu||0.1|0|120|agw_workflow|agw',
      'req-2|api_credit|iu||0.1|120|0|agw_workflow|agw',
      'req-3|api_key||personal|0.1|0|0|agw_workflow|agw',
    ]
    const lane = await verify({ rows: [...base, 'req-4|api_credit|iu||0.1|0|0|other|agw-opencode'] })
    expect(lane.code).toBe(1)
    expect(lane.err).toContain("request req-4 (agw-opencode): lane 'other', expected agw_workflow")
    const caller = await verify({ rows: [...base, 'req-4|api_credit|iu||0.1|0|0|agw_workflow|agw'] })
    expect(caller.code).toBe(1)
    expect(caller.err).toContain('expected agw-opencode')
  })

  test('no agw-opencode line in door-tokens fails before any call', async () => {
    const r = await verify({ doorTokens: `hermes=${'h'.repeat(64)}\n# agw-opencode=${OC_TOKEN}\n` })
    expect(r.code).toBe(1)
    expect(r.err).toContain('no agw-opencode token in')
    expect(r.err).not.toContain(OC_TOKEN)
    expect(r.requests).toHaveLength(0)
  })
})

describeZsh('verify.sh with no eligible credit pool', () => {
  const noPool = { status: 'degraded', reasons: ['no-eligible-pool'] }
  const healthPools = [{ id: 'iu', eligible: false, outReason: 'spend-limit' }]
  const iuRows = [
    'req-1|api_key||personal|0.0001|0|120|agw_workflow|agw',
    'req-2|api_key||personal|0.0001|0|120|agw_workflow|agw', // no cache read: IU does not guarantee one
    'req-3|api_key||personal|0.0001|0|0|agw_workflow|agw',
    'req-4|api_key||personal|0.0001|0|0|agw_workflow|agw-opencode',
  ]
  const iuRunRows = [
    'run-1|gateway|agw_workflow|api_key||personal|smoke|title|0.00001',
    'run-2|gateway|agw_workflow|api_key||personal|cap.llm.title|call|0.00002',
  ]
  const allOut: Options = {
    health: [noPool],
    healthPools,
    pools: ['iu-api', 'iu-api', 'iu-api', 'iu-api'],
    cacheRead: [0, 0, 0, 0],
    rows: iuRows,
    runRows: iuRunRows,
  }

  test('every pool out: passes through the PASS line and says what it skipped', async () => {
    const r = await verify({ ...allOut, only: 'both' })
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('verify: SKIP: credit-pool checks: no eligible credit pool (iu spend-limit)')
    expect(r.out).toContain('call 2 reading the cache')
    expect(r.out).toContain('req-1 and req-2 api_key personal on iu-api')
    expect(r.out).toContain('(credit-pool checks SKIPPED: no eligible credit pool)')
    expect(r.requests).toHaveLength(4)
  })

  test('a ledger reason, alone or beside no-eligible-pool, fails before any call', async () => {
    for (const reasons of [['ledger'], ['ledger', 'no-eligible-pool']]) {
      const r = await verify({ ...allOut, health: [{ status: 'degraded', reasons }] })
      expect(r.code).toBe(1)
      expect(r.err).toContain('gateway /health is not ok')
      expect(r.requests).toHaveLength(0)
    }
  })

  test('the last pool running out at call 1 skips; a ledger reason on that second read fails', async () => {
    const ranOut = await verify({ ...allOut, health: [{ status: 'ok' }, noPool] })
    expect(ranOut.code).toBe(0)
    expect(ranOut.out).toContain('verify: SKIP: credit-pool checks')
    const broke = await verify({ ...allOut, health: [noPool, { status: 'degraded', reasons: ['ledger'] }] })
    expect(broke.code).toBe(1)
    expect(broke.err).toContain('gateway /health is not ok')
  })

  test("a run the last pool paid before it ran out is judged against verify's first /health", async () => {
    const r = await verify({
      ...allOut,
      only: 'both',
      health: [{ status: 'ok' }, noPool],
      healthPools: [{ id: 'iu', eligible: true }],
      runRows: DEFAULT_RUN_ROWS,
    })
    expect(r.code).toBe(0)
  })

  test('a pool that came back and serves call 1 gets every credit-pool check', async () => {
    const r = await verify({ health: [noPool], cacheRead: [0, 0, 0, 0] })
    expect(r.code).toBe(1)
    expect(r.err).toContain('read no cache')
    expect(r.out).not.toContain('SKIP')
  })

  test('the calls must still be served by iu-api and recorded as api_key personal', async () => {
    const moved = await verify({ ...allOut, pools: ['iu-api', 'iu', 'iu-api', 'iu-api'] })
    expect(moved.code).toBe(1)
    expect(moved.err).toContain('call 1 to iu-api')
    const billed = await verify({ ...allOut, rows: [iuRows[0] ?? '', ...DEFAULT_ROWS.slice(1)] })
    expect(billed.code).toBe(1)
    expect(billed.err).toContain("request req-2: billing 'api_credit', expected api_key")
  })
})

describeZsh('verify.sh runs section', () => {
  const runs = (options: Options = {}) => verify({ ...options, only: 'runs' })

  test('a gateway row per run (api_key personal, api_credit on a listed pool) passes, bound to both run ids', async () => {
    const r = await runs()
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('run run-1: steps synced, 1 gateway row(s), all qualify (api_key personal, smoke/title')
    expect(r.out).toContain(
      'run run-2: steps synced, 1 gateway row(s), all qualify (api_credit on iu, cap.llm.title/call',
    )
    expect(readFileSync(join(r.home, 'psql-args'), 'utf8')).toContain('runs=run-1,run-2')
  })

  test('an agent-workflows row for a run fails, even beside a good gateway row', async () => {
    const r = await runs({
      runRows: [
        'run-1|gateway|agw_workflow|api_key||personal|smoke|title|0.1',
        'run-1|agent-workflows|agw_workflow|api_key||personal|smoke|title|0.1',
        'run-2|gateway|agw_workflow|api_key||personal|cap.llm.title|call|0.1',
      ],
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain("run run-1 has a source 'agent-workflows' row")
  })

  test('a run without a gateway row fails naming it', async () => {
    const r = await runs({ runRows: ['run-1|gateway|agw_workflow|api_key||personal|smoke|title|0.1'] })
    expect(r.code).toBe(1)
    expect(r.err).toContain("no usage.records row (source 'gateway') for run run-2")
  })

  test('each bad field is named', async () => {
    const good = 'run-2|gateway|agw_workflow|api_key||personal|cap.llm.title|call|0.1'
    const cases: Array<[string, string, Options['healthPools']?]> = [
      ['run-1|gateway|hermes|api_key||personal|smoke|title|0.1', "lane 'hermes', expected agw_workflow"],
      ['run-1|gateway|agw_workflow|api_key||athena-team|smoke|title|0.1', "api_key 'athena-team', expected personal"],
      ['run-1|gateway|agw_workflow|api_credit|me||smoke|title|0.1', "account 'me', not a pool /health lists (iu)"],
      [
        'run-1|gateway|agw_workflow|api_credit|iu||smoke|title|0.1',
        'but /health names no eligible pool',
        [{ id: 'iu', eligible: false }],
      ],
      ['run-1|gateway|agw_workflow|api_key||personal||title|0.1', 'lane_detail.workflow is not set'],
      ['run-1|gateway|agw_workflow|api_key||personal|smoke||0.1', 'lane_detail.step is not set'],
      ['run-1|gateway|agw_workflow|api_key||personal|smoke|title|', "cost_usd 'null', expected > 0"],
      ['run-1|gateway|agw_workflow|api_key||personal|smoke|title|0', "cost_usd '0', expected > 0"],
    ]
    for (const [row, message, healthPools] of cases) {
      const r = await runs({ runRows: [row, good], healthPools })
      expect(r.code).toBe(1)
      expect(r.err).toContain('run run-1: a gateway row does not qualify')
      expect(r.err).toContain(message)
    }
  })

  test('every gateway row must qualify: one good row beside a bad one fails', async () => {
    const r = await runs({
      runRows: [
        'run-1|gateway|agw_workflow|api_key||personal|smoke|title|0.1',
        'run-1|gateway|agw_workflow|api_key||personal|smoke||0.1',
        'run-2|gateway|agw_workflow|api_key||personal|cap.llm.title|call|0.1',
      ],
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain('run run-1: a gateway row does not qualify: lane_detail.step is not set')
  })

  test('"no agent-workflows row" is judged only after the outbox synced the run: unsynced steps fail, never pass', async () => {
    const unsynced = await runs({ synced: { 'run-2': '2|1|0' } })
    expect(unsynced.code).toBe(1)
    expect(unsynced.err).toContain('run run-2: 1 of 2 usage step(s) not synced by the host outbox (within 0s)')
    const errored = await runs({ synced: { 'run-1': '1|0|1' } })
    expect(errored.code).toBe(1)
    expect(errored.err).toContain('run run-1: 1 usage step(s) failed to sync')
    const none = await runs({ synced: { 'run-1': '0|0|0' } })
    expect(none.code).toBe(1)
    expect(none.err).toContain('run run-1 has no ended step with usage')
    expect(readFileSync(join(unsynced.home, 'psql-args'), 'utf8')).toContain('id=run-2')
  })
})
