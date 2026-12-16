// scripts/deploy.sh's wait for door requests in flight before the switch, run by the real zsh with curl and sleep
// stubbed.
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeZsh, ZSH } from '@agent-workflows/testing/zsh'

const ROOT = join(import.meta.dir, '../../..')

/** Sources every function of deploy.sh; curl answers the host's `/health` with `inFlight` for the first `busy` probes. */
function waitDoorsIdle(busy: number, capSecs: number): string {
  const home = mkdtempSync(join(tmpdir(), 'agw-drain-deploy-'))
  const fns = readFileSync(join(ROOT, 'scripts', 'deploy.sh'), 'utf8').replace(/\nmain\s*$/, '\n')
  const script = `${fns}
curl() {
  [[ "\${@[-1]}" == *:7791/* ]] || { print -r -- '{"status":"ok"}'; return 0 }
  local n=$(( $(cat "$HOME/probes" 2>/dev/null || print 0) + 1 ))
  print $n > "$HOME/probes"
  if (( n <= BUSY )); then print -r -- '{"status":"ok","inFlight":2}'; else print -r -- '{"status":"ok"}'; fi
}
sleep() { command sleep 0.05 }
wait_doors_idle`
  try {
    const proc = Bun.spawnSync([ZSH, '-c', script], {
      env: { PATH: process.env.PATH ?? '', HOME: home, BUSY: String(busy), DOOR_DRAIN_SECS: String(capSecs) },
    })
    if (proc.exitCode !== 0) throw new Error(`zsh exited ${proc.exitCode}: ${proc.stderr.toString()}`)
    return proc.stdout.toString()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

describeZsh('deploy.sh door wait', () => {
  test('nothing in flight: no wait, no line', () => {
    expect(waitDoorsIdle(0, 30)).toBe('')
  })

  test('it waits until the door requests have ended', () => {
    const out = waitDoorsIdle(3, 30)
    expect(out).toContain('2 door request(s) in flight')
    expect(out).toContain('no door request in flight')
  })

  test('at the cap it switches anyway and says how many are left', () => {
    expect(waitDoorsIdle(10_000, 1)).toContain('2 door request(s) still in flight after 1s: switching anyway')
  })
})
