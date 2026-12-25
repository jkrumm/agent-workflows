// A deploy restarts the host: the CLI waits it out (a refused connection sent nothing, so every command may wait) and
// retries a lost answer itself: with the key it already carries, or because a second send changes nothing. Black-box, as the conformance suite: spawn
// `bin/agw.ts` against a fake host that is down first and comes up later.
import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { restartBoundS } from '../src/config.ts'
import { type FakeHost, FIXTURE_WORKFLOWS, type RunStore, startFakeHost, type Workflow } from './fake-host.ts'

setDefaultTimeout(60_000)

const BIN = join(import.meta.dir, '..', 'bin', 'agw.ts')
const SECRET = 'conformance-secret-0123456789abcdef'
const HOST_LABEL = 'com.jkrumm.agent-workflows-host'

const SMOKE_PING: Workflow = {
  id: 'smoke.ping',
  summary: 'Answers pong',
  input: { type: 'object', properties: {} },
  outcome: () => ({ output: { title: 'pong' } }),
}

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A sandbox HOME; `deploying` writes the marker `scripts/deploy.sh` leaves when it stops the host on purpose. */
function sandbox({ deploying }: { deploying: boolean }) {
  const dir = tempDir('agw-restart-')
  dirs.push(dir)
  if (deploying) markRestart(dir, Math.floor(Date.now() / 1000))
  return dir
}

function markRestart(home: string, epoch: number) {
  const marks = join(home, '.local', 'state', 'devhost', 'deliberate-restart')
  mkdirSync(marks, { recursive: true })
  writeFileSync(join(marks, HOST_LABEL), `${epoch}\n`)
}

/**
 * A port below every common ephemeral range (Linux 32768+, macOS 49152+), probed free now. bind(0) draws from the
 * ephemeral range, which the parallel test files' fake hosts use: a port freed from there was taken by one of them, and
 * its 401 exits the ping 3. Nothing reserves the port after the probe; only a fixed-port listener could still take it.
 */
async function freePort(): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const port = 10_000 + Math.floor(Math.random() * 20_000)
    try {
      const probe = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response() })
      await probe.stop(true)
      return port
    } catch (error) {
      if (attempt === 50) throw error
    }
  }
}

function agw(
  home: string,
  url: string,
  args: string[],
  env: Record<string, string> = {},
  onStderr?: (soFar: string) => void,
) {
  const proc = Bun.spawn(['bun', BIN, ...args], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_CONFIG_HOME: join(home, 'config'),
      AGW_URL: url,
      AGW_API_SECRET: SECRET,
      ...env,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const readStderr = async () => {
    const decoder = new TextDecoder()
    let text = ''
    for await (const chunk of proc.stderr) {
      text += decoder.decode(chunk, { stream: true })
      onStderr?.(text)
    }
    return text
  }
  return (async () => {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), readStderr(), proc.exited])
    return { stdout, stderr, code }
  })()
}

interface ErrorLine {
  error: { kind: string; message: string; hint: string }
}
const lastJson = (text: string) => JSON.parse(text.trim().split('\n').at(-1) ?? '{}') as ErrorLine

describe('the restart bound', () => {
  const label = HOST_LABEL
  test('a deploy that marked its restart gets the full bound; a process that is just down gets at most 30 s', () => {
    const home = sandbox({ deploying: false })
    expect(restartBoundS({ HOME: home }, label)).toEqual({ boundS: 30, deploying: false })
    markRestart(home, Math.floor(Date.now() / 1000) - 5)
    expect(restartBoundS({ HOME: home }, label)).toEqual({ boundS: 90, deploying: true })
    markRestart(home, Math.floor(Date.now() / 1000) - 600)
    expect(restartBoundS({ HOME: home }, label)).toEqual({ boundS: 30, deploying: false })
  })

  test('AGW_RESTART_WAIT_S overrides the full bound; 0 never waits', () => {
    const home = sandbox({ deploying: true })
    expect(restartBoundS({ HOME: home, AGW_RESTART_WAIT_S: '200' }, label).boundS).toBe(200)
    expect(restartBoundS({ HOME: home, AGW_RESTART_WAIT_S: '10' }, label).boundS).toBe(10)
    expect(restartBoundS({ HOME: home, AGW_RESTART_WAIT_S: '0' }, label).boundS).toBe(0)
  })
})

describe('a host that is down when a call starts', () => {
  test('a ping and a workflow start started while it is down both finish with exit 0 and a clean stdout', async () => {
    const home = sandbox({ deploying: true })
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const pingWaits = Promise.withResolvers<void>()
    const echoWaits = Promise.withResolvers<void>()
    const onNotice = (resolve: () => void) => (stderr: string) => {
      if (stderr.includes('waiting\n')) resolve()
    }
    const ping = agw(home, url, ['smoke', 'ping'], {}, onNotice(pingWaits.resolve))
    const echo = agw(home, url, ['fixture', 'echo', 'hello'], {}, onNotice(echoWaits.resolve))
    // The host comes up once both calls say they wait; a call that ends without saying so fails the asserts below.
    await Promise.race([Promise.all([pingWaits.promise, echoWaits.promise]), ping, echo])
    const host = await startFakeHost({ port, workflows: [SMOKE_PING, ...FIXTURE_WORKFLOWS] })
    try {
      const [pinged, echoed] = await Promise.all([ping, echo])
      expect(pinged.code).toBe(0)
      expect(JSON.parse(pinged.stdout)).toMatchObject({ status: 'done', output: { title: 'pong' } })
      expect(pinged.stderr).toBe('host restarting, waiting\n')
      expect(echoed.code).toBe(0)
      expect(JSON.parse(echoed.stdout)).toMatchObject({ status: 'done', output: { echo: 'hello' } })
      expect(echoed.stderr).toBe('host restarting, waiting\n')
    } finally {
      await host.stop()
    }
  })

  test('a host that stays down fails with the unreachable error once the bound is spent, never with a may-have-started hint', async () => {
    const home = sandbox({ deploying: false })
    const url = `http://127.0.0.1:${await freePort()}`
    const started = Date.now()
    const result = await agw(home, url, ['fixture', 'deploy', '--target', 'x', '--commit'], { AGW_RESTART_WAIT_S: '2' })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(result.code).toBe(7)
    const { error } = lastJson(result.stderr)
    expect(error.kind).toBe('network')
    expect(error.message).toContain('host unreachable at')
    expect(error.hint).not.toContain('may have started')
    expect(result.stdout).toBe('')
  })

  test('AGW_RESTART_WAIT_S=0 fails at once', async () => {
    const home = sandbox({ deploying: true })
    const url = `http://127.0.0.1:${await freePort()}`
    const result = await agw(home, url, ['smoke', 'ping'], { AGW_RESTART_WAIT_S: '0' })
    expect(result.code).toBe(7)
    expect(result.stderr.trim().split('\n')).toHaveLength(1)
  })
})

describe('a start whose answer is lost', () => {
  const deploy = ['fixture', 'deploy', '--target', 'x', '--commit']
  const starts = (host: FakeHost) => host.requests.filter((r) => r.path === '/workflows/fixture/deploy')

  async function started(options: { lostAnswers?: number; refuseStarts?: { count: number; status: number } }) {
    const runs: RunStore = new Map()
    const host = await startFakeHost({ runs, ...options })
    const result = await agw(sandbox({ deploying: true }), host.url, deploy, { AGW_API_SECRET: host.secret })
    await host.stop()
    return { runs, host, result }
  }

  test('is retried by the CLI with the same idempotency key and yields one run', async () => {
    const { runs, host, result } = await started({ lostAnswers: 1 })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'done', output: { deployed: 'x' } })
    const keys = starts(host).map((r) => r.headers['idempotency-key'])
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toBeTruthy()
    expect(runs.size).toBe(1)
  })

  test('a host that is cut and then stays down still hands the key back: the first attempt may have landed', async () => {
    const runs: RunStore = new Map()
    const host = await startFakeHost({ runs, lostAnswers: 1, downAfterLost: true })
    const result = await agw(sandbox({ deploying: true }), host.url, deploy, {
      AGW_API_SECRET: host.secret,
      AGW_RESTART_WAIT_S: '2',
    })
    expect(result.code).toBe(7)
    const { error } = lastJson(result.stderr)
    expect(error.hint).toMatch(/^the run may have started; retry with --idempotency-key [0-9a-f-]{36}$/)
    expect(runs.size).toBe(1)
  })

  test('a 503 from a process that is up but not serving is retried the same way', async () => {
    const { runs, host, result } = await started({ refuseStarts: { count: 2, status: 503 } })
    expect(result.code).toBe(0)
    expect(starts(host)).toHaveLength(3)
    expect(runs.size).toBe(1)
  })

  test('a call with no key is retried too when the refusal says nothing ran', async () => {
    const host = await startFakeHost({ notRun: 2 })
    try {
      const result = await agw(sandbox({ deploying: true }), host.url, ['llm', 'title', 'Release notes'], {
        AGW_API_SECRET: host.secret,
      })
      expect(result.code).toBe(0)
      const calls = host.requests.filter((r) => r.method === 'POST')
      expect(calls).toHaveLength(3)
      expect(calls[0]?.headers['idempotency-key']).toBeUndefined()
    } finally {
      await host.stop()
    }
  })

  test('a start refused as not run until the bound is spent carries no may-have-started hint', async () => {
    const host = await startFakeHost({ notRun: 1000 })
    try {
      const result = await agw(sandbox({ deploying: true }), host.url, deploy, {
        AGW_API_SECRET: host.secret,
        AGW_RESTART_WAIT_S: '1',
      })
      expect(result.code).toBe(7)
      expect(lastJson(result.stderr).error.hint ?? '').not.toContain('may have started')
    } finally {
      await host.stop()
    }
  })

  test('a 500 is the request failing, not a restart: no retry, and the agent still gets the key to retry with', async () => {
    const host = await startFakeHost()
    try {
      const result = await agw(sandbox({ deploying: true }), host.url, ['fixture', 'boom'], {
        AGW_API_SECRET: host.secret,
      })
      expect(result.code).toBe(1)
      expect(lastJson(result.stderr).error.hint).toContain('the run may have started; retry with --idempotency-key')
      expect(host.requests.filter((r) => r.path === '/workflows/fixture/boom')).toHaveLength(1)
    } finally {
      await host.stop()
    }
  })
})

describe('a wait whose answer is lost', () => {
  const runId = 'run-still-going'
  const journal = (): RunStore =>
    new Map([
      [
        runId,
        {
          runId,
          workflowId: 'fixture.echo',
          endsAt: Date.now() + 3000,
          output: { echo: 'late' },
          cancelled: false,
          input: '',
        },
      ],
    ])
  const waits = (...hosts: FakeHost[]) =>
    hosts.flatMap((h) => h.requests.filter((r) => r.path === `/runs/${runId}/wait`))
  const askedS = (r: { headers: Record<string, string> }) => Number(/wait=(\d+)/.exec(r.headers.prefer ?? '')?.[1])

  for (const processes of [1, 2]) {
    test(`a held run wait that is cut is asked again for the time left and prints the result (${processes} process(es))`, async () => {
      const runs = journal()
      const host = await startFakeHost({ runs, lostWaits: 1 })
      const second = processes === 2 ? await startFakeHost({ runs, capabilities: false, workflows: [] }) : undefined
      try {
        const home = sandbox({ deploying: true })
        const env = {
          AGW_API_SECRET: host.secret,
          ...(second ? { AGW_PROCESSES: `audio=${second.url}` } : {}),
        }
        // Both contracts cached, as on a deployed machine: a process without one is never asked.
        await agw(home, host.url, ['--help'], env)
        const result = await agw(home, host.url, ['run', 'wait', runId], env)
        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ runId, status: 'done', output: { echo: 'late' } })
        const [first, repeat] = waits(host, ...(second ? [second] : []))
        expect(askedS(repeat!)).toBeLessThan(askedS(first!))
        if (second) expect(waits(second).length).toBeGreaterThan(0)
      } finally {
        await host.stop()
        await second?.stop()
      }
    })
  }

  test('a run wait cut by a deploy that changed both contracts refreshes each process once and prints the result', async () => {
    const runs = journal()
    const host = await startFakeHost({ runs, lostWaits: 1 })
    const audio = await startFakeHost({ runs, capabilities: false, workflows: [] })
    try {
      const home = sandbox({ deploying: true })
      const env = { AGW_API_SECRET: host.secret, AGW_PROCESSES: `audio=${audio.url}` }
      await agw(home, host.url, ['--help'], env)
      const pending = agw(home, host.url, ['run', 'wait', runId], env)
      // The new release serves both contracts while the host still holds the wait it is about to cut.
      while (!waits(host).length) await Bun.sleep(10)
      host.bumpVersion()
      audio.bumpVersion()
      const result = await pending
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ runId, status: 'done', output: { echo: 'late' } })
    } finally {
      await host.stop()
      await audio.stop()
    }
  })

  test('review covered is asked again, an llm title is sent once: the host would run and bill it twice', async () => {
    const covered: Workflow = {
      id: 'review.covered',
      summary: 'Covered',
      kind: 'capability',
      input: { type: 'object' },
    }
    const host = await startFakeHost({ workflows: [covered], lostAnswers: 1, lostCalls: 1 })
    const env = { AGW_API_SECRET: host.secret }
    const home = sandbox({ deploying: true })
    const sent = (path: string) => host.requests.filter((r) => r.method === 'POST' && r.path === path)
    try {
      const title = await agw(home, host.url, ['llm', 'title', 'Release notes'], env)
      expect(title.code).toBe(7)
      expect(sent('/llm/title')).toHaveLength(1)
      const read = await agw(home, host.url, ['review', 'covered'], env)
      expect(read.code).toBe(0)
      expect(sent('/workflows/review/covered')).toHaveLength(2)
    } finally {
      await host.stop()
    }
  })
})
