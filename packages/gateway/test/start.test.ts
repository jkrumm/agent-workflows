import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { brotliCompressSync, constants, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { ConfigError, loadConfig } from '../src/config.ts'
import { Ledger } from '../src/ledger.ts'
import { resolveKeys, secretsRunReader } from '../src/secrets.ts'
import { decodeBody, UsageTee } from '../src/tee.ts'
import {
  DOOR_TOKEN,
  fakeUpstream,
  jsonBody,
  listening,
  pool,
  processEnv,
  silentLogger,
  spawnGateway,
  tempDir,
  writeJson,
  recordRow,
} from './support.ts'

let dir: ReturnType<typeof tempDir>
let doorFile: string
let accountsFile: string
let baseEnv: () => Record<string, string>

beforeEach(() => {
  dir = tempDir()
  const env = processEnv(dir.path, 'http://127.0.0.1:1/anthropic')
  doorFile = env.AGW_DOOR_CALLERS_FILE as string
  accountsFile = env.AGW_GATEWAY_ACCOUNTS_FILE as string
  baseEnv = () => {
    const { AGW_GATEWAY_PORT: _port, ...rest } = env
    return rest
  }
})

afterEach(() => dir.remove())

const MAIN = resolve(import.meta.dir, '..', 'src', 'main.ts')

const FAKE_SECRETS_RUN = `#!/bin/sh
case "$2" in
  op://good) echo "sk-real" ;;
  op://placeholder) echo "REPLACE_ME" ;;
  *) echo "sensitive noise" >&2; exit 3 ;;
esac
`

const problemsOf = (env: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(env)
  } catch (error) {
    if (error instanceof ConfigError) return error.problems
    throw error
  }
  return []
}

describe('config', () => {
  test('defaults and derived IU bases', () => {
    const config = loadConfig({ ...baseEnv(), IU_BASE_URL: 'https://iu.example/gw/anthropic/' })
    expect(config.port).toBe(7794)
    expect(config.ledgerPath).toBe(join(dir.path, 'state', 'ledger.sqlite'))
    expect(config.iu).toEqual({
      apiKey: 'fake-iu-key',
      anthropicBase: 'https://iu.example/gw/anthropic',
      root: 'https://iu.example/gw',
      origin: 'https://iu.example',
    })
    expect(config.build).toBe('dev')
    expect(config.usagePgUrl).toBeNull()
  })

  test('every problem is named at once and no value is echoed', () => {
    const problems = problemsOf({
      AGW_GATEWAY_PORT: 'many',
      AGW_API_SECRET: 'short-secret-value',
      IU_API_KEY: '',
      IU_BASE_URL: 'https://iu.example/openai',
      IU_KEY_ID: 'athena-team',
      AGW_GATEWAY_ACCOUNTS_FILE: join(dir.path, 'absent.json'),
      AGW_DOOR_CALLERS_FILE: join(dir.path, 'absent-door'),
    })
    const text = problems.join('\n')
    for (const name of [
      'AGW_GATEWAY_PORT',
      'AGW_GATEWAY_STATE_DIR',
      'AGW_API_SECRET',
      'IU_API_KEY',
      'IU_KEY_ID',
      'AGW_GATEWAY_ACCOUNTS_FILE',
      'door tokens',
    ]) {
      expect(text).toContain(name)
    }
    expect(text).not.toContain('short-secret-value')
    expect(text).not.toContain('athena-team')
  })

  test('IU_KEY_ID unset or personal is accepted', () => {
    expect(problemsOf(baseEnv())).toEqual([])
    expect(problemsOf({ ...baseEnv(), IU_KEY_ID: 'personal' })).toEqual([])
  })

  test('a door-token file of the wrong mode is refused, like the audio door', () => {
    chmodSync(doorFile, 0o644)
    expect(problemsOf(baseEnv()).join()).toContain('mode 0600')
  })

  test('a malformed registry is named', () => {
    writeJson(accountsFile, { accounts: { iu: { platform: { creditUsd: -1 } } } })
    expect(problemsOf(baseEnv()).join()).toContain('registry: account "iu"')
  })
})

describe('keys', () => {
  const read = (values: Record<string, string>) => (ref: string) => {
    const value = values[ref]
    return Promise.resolve(value === undefined ? { reason: 'nope' } : { value })
  }

  test('a failed ref disables that pool, logged without a value; a disabled pool is not read', async () => {
    const logger = silentLogger()
    const reads: string[] = []
    const { keys, adminKeys } = await resolveKeys({
      registry: [
        pool('iu', { apiKeyRef: 'op://a', adminKeyRef: 'op://aa' }),
        pool('me', { apiKeyRef: 'op://b', adminKeyRef: 'op://bb' }),
        pool('me2', { enabled: false, apiKeyRef: 'op://c' }),
      ],
      read: (ref) => {
        reads.push(ref)
        return read({ 'op://a': 'secret-api', 'op://aa': 'secret-admin' })(ref)
      },
      logger,
    })
    expect(keys.get('iu')).toBe('secret-api')
    expect(keys.get('me')).toBeUndefined()
    expect(adminKeys).toEqual(new Map([['iu', 'secret-admin']]))
    expect(reads).not.toContain('op://c')
    expect(logger.lines).toHaveLength(2)
    expect(JSON.stringify(logger.lines)).not.toContain('secret-')
  })

  test('secrets-run: a value, a REPLACE placeholder, a failure, a missing binary', async () => {
    const fake = join(dir.path, 'fake-secrets-run')
    writeFileSync(fake, FAKE_SECRETS_RUN, { mode: 0o755 })
    const read = secretsRunReader(fake)
    expect(await read('op://good')).toEqual({ value: 'sk-real' })
    expect(await read('op://placeholder')).toEqual({ reason: 'the ref holds a REPLACE placeholder' })
    expect(await read('op://other')).toEqual({ reason: `${fake} exited 3` })
    const absent = join(dir.path, 'absent')
    expect(await secretsRunReader(absent)('op://good')).toEqual({ reason: `${absent} is not on PATH` })
  })
})

describe('tee: Anthropic usage on a Claude 5.5 response', () => {
  const REAL = {
    input_tokens: 13,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    output_tokens: 4,
    output_tokens_details: { thinking_tokens: 0 },
    service_tier: 'standard',
    inference_geo: 'global',
    speed: 'standard',
  }
  const CACHED = {
    ...REAL,
    cache_creation_input_tokens: 1983,
    cache_read_input_tokens: 1983,
    cache_creation: { ephemeral_5m_input_tokens: 1983, ephemeral_1h_input_tokens: 0 },
    output_tokens_details: { thinking_tokens: 2 },
  }
  const json = (usage: object, wire?: 'anthropic' | 'openai') => {
    const tee = new UsageTee({ contentType: 'application/json', contentEncoding: null, wire })
    tee.push(new TextEncoder().encode(JSON.stringify({ type: 'message', model: 'm', usage })))
    return tee.finish().tokens
  }
  const stream = (usage: Record<string, unknown>, wire?: 'anthropic' | 'openai') => {
    const { output_tokens, output_tokens_details, ...start } = usage
    const events = [
      { type: 'message_start', message: { model: 'm', usage: { ...start, output_tokens: 1 } } },
      { type: 'message_delta', usage: { output_tokens, output_tokens_details } },
    ]
    const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: null, wire })
    tee.push(new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')))
    return tee.finish().tokens
  }
  const plain = {
    input: 13,
    output: 4,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning: 0,
  }
  const cached = {
    input: 13,
    output: 2,
    cacheRead: 1983,
    cacheWrite5m: 1983,
    cacheWrite1h: 0,
    reasoning: 2,
  }

  test('the real block: JSON and SSE, with the wire and without', () => {
    for (const wire of [undefined, 'anthropic'] as const) {
      expect(json(REAL, wire)).toEqual(plain)
      expect(stream(REAL, wire)).toEqual(plain)
    }
  })

  test('cache and thinking: columns are additive, output without thinking', () => {
    for (const wire of [undefined, 'anthropic'] as const) {
      expect(json(CACHED, wire)).toEqual(cached)
      expect(stream(CACHED, wire)).toEqual(cached)
    }
  })

  test('an OpenAI Responses block still reads as OpenAI', () => {
    const usage = {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 8,
      output_tokens_details: { reasoning_tokens: 3 },
    }
    const expected = { input: 6, output: 5, cacheRead: 4, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 3 }
    expect(json(usage)).toEqual(expected)
    expect(json(usage, 'openai')).toEqual(expected)
  })
})

describe('tee', () => {
  test('a gzip stream cut mid-way still yields the usage it held', () => {
    const text = `data: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 5 } } })}\n\n`
    const padded = `${text}data: ${JSON.stringify({ type: 'ping', pad: crypto.randomUUID().repeat(200) })}\n\n`
    const whole = gzipSync(padded)
    const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: 'gzip' })
    tee.push(whole.subarray(0, Math.floor(whole.length * 0.8)))
    const result = tee.finish()
    expect(result.tokens?.input).toBe(5)
    expect(result.model).toBe('m')
  })

  test('a copy past the limit is given up: no usage, the bytes still counted', () => {
    const tee = new UsageTee({ contentType: 'application/json', contentEncoding: null })
    const size = 65 * 1024 * 1024
    tee.push(new Uint8Array(size))
    expect(tee.finish()).toMatchObject({ usage: null, complete: false, bytesReceived: size })
  })

  test.each([
    ['gzip', (bytes: Uint8Array) => gzipSync(bytes, { level: 1 })],
    ['deflate', (bytes: Uint8Array) => deflateSync(bytes, { level: 1 })],
    [
      'br',
      (bytes: Uint8Array) =>
        brotliCompressSync(bytes, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 1, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length },
        }),
    ],
    ['zstd', (bytes: Uint8Array) => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })],
  ] as const)('a %s body that inflates past the limit is refused, not inflated', (encoding, compress) => {
    // Built as bytes at the cheapest compression level: the body only has to inflate past the limit, and a 65 MB string
    // compressed at each codec's default level held a test worker at hundreds of megabytes for the rest of the run.
    const bomb = compress(
      Buffer.concat([
        Buffer.from('{"usage":{"input_tokens":1,"output_tokens":1},"pad":"'),
        Buffer.alloc(65 * 1024 * 1024, 'x'),
        Buffer.from('"}'),
      ]),
    )
    expect(() => decodeBody(bomb, encoding)).toThrow()
    const tee = new UsageTee({ contentType: 'application/json', contentEncoding: encoding })
    tee.push(bomb)
    const result = tee.finish()
    expect(result).toMatchObject({ usage: null, complete: false, bytesReceived: bomb.byteLength })
  })

  describe('one SSE event past 1 MiB', () => {
    const start = `data: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 5 } } })}\n\n`
    const final = `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}\n\n`
    const encode = (text: string) => new TextEncoder().encode(text)
    const huge = (size: number) => `data: ${'x'.repeat(size)}`

    test('with no delimiter yet: parsing stops, what came before stands, the block is not complete', () => {
      const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: null })
      tee.push(encode(start))
      tee.push(encode(huge(512 * 1024)))
      tee.push(encode('x'.repeat(600 * 1024)))
      tee.push(encode(`\n\n${final}`))
      const result = tee.finish()
      expect(result.tokens).toMatchObject({ input: 5, output: 0 })
      expect(result.complete).toBe(false)
      expect(result.bytesReceived).toBeGreaterThan(1024 * 1024)
    })

    test('complete in one chunk: the same', () => {
      const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: null })
      tee.push(encode(`${start}${huge(2 * 1024 * 1024)}\n\n${final}`))
      expect(tee.finish()).toMatchObject({ complete: false, tokens: { input: 5, output: 0 } })
    })

    test('in an encoded stream: the same', () => {
      const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: 'gzip' })
      tee.push(gzipSync(`${start}${huge(2 * 1024 * 1024)}\n\n${final}`))
      expect(tee.finish()).toMatchObject({ complete: false, tokens: { input: 5, output: 0 } })
    })

    test('under it nothing changes', () => {
      const tee = new UsageTee({ contentType: 'text/event-stream', contentEncoding: null })
      tee.push(encode(`${start}${huge(1024 * 1024 - 16)}\n\n${final}`))
      expect(tee.finish()).toMatchObject({ complete: true, tokens: { input: 5, output: 7 } })
    })
  })

  test('a body under the limit still decodes', () => {
    const text = 'x'.repeat(1024 * 1024)
    expect(decodeBody(gzipSync(text), 'gzip').byteLength).toBe(text.length)
  })

  test('an undecodable copy is no usage, never an error', () => {
    const tee = new UsageTee({ contentType: 'application/json', contentEncoding: 'gzip' })
    tee.push(new TextEncoder().encode('not gzip'))
    expect(tee.finish()).toEqual({
      usage: null,
      tokens: null,
      model: null,
      streamError: false,
      complete: false,
      bytesReceived: 8,
    })
  })

  test('an unknown encoding throws from decodeBody; identity returns the bytes', () => {
    const bytes = new Uint8Array([1])
    expect(decodeBody(bytes, 'identity')).toBe(bytes)
    expect(() => decodeBody(bytes, 'snappy')).toThrow('unsupported')
  })
})

describe('process', () => {
  const started: Bun.Subprocess[] = []

  afterEach(() => {
    for (const proc of started) proc.kill('SIGKILL')
    started.length = 0
  })

  const spawn = (env: Record<string, string>) => {
    const proc = spawnGateway(env)
    started.push(proc)
    return proc
  }

  test('IU_KEY_ID=athena-team refuses to start: exit 78, the reason named', async () => {
    const proc = spawn({ ...baseEnv(), IU_KEY_ID: 'athena-team' })
    expect(await proc.exited).toBe(78)
    expect(await new Response(proc.stderr).text()).toContain('personal')
  })

  test('with no registry env and none under HOME the start is exit 78, naming the registry', async () => {
    const { AGW_GATEWAY_ACCOUNTS_FILE: _dropped, ...env } = baseEnv()
    const proc = spawn(env)
    expect(await proc.exited).toBe(78)
    expect(await new Response(proc.stderr).text()).toContain('account registry')
  })

  test('/health with no USAGE_PG_URL says the flush is off; SIGTERM exits clean', async () => {
    const proc = spawn({ ...baseEnv(), AGW_GATEWAY_PORT: '0', AGW_VERSION: '1.2.3', AGW_GATEWAY_BUILD: 'b42' })
    const port = await listening(proc)
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
    expect(health).toMatchObject({
      status: 'ok',
      version: '1.2.3',
      build: 'b42',
      pools: [],
      ledger: { unsynced: 0, quarantined: 0, oldestUnsyncedAt: null, flush: 'off' },
    })
    proc.kill('SIGTERM')
    expect(await proc.exited).toBe(0)
  })

  test('a start requeues what an earlier life quarantined, and /health counts it', async () => {
    mkdirSync(join(dir.path, 'state'))
    const seeded = new Ledger(join(dir.path, 'state', 'ledger.sqlite'))
    seeded.writeRecord(recordRow('refused'))
    seeded.settle(seeded.pending(1), { records: new Map([[1, '23514 check']]), picks: new Map() })
    seeded.close()
    const proc = spawn({ ...baseEnv(), AGW_GATEWAY_PORT: '0' })
    const port = await listening(proc)
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({
      ledger: { unsynced: 1, quarantined: 0, requeuedAtStart: 1 },
    })
  })

  test('a pool whose key is a REPLACE placeholder is disabled, the gateway still starts', async () => {
    const bin = join(dir.path, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'secrets-run'), FAKE_SECRETS_RUN, { mode: 0o755 })
    writeJson(accountsFile, {
      accounts: {
        good: { platform: { creditUsd: 100, cycleDay: 21, headroomUsd: 2, enabled: true, apiKeyRef: 'op://good' } },
        me2: {
          platform: { creditUsd: 100, cycleDay: null, headroomUsd: 2, enabled: true, apiKeyRef: 'op://placeholder' },
        },
      },
    })
    const proc = spawn({ ...baseEnv(), AGW_GATEWAY_PORT: '0', PATH: `${bin}:${process.env.PATH}` })
    const port = await listening(proc)
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { pools: unknown[] }
    expect(health.pools).toMatchObject([
      { id: 'good', keyResolved: true, eligible: true, reconcileError: 'admin-key-missing' },
      { id: 'me2', keyResolved: false, eligible: false },
    ])
    expect(JSON.stringify(health)).not.toContain('sk-real')
  })

  test('the single-file bundle boots from a directory with no source tree', async () => {
    const out = join(dir.path, 'release')
    const build = await Bun.build({ entrypoints: [MAIN], target: 'bun', outdir: out, naming: 'gateway.js' })
    expect(build.success).toBe(true)
    const inputs = await Bun.file(join(out, 'gateway.js')).text()
    // the bundle carries the route table: nothing is read from disk at run time
    expect(inputs).toContain('cheap.title')
    const proc = Bun.spawn(['bun', 'gateway.js'], {
      cwd: out,
      env: { PATH: process.env.PATH ?? '', ...baseEnv(), AGW_GATEWAY_PORT: '0', AGW_GATEWAY_BUILD: 'bundled' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    started.push(proc)
    const port = await listening(proc)
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({
      status: 'ok',
      build: 'bundled',
    })
  })

  test('a kill between the ledger write and the flush keeps the row on disk', async () => {
    const iu = fakeUpstream(() => Response.json({ model: 'm', usage: { input_tokens: 3, output_tokens: 4 } }))
    const proc = spawn({ ...baseEnv(), AGW_GATEWAY_PORT: '0', IU_BASE_URL: `${iu.url}/anthropic` })
    const port = await listening(proc)
    const init = jsonBody({ model: 'm', messages: [] })
    const response = await fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, {
      ...init,
      headers: { ...init.headers, 'x-api-key': DOOR_TOKEN },
    })
    await response.text()
    const requestId = response.headers.get('x-agw-request-id')
    proc.kill('SIGKILL')
    await proc.exited
    iu.stop()

    const ledger = new Ledger(join(dir.path, 'state', 'ledger.sqlite'))
    const { records } = ledger.pending(10)
    expect(records.map(({ row }) => row.source_id)).toEqual([requestId ?? ''])
    expect(records[0]?.row).toMatchObject({ input_tokens: 3, output_tokens: 4 })
    ledger.close()
  })
})
