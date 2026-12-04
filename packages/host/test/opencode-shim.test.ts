// scripts/opencode: the shim defaults OTEL_RESOURCE_ATTRIBUTES for a bare run and never overrides a caller's value. A
// stand-in binary under a throwaway HOME prints the variable it received.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, '../../../scripts/opencode')
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function run(opts: { marker?: string; env?: Record<string, string> }) {
  const home = mkdtempSync(join(tmpdir(), 'agw-opencode-shim-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, '.local/share/agent-workflows/opencode-bin/current/node_modules/.bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'opencode'), '#!/bin/sh\necho "attrs=[$OTEL_RESOURCE_ATTRIBUTES]"\n')
  chmodSync(join(bin, 'opencode'), 0o755)
  if (opts.marker !== undefined) {
    mkdirSync(join(home, '.config/secrets'), { recursive: true })
    writeFileSync(join(home, '.config/secrets/backend'), opts.marker)
  }
  const proc = Bun.spawn(['bash', SCRIPT, 'run'], {
    env: { PATH: '/usr/bin:/bin', HOME: home, ...opts.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { out, code }
}

const BASE = 'service.namespace=opencode,deployment.environment.name=prod'

describe('opencode shim', () => {
  test('unset on the mini (cache marker): prod defaults with host.name=mini', async () => {
    expect(await run({ marker: 'cache\n' })).toEqual({ out: `attrs=[${BASE},host.name=mini]\n`, code: 0 })
  })

  test('unset on the MacBook (op marker): host.name=macbook', async () => {
    expect((await run({ marker: 'op\n' })).out).toBe(`attrs=[${BASE},host.name=macbook]\n`)
  })

  test('empty counts as unset', async () => {
    expect((await run({ marker: 'cache', env: { OTEL_RESOURCE_ATTRIBUTES: '' } })).out).toBe(
      `attrs=[${BASE},host.name=mini]\n`,
    )
  })

  test('no marker or an unknown one: defaults without host.name', async () => {
    expect((await run({})).out).toBe(`attrs=[${BASE}]\n`)
    expect((await run({ marker: 'other' })).out).toBe(`attrs=[${BASE}]\n`)
  })

  test("a caller's value is kept untouched", async () => {
    const value = 'deployment.environment.name=dev,x=y'
    expect((await run({ marker: 'cache', env: { OTEL_RESOURCE_ATTRIBUTES: value } })).out).toBe(`attrs=[${value}]\n`)
  })
})
