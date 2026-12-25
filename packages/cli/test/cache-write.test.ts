import { tempDir } from '@agent-workflows/testing/tmp'
import { expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../src/run.ts'
import { startFakeHost } from './fake-host.ts'

test('a contract cache that cannot be written is said on stderr, and the fetched contract is used', async () => {
  const dir = tempDir('agw-cache-')
  const host = await startFakeHost()
  // A file where the cache directory belongs, so every write below it fails.
  writeFileSync(join(dir, 'cache'), '')
  let out = ''
  let err = ''
  try {
    const code = await run(['llm', 'title', 'Release notes'], {
      env: { HOME: dir, XDG_CACHE_HOME: join(dir, 'cache'), AGW_URL: host.url, AGW_API_SECRET: host.secret },
      stdinIsTTY: true,
      stdoutIsTTY: false,
      readStdin: async () => '',
      out: (text) => {
        out += text
      },
      err: (text) => {
        err += text
      },
    })
    expect(err).toStartWith('agw: the contract cache was not written: ')
    expect(err.trim().split('\n')).toHaveLength(1)
    expect(code).toBe(0)
    expect(JSON.parse(out)).toHaveProperty('title')
  } finally {
    await host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
