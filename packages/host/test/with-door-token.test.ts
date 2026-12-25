import { tempDir } from '@agent-workflows/testing/tmp'
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// scripts/with-door-token.sh, the wrapper of `make live-opencode` (fake HOME, fake tokens).
const script = join(import.meta.dir, '../../../scripts/with-door-token.sh')
const TOKEN = 'agw-opencode-token-0123456789abcdef-0123'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function run(content: string | null, env: Record<string, string> = {}) {
  const home = tempDir('agw-with-door-token-')
  dirs.push(home)
  const file = join(home, 'tokens')
  if (content !== null) writeFileSync(file, content)
  const proc = Bun.spawnSync(['/bin/sh', script, '/bin/sh', '-c', 'printf %s "$AGW_GATEWAY_TOOL_TOKEN"'], {
    env: { PATH: '/usr/bin:/bin', HOME: home, AGW_DOOR_CALLERS_FILE: file, ...env },
  })
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString(), file }
}

describe('with-door-token.sh', () => {
  test('an unset token is read from the agw-opencode line, CRLF and whitespace trimmed', () => {
    const r = run(`hermes=${'h'.repeat(64)}\r\n  agw-opencode =  ${TOKEN}  \r\n`)
    expect(r).toMatchObject({ code: 0, out: TOKEN, err: '' })
  })

  test('a token already set wins and the file is not needed', () => {
    expect(run(null, { AGW_GATEWAY_TOOL_TOKEN: 'mine' })).toMatchObject({ code: 0, out: 'mine', err: '' })
  })

  test('a missing file or line stops before the command, naming the file and the caller, never a value', () => {
    const other = 'hermes-secret-token-0123456789abcdef-0123'
    for (const content of [null, `hermes=${other}\n`, `# agw-opencode=${TOKEN}\n`, 'agw-opencode=  \n']) {
      const r = run(content)
      expect(r.code).toBe(78)
      expect(r.out).toBe('')
      expect(r.err).toContain(r.file)
      expect(r.err).toContain('agw-opencode')
      expect(r.err).not.toContain(other)
    }
  })
})
