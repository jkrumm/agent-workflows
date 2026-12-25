// scripts/verify.sh's quarantine check (section 6b), run by the real zsh with the journal query replaced by a stand-in.
// A failed query is a failure of the verify, never an empty count read as "no quarantined usage steps".
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeZsh, ZSH } from '@agent-workflows/testing/zsh'
import { expect, test } from 'bun:test'

const ROOT = join(import.meta.dir, '../../..')
const VERIFY = readFileSync(join(ROOT, 'scripts', 'verify.sh'), 'utf8')
const HEADER = VERIFY.slice(0, VERIFY.indexOf('for tool in'))
const SECTION = VERIFY.slice(VERIFY.indexOf('# 6b.'), VERIFY.indexOf('# 7. the host'))

/** The header, a journal stand-in answering `answer`, and section 6b, then a marker the run prints only if it got through. */
function run(journalBody: string) {
  const script = `${HEADER}
SCHEMA=usage
${journalBody}
${SECTION}
print "reached the end"
`
  const proc = Bun.spawnSync([ZSH, '-c', script], { env: { PATH: process.env.PATH ?? '', HOME: '/tmp' } })
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() }
}

describeZsh('verify.sh: the quarantine check', () => {
  test('a failed journal query fails the verify', () => {
    const result = run('journal() { return 1 }')
    expect(result.code).not.toBe(0)
    expect(result.out).not.toContain('reached the end')
    expect(result.out).not.toContain('no quarantined usage steps')
  })

  test('a count of zero says so', () => {
    const result = run('journal() { print -r -- "0|" }')
    expect(result.code).toBe(0)
    expect(result.out).toContain('no quarantined usage steps')
    expect(result.out).toContain('reached the end')
  })
})
