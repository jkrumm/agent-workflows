// scripts/deploy.sh's gateway: the real script, run by the real zsh in a fake HOME with launchctl, curl, plutil and
// secrets-run replaced by stand-ins. The stand-in launchd keeps the loaded plists; the stand-in curl answers /health from
// the loaded plist's AGW_VERSION / AGW_GATEWAY_BUILD unless a process is marked unhealthy. What is asserted: a build
// that did not change leaves the gateway running, a changed one restarts and is awaited on `build`, a failed deploy
// that restarted it puts the previous build's directory back, a failure that did not touch it leaves it alone, and the
// build directories are immutable, deterministic and pruned without ever losing the live or the previous one.
import { tempDir } from '@agent-workflows/testing/tmp'
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../../..')
// Each test runs the real deploy.sh under zsh up to three times with stand-in launchctl and curl: seconds when idle, over
// 80 s at a load average of 40 on the mini. A hang guard, not a budget, far above the preload's 30 s default and with no
// shorter per-test override: a timeout kills the deploy mid-run, which fails as exit 143.
setDefaultTimeout(180_000)
import { describeZsh, ZSH } from '@agent-workflows/testing/zsh'
const NEW = 'a'.repeat(40)
const PREV = 'b'.repeat(40)
const HOST = 'com.jkrumm.agent-workflows-host'
const AUDIO = 'com.jkrumm.agent-workflows-audio'
const GATEWAY = 'com.jkrumm.agent-workflows-gateway'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// A stateful stand-in launchd: bootstrap loads a plist (a copy is kept), bootout unloads, print answers by state.
const FAKE_LAUNCHCTL = `#!/bin/sh
echo "$*" >> "$HOME/launchctl.log"
state="$HOME/launchd"
mkdir -p "$state"
case "$1" in
  bootstrap) label=$(basename "$3" .plist); cp "$3" "$state/$label.plist" ;;
  bootout) [ -f "$HOME/stuck/$(basename "$2")" ] || rm -f "$state/$(basename "$2").plist"
    # A test's signal, sent to the deploy (this launchctl's parent) as the unload returns.
    [ -f "$HOME/signal-on-bootout" ] && kill -"$(cat "$HOME/signal-on-bootout")" "$PPID" ;;
  print) [ -f "$state/$(basename "$2").plist" ] ;;
esac
`
// /health from the loaded plist: version = AGW_VERSION, build = AGW_GATEWAY_BUILD. A port with a file in $HOME/down is
// unreachable; the gateway also fails when its build is the one named in $HOME/bad-build.
const FAKE_CURL = `#!/bin/sh
url=""
for arg in "$@"; do url="$arg"; done
port=$(echo "$url" | sed -n 's|.*127.0.0.1:\\([0-9]*\\)/health|\\1|p')
[ -n "$port" ] || exit 22
case "$port" in 7791) label=${HOST} ;; 7792) label=${AUDIO} ;; 7794) label=${GATEWAY} ;; *) exit 22 ;; esac
plist="$HOME/launchd/$label.plist"
[ -f "$plist" ] || exit 7
[ ! -f "$HOME/down/$port" ] || exit 22
# One probe that times out, as on a loaded host: the file is used up by it.
[ ! -f "$HOME/flaky/$port" ] || { rm "$HOME/flaky/$port"; exit 28; }
val() { awk -v k="$1" '$0 ~ "<key>" k "</key>" { getline; gsub(/<[^>]*>|[ \\t]/, ""); print }' "$plist"; }
build=$(val AGW_GATEWAY_BUILD)
if [ "$port" = 7794 ]; then
  [ -f "$HOME/bad-build" ] && [ "$build" = "$(cat "$HOME/bad-build")" ] && exit 22
  echo "health 7794 ok" >> "$HOME/launchctl.log"
  printf '{"status":"ok","version":"%s","build":"%s"}' "$(val AGW_VERSION)" "$build"
else
  printf '{"status":"ok","version":"%s"}' "$(val AGW_VERSION)"
fi
`

type Setup = ReturnType<typeof setup>

/** A fake HOME with releases, the stand-ins on its PATH and a runner for the real deploy.sh at one sha. */
function setup() {
  const home = tempDir('agw-deploy-gateway-')
  dirs.push(home)
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  stub('launchctl', FAKE_LAUNCHCTL)
  stub('curl', FAKE_CURL)
  // ExitTimeOut: 120 unless a test writes $HOME/exit-timeout (a stuck unload then costs seconds, not minutes).
  stub('plutil', '#!/bin/sh\n[ "$1" = "-extract" ] && { cat "$HOME/exit-timeout" 2>/dev/null || echo 120; }\nexit 0\n')
  stub('secrets-run', '#!/bin/sh\necho test-secret\n')
  const aw = join(home, '.agent-workflows')
  const release = (sha: string, gatewayMarker: string) => {
    const dir = join(aw, 'releases', sha)
    mkdirSync(join(dir, 'deploy'), { recursive: true })
    for (const label of [HOST, AUDIO, GATEWAY]) {
      cpSync(join(ROOT, 'deploy', `${label}.plist.template`), join(dir, 'deploy', `${label}.plist.template`))
    }
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    cpSync(join(ROOT, 'scripts', 'launch-gateway.sh'), join(dir, 'scripts', 'launch-gateway.sh'))
    cpSync(join(ROOT, '.env.gateway.tpl'), join(dir, '.env.gateway.tpl'))
    mkdirSync(join(dir, 'packages', 'host', 'src'), { recursive: true })
    for (const file of ['door-tokens.ts', 'auth.ts']) {
      cpSync(join(ROOT, 'packages', 'host', 'src', file), join(dir, 'packages', 'host', 'src', file))
    }
    mkdirSync(join(dir, 'packages', 'gateway', 'src'), { recursive: true })
    writeFileSync(join(dir, 'packages', 'gateway', 'src', 'main.ts'), `console.log(${JSON.stringify(gatewayMarker)})\n`)
    writeFileSync(join(dir, '.complete'), '')
    return dir
  }
  const plist = (label: string) => join(home, 'Library', 'LaunchAgents', `${label}.plist`)
  const launchctlLog = () =>
    existsSync(join(home, 'launchctl.log')) ? readFileSync(join(home, 'launchctl.log'), 'utf8') : ''
  const loadedPlist = (label: string) => {
    const file = join(home, 'launchd', `${label}.plist`)
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }
  const data = (name: string) => {
    const file = join(aw, 'data', name)
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : null
  }
  const markDown = (port: number) => {
    mkdirSync(join(home, 'down'), { recursive: true })
    writeFileSync(join(home, 'down', String(port)), '')
  }
  /** Runs the real deploy.sh as release `sha` (the re-exec already done), returning its exit code and output. */
  const deploy = (sha: string) => {
    const proc = Bun.spawnSync([ZSH, join(ROOT, 'scripts', 'deploy.sh')], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        AGW_DEPLOY_SHA: sha,
        AGW_DEPLOY_REEXEC: '1',
        HEALTH_WAIT_SECS: '3',
        PROBE_INTERVAL_S: '1', // the gap probe's pace: coarse here, five stand-in curls a second only add load
      },
    })
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
  }
  return { home, aw, release, plist, launchctlLog, loadedPlist, data, markDown, deploy, stub }
}

/** The pids whose command line names `script`: a deploy and its forked probe share it. */
const pidsOf = (script: string) =>
  Bun.spawnSync(['ps', '-axo', 'pid=,command='])
    .stdout.toString()
    .split('\n')
    .filter((line) => line.includes(script))
    .map((line) => Number.parseInt(line, 10))

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (!done() && Date.now() < deadline) await Bun.sleep(100)
  return done()
}

/** A first deploy of PREV (gateway marker `old`), then NEW is exported with `fresh`: ready to deploy NEW. */
function liveThenNew(old: string, fresh: string): Setup & { oldBuild: string } {
  const t = setup()
  t.release(PREV, old)
  const first = t.deploy(PREV)
  expect(first.code).toBe(0)
  const oldBuild = t.data('gateway-build') as string
  expect(oldBuild).toMatch(/^[0-9a-f]{16}$/)
  t.release(NEW, fresh)
  writeFileSync(join(t.home, 'launchctl.log'), '')
  return { ...t, oldBuild }
}

const touches = (log: string, label: string, verb: string) =>
  log.split('\n').filter((line) => line.startsWith(`${verb} `) && line.includes(label)).length

/**
 * Host and audio bootstraps that came after a gateway bootstrap with no healthy gateway probe in between (the stand-in
 * curl logs `health 7794 ok`). Empty means the gateway was always healthy before host and audio started.
 */
function startedBeforeGateway(log: string): string[] {
  let gatewayPending = false
  const early: string[] = []
  for (const line of log.split('\n')) {
    if (line.startsWith('bootstrap ') && line.includes(GATEWAY)) gatewayPending = true
    else if (line === 'health 7794 ok') gatewayPending = false
    else if (gatewayPending && line.startsWith('bootstrap ')) early.push(line)
  }
  return early
}
const sha256 = (file: string) => new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex')

describeZsh('deploy.sh gateway: the restart rule', () => {
  test('the first deploy builds, installs and starts the gateway beside host and audio', () => {
    const t = setup()
    t.release(PREV, 'v1')
    const result = t.deploy(PREV)
    expect(result.code).toBe(0)
    const build = t.data('gateway-build') as string
    const dir = join(t.aw, 'gateway', build)
    for (const file of ['gateway.js', 'launch-gateway.sh', '.env.gateway.tpl', 'plist.template', '.complete']) {
      expect(existsSync(join(dir, file))).toBe(true)
    }
    const rendered = readFileSync(t.plist(GATEWAY), 'utf8')
    expect(rendered).not.toMatch(/__[A-Z_]+__/)
    expect(rendered).not.toContain('dotfiles')
    expect(rendered).not.toContain('AGW_GATEWAY_ACCOUNTS_FILE')
    expect(rendered).toContain(`${dir}/launch-gateway.sh`)
    expect(rendered).not.toContain(join(t.aw, 'releases'))
    for (const expected of [
      '<key>AGW_GATEWAY_PORT</key>\n    <string>7794</string>',
      `<key>AGW_GATEWAY_BUILD</key>\n    <string>${build}</string>`,
      `<key>AGW_VERSION</key>\n    <string>${PREV}</string>`,
      `<string>${join(t.aw, 'data', 'door-tokens')}</string>`,
      `<string>${join(t.aw, 'data', 'gateway')}</string>`,
      '<key>ExitTimeOut</key>\n  <integer>120</integer>',
    ]) {
      expect(rendered).toContain(expected)
    }
    expect(t.data('gateway-previous-build')).toBeNull()
    expect(result.out).toContain('gateway build')
    // The CLI's process list stays host-relative: the gateway serves no capability.
    expect(readFileSync(join(t.home, '.config', 'agw', 'env'), 'utf8')).toContain(
      'AGW_PROCESSES=audio=http://127.0.0.1:7792\n',
    )
    expect(readFileSync(join(t.home, '.config', 'agw', 'env'), 'utf8')).not.toContain('7794')
  })

  test('an unchanged build, loaded and healthy: the gateway is never booted out, host and audio restart', () => {
    const t = liveThenNew('v1', 'v1')
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    expect(result.out).toContain(`gateway unchanged (build ${t.oldBuild}), not restarted`)
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootout')).toBe(0)
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(0)
    expect(touches(log, HOST, 'bootout')).toBe(1)
    expect(touches(log, HOST, 'bootstrap')).toBe(1)
    expect(touches(log, AUDIO, 'bootstrap')).toBe(1)
    expect(t.data('gateway-build')).toBe(t.oldBuild)
    expect(t.data('deployed-sha')).toBe(NEW)
    // Still the plist of the first deploy: it points at the build directory, which no release prune can remove.
    expect(t.loadedPlist(GATEWAY)).toContain(`<string>${PREV}</string>`)
  })

  test('a changed build is stopped, started and awaited on its build; the old build becomes the previous one', () => {
    const t = liveThenNew('v1', 'v2')
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    const build = t.data('gateway-build') as string
    expect(build).not.toBe(t.oldBuild)
    expect(t.data('gateway-previous-build')).toBe(t.oldBuild)
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootout')).toBe(1)
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(1)
    expect(t.loadedPlist(GATEWAY)).toContain(`<string>${build}</string>`)
    expect(t.loadedPlist(GATEWAY)).toContain(join(t.aw, 'gateway', build))
    expect(existsSync(join(t.aw, 'gateway', t.oldBuild, '.complete'))).toBe(true)
    expect(result.out).not.toContain('gateway unchanged')
  })

  test('a restarted gateway is stopped after host and audio and started (and healthy) before them', () => {
    const t = liveThenNew('v1', 'v2')
    expect(t.deploy(NEW).code).toBe(0)
    const lines = t.launchctlLog().split('\n')
    const at = (verb: string, label: string) => lines.findIndex((l) => l.startsWith(`${verb} `) && l.includes(label))
    expect(at('bootout', GATEWAY)).toBeGreaterThan(at('bootout', HOST))
    expect(at('bootout', GATEWAY)).toBeGreaterThan(at('bootout', AUDIO))
    expect(at('bootstrap', GATEWAY)).toBeLessThan(at('bootstrap', HOST))
    expect(at('bootstrap', GATEWAY)).toBeLessThan(at('bootstrap', AUDIO))
  })

  test('a gateway that never becomes healthy: host and audio are never bootstrapped, forward or in the rollback', () => {
    const t = liveThenNew('v1', 'v2')
    t.markDown(7794) // the previous build cannot answer either
    const result = t.deploy(NEW)
    expect(result.code).toBe(1)
    const bootstraps = t
      .launchctlLog()
      .split('\n')
      .filter((l) => l.startsWith('bootstrap '))
    // The new gateway, then the previous build in the rollback; host and audio never, on either release.
    expect(bootstraps).toHaveLength(2)
    for (const line of bootstraps) expect(line).toContain(GATEWAY)
    expect(result.err).toContain(`not healthy at ${NEW.slice(0, 12)}: gateway\n`)
    expect(result.err).toContain(`gateway back to build ${t.oldBuild}`)
    expect(result.err).toContain('ROLLBACK FAILED: the gateway')
    expect(result.err).toContain('host and audio were not started')
  })

  test('forward path and rollback: host and audio are bootstrapped only after the gateway answered healthy', () => {
    const forward = liveThenNew('v1', 'v2')
    expect(forward.deploy(NEW).code).toBe(0)
    expect(touches(forward.launchctlLog(), GATEWAY, 'bootstrap')).toBe(1)
    expect(startedBeforeGateway(forward.launchctlLog())).toEqual([])

    // The new host never answers: the rollback puts the previous gateway build back first, then host and audio.
    const t = liveThenNew('v1', 'v2')
    t.stub(
      'curl',
      `#!/bin/sh\nfor a in "$@"; do url="$a"; done\nif echo "$url" | grep -q ':7791/'; then grep -q '<string>${NEW}</string>' "$HOME/launchd/${HOST}.plist" 2>/dev/null && exit 22; fi\nexec ${join(t.home, '.local', 'bin', 'curl.real')} "$@"\n`,
    )
    writeFileSync(join(t.home, '.local', 'bin', 'curl.real'), FAKE_CURL)
    chmodSync(join(t.home, '.local', 'bin', 'curl.real'), 0o755)
    const result = t.deploy(NEW)
    expect(result.code).toBe(1)
    expect(result.err).toContain('rollback OK')
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(2)
    expect(touches(log, HOST, 'bootstrap')).toBe(2)
    expect(startedBeforeGateway(log)).toEqual([])
    expect(t.loadedPlist(GATEWAY)).toContain(join(t.aw, 'gateway', t.oldBuild))
    expect(t.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
  })

  test('a redeploy of the live sha that fails starts the gateway first again, and host and audio only after it is healthy', () => {
    const t = setup()
    t.release(PREV, 'v1')
    expect(t.deploy(PREV).code).toBe(0)
    // Same sha again with a changed door-tokens file (the gateway restarts); the host never answers this time.
    writeFileSync(
      join(t.aw, 'data', 'door-tokens'),
      `${readFileSync(join(t.aw, 'data', 'door-tokens'), 'utf8')}extra=${'e'.repeat(64)}\n`,
    )
    writeFileSync(join(t.home, 'launchctl.log'), '')
    t.markDown(7791)
    const result = t.deploy(PREV)
    expect(result.code).toBe(1)
    expect(result.err).toContain('starting every process again from its plist')
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(2)
    expect(touches(log, HOST, 'bootstrap')).toBe(2)
    expect(startedBeforeGateway(log)).toEqual([])
    expect(result.err).toContain('up again: audio gateway; down: host')
  })

  test('an unchanged build restarts anyway when the deploy added a caller to door-tokens; the digest is recorded', () => {
    const t = liveThenNew('v1', 'v1')
    const file = join(t.aw, 'data', 'door-tokens')
    const kept = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('modelpick='))
      .join('\n')
    writeFileSync(file, kept)
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    expect(result.out).toContain(`gateway build ${t.oldBuild} unchanged, restarted anyway: ${file} differs`)
    expect(result.out).toContain('(added modelpick)')
    expect(result.out).not.toContain('not restarted')
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootout')).toBe(1)
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(1)
    expect(t.data('gateway-build')).toBe(t.oldBuild)
    expect(t.data('gateway-previous-build')).toBeNull()
    expect(readFileSync(file, 'utf8')).toMatch(/\nmodelpick=[0-9a-f]{64}\n$/)
    expect(t.data('gateway-door-tokens')).toBe(sha256(file))
    // The next deploy with the same file and build leaves it running.
    writeFileSync(join(t.home, 'launchctl.log'), '')
    expect(t.deploy(NEW).out).toContain(`gateway unchanged (build ${t.oldBuild}), not restarted`)
    expect(touches(t.launchctlLog(), GATEWAY, 'bootstrap')).toBe(0)
  })

  test('a deploy that died after appending (or a hand rotation) still restarts the gateway on the next deploy', () => {
    const t = liveThenNew('v1', 'v1')
    const file = join(t.aw, 'data', 'door-tokens')
    expect(t.data('gateway-door-tokens')).toBe(sha256(file))
    // The lines are already there, nothing is added by this deploy: only the record says the gateway never read them.
    const rotated = readFileSync(file, 'utf8').replace(/^oc=.*$/m, `oc=${'f'.repeat(64)}`)
    writeFileSync(file, rotated)
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    expect(result.out).toContain(`gateway build ${t.oldBuild} unchanged, restarted anyway: ${file} differs`)
    expect(result.out).not.toContain('(added')
    expect(touches(t.launchctlLog(), GATEWAY, 'bootstrap')).toBe(1)
    expect(t.data('gateway-door-tokens')).toBe(sha256(file))
  })

  test('no record yet (the first deploy with it) restarts an unchanged gateway once', () => {
    const t = liveThenNew('v1', 'v1')
    rmSync(join(t.aw, 'data', 'gateway-door-tokens'))
    expect(t.deploy(NEW).out).toContain('restarted anyway')
    expect(touches(t.launchctlLog(), GATEWAY, 'bootstrap')).toBe(1)
  })

  test('one failed health probe of the unchanged gateway does not restart it', () => {
    const t = liveThenNew('v1', 'v1')
    mkdirSync(join(t.home, 'flaky'), { recursive: true })
    writeFileSync(join(t.home, 'flaky', '7794'), '')
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    expect(existsSync(join(t.home, 'flaky', '7794'))).toBe(false)
    expect(result.out).toContain(`gateway unchanged (build ${t.oldBuild}), not restarted`)
    expect(touches(t.launchctlLog(), GATEWAY, 'bootstrap')).toBe(0)
  })

  test('the same build but not loaded, or not healthy, is restarted and the deploy says which', () => {
    const notLoaded = liveThenNew('v1', 'v1')
    rmSync(join(notLoaded.home, 'launchd', `${GATEWAY}.plist`))
    const gone = notLoaded.deploy(NEW)
    expect(gone.code).toBe(0)
    expect(gone.out).toContain('restarting the gateway: it is not loaded')
    expect(touches(notLoaded.launchctlLog(), GATEWAY, 'bootstrap')).toBe(1)

    const unhealthy = liveThenNew('v1', 'v1')
    unhealthy.markDown(7794)
    // The gateway never answers, so the deploy fails: what matters is that it was restarted rather than trusted.
    const result = unhealthy.deploy(NEW)
    expect(touches(unhealthy.launchctlLog(), GATEWAY, 'bootout')).toBeGreaterThanOrEqual(1)
    expect(result.code).toBe(1)
    expect(result.out).toContain(`restarting the gateway: no ok /health at build ${unhealthy.oldBuild} in 3 probes`)
  })
})

describeZsh('deploy.sh gateway: rollback', () => {
  test('a gateway that never becomes healthy rolls all three back; the gateway boots the previous build directory', () => {
    const t = liveThenNew('v1', 'v2')
    // Whatever build the new gateway has is bad: find it by deploying the same source into a scratch home first.
    const probe = setup()
    probe.release(NEW, 'v2')
    probe.deploy(NEW)
    writeFileSync(join(t.home, 'bad-build'), probe.data('gateway-build') as string)

    const result = t.deploy(NEW)
    expect(result.code).toBe(1)
    expect(result.err).toContain('rolling back to')
    expect(result.err).toContain(`gateway back to build ${t.oldBuild}`)
    expect(result.err).toContain('rollback OK')
    // Everything is back: the previous release's host and audio, the previous build's gateway.
    expect(t.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
    expect(t.loadedPlist(AUDIO)).toContain(`<string>${PREV}</string>`)
    expect(t.loadedPlist(GATEWAY)).toContain(join(t.aw, 'gateway', t.oldBuild))
    expect(t.loadedPlist(GATEWAY)).toContain(`<key>AGW_GATEWAY_BUILD</key>\n    <string>${t.oldBuild}</string>`)
    expect(t.data('gateway-build')).toBe(t.oldBuild)
    expect(t.data('deployed-sha')).toBe(PREV)
  })

  test('a host failure on a deploy that left the gateway running does not touch the gateway', () => {
    const t = liveThenNew('v1', 'v1')
    const sha = NEW
    // The new host never answers; the audio process and the unchanged gateway are fine. The rollback is the host's.
    t.stub(
      'curl',
      `#!/bin/sh\nfor a in "$@"; do url="$a"; done\nif echo "$url" | grep -q ':7791/'; then grep -q '<string>${sha}</string>' "$HOME/launchd/${HOST}.plist" 2>/dev/null && exit 22; fi\nexec ${join(t.home, '.local', 'bin', 'curl.real')} "$@"\n`,
    )
    writeFileSync(join(t.home, '.local', 'bin', 'curl.real'), FAKE_CURL)
    chmodSync(join(t.home, '.local', 'bin', 'curl.real'), 0o755)
    const result = t.deploy(sha)
    expect(result.code).toBe(1)
    expect(result.out).toContain(`gateway unchanged (build ${t.oldBuild}), not restarted`)
    const log = t.launchctlLog()
    expect(touches(log, GATEWAY, 'bootout')).toBe(0)
    expect(touches(log, GATEWAY, 'bootstrap')).toBe(0)
    expect(result.err).toContain('rolling back to')
    expect(t.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
    expect(t.loadedPlist(GATEWAY)).not.toBeNull()
    expect(t.data('gateway-build')).toBe(t.oldBuild)
  })

  test('a first gateway that never becomes healthy has its plist removed, and host and audio roll back', () => {
    // PREV is live from before the gateway existed: only its deployed-sha is recorded, no gateway build.
    const u = setup()
    u.release(PREV, 'v1')
    mkdirSync(join(u.aw, 'data'), { recursive: true })
    writeFileSync(join(u.aw, 'data', 'deployed-sha'), PREV)
    u.release(NEW, 'v1')
    u.markDown(7794)
    const result = u.deploy(NEW)
    expect(result.code).toBe(1)
    expect(result.err).toContain('no previous gateway build')
    expect(existsSync(u.plist(GATEWAY))).toBe(false)
    expect(u.loadedPlist(GATEWAY)).toBeNull()
    expect(u.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
    expect(u.data('gateway-build')).toBeNull()
  })

  test('a process stuck loaded after the bootout wait: the ones that unloaded come back from their plists, the deploy names both', () => {
    const t = liveThenNew('v1', 'v2')
    mkdirSync(join(t.home, 'stuck'), { recursive: true })
    writeFileSync(join(t.home, 'stuck', GATEWAY), '')
    writeFileSync(join(t.home, 'exit-timeout'), '-8') // unload wait: -8 + 10 = 2 s
    const result = t.deploy(NEW)
    expect(result.code).toBe(1)
    expect(result.err).toContain('still loaded after 2s: com.jkrumm.agent-workflows-gateway')
    expect(result.err).toContain(
      'restored from their plists: up host audio; did not come back healthy none; stuck loaded gateway',
    )
    expect(result.err).toContain('a process is still loaded')
    // Host and audio run the live release again, from the plists the first deploy rendered; nothing new was rendered.
    expect(t.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
    expect(t.loadedPlist(AUDIO)).toContain(`<string>${PREV}</string>`)
    expect(touches(t.launchctlLog(), HOST, 'bootstrap')).toBe(1)
    expect(touches(t.launchctlLog(), GATEWAY, 'bootstrap')).toBe(0)
    expect(t.data('deployed-sha')).toBe(PREV)
    expect(t.data('gateway-build')).toBe(t.oldBuild)
  })

  test('a live sha whose release lost its .complete marker is refused before anything is stopped', () => {
    const t = liveThenNew('v1', 'v2')
    rmSync(join(t.aw, 'releases', PREV, '.complete'))
    const result = t.deploy(NEW)
    expect(result.code).toBe(1)
    expect(result.err).toContain('has no .complete marker')
    expect(result.err).toContain('Nothing was stopped')
    // No launchctl call at all: nothing booted out, nothing bootstrapped, the live processes untouched.
    expect(t.launchctlLog().trim()).toBe('')
    for (const label of [HOST, AUDIO, GATEWAY]) {
      expect(t.loadedPlist(label)).not.toBeNull()
      expect(existsSync(t.plist(label))).toBe(true)
    }
    expect(t.loadedPlist(HOST)).toContain(`<string>${PREV}</string>`)
    expect(t.data('deployed-sha')).toBe(PREV)
  })
})

/** Runs build_gateway / prune_gateway_builds from the real script, with the stand-ins on PATH. */
function functions(t: Setup, body: string) {
  const fns = readFileSync(join(ROOT, 'scripts', 'deploy.sh'), 'utf8').replace(/\nmain\s*$/, '\n')
  const proc = Bun.spawnSync([ZSH, '-c', `${fns}\n${body}`], { env: { PATH: process.env.PATH ?? '', HOME: t.home } })
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
}

describeZsh('deploy.sh gateway: bookkeeping', () => {
  test('the gateway build is recorded before deployed-sha', () => {
    const script = readFileSync(join(ROOT, 'scripts', 'deploy.sh'), 'utf8')
    const main = script.slice(script.indexOf('\nmain() {'))
    expect(main.indexOf('write_atomic "$GW_BUILD_FILE"')).toBeGreaterThan(0)
    expect(main.indexOf('write_atomic "$GW_BUILD_FILE"')).toBeLessThan(main.indexOf('write_atomic "$SHA_FILE"'))
    expect(main.indexOf('write_atomic "$GW_PREV_FILE"')).toBeLessThan(main.indexOf('write_atomic "$SHA_FILE"'))
  })
})

describeZsh('deploy.sh gateway: the build directory', () => {
  test('the bundle is deterministic: two builds of one release, and of the same source in another release path', () => {
    const t = setup()
    const a = t.release('1'.repeat(40), 'same')
    const b = t.release('2'.repeat(40), 'same')
    const bundle = (release: string) => {
      const out = join(t.home, `out-${Math.random().toString(36).slice(2)}.js`)
      const proc = Bun.spawnSync(['bun', 'build', '--target=bun', '--outfile', out, 'packages/gateway/src/main.ts'], {
        cwd: release,
      })
      expect(proc.exitCode).toBe(0)
      return readFileSync(out)
    }
    expect(bundle(a).equals(bundle(a))).toBe(true)
    expect(bundle(a).equals(bundle(b))).toBe(true)
    // And the id the script derives is the same for both releases.
    const idOf = (release: string) => functions(t, `build_gateway ${release}; print -r -- $GW_BUILD`).out.trim()
    expect(idOf(a)).toMatch(/^[0-9a-f]{16}$/)
    expect(idOf(a)).toBe(idOf(b))
  })

  test('the id changes with each input: bundle, launcher, env template, plist template', () => {
    const t = setup()
    const base = t.release('1'.repeat(40), 'one')
    const idOf = (release: string) => functions(t, `build_gateway ${release}; print -r -- $GW_BUILD`).out.trim()
    const baseId = idOf(base)
    const variants: Array<[string, string]> = [
      ['packages/gateway/src/main.ts', 'console.log("two")\n'],
      ['scripts/launch-gateway.sh', '# changed\n'],
      ['.env.gateway.tpl', '# changed\n'],
      [`deploy/${GATEWAY}.plist.template`, '<!-- changed -->\n'],
    ]
    const seen = new Set([baseId])
    variants.forEach(([file, extra], index) => {
      const sha = String(index + 3).repeat(40)
      const release = t.release(sha, 'one')
      const path = join(release, file)
      writeFileSync(path, file.endsWith('main.ts') ? extra : readFileSync(path, 'utf8') + extra)
      const id = idOf(release)
      expect(id).toMatch(/^[0-9a-f]{16}$/)
      seen.add(id)
    })
    expect(seen.size).toBe(5)
  })

  test('a complete build is immutable; an incomplete one is rebuilt', () => {
    const t = setup()
    const release = t.release('1'.repeat(40), 'one')
    const id = functions(t, `build_gateway ${release}; print -r -- $GW_BUILD`).out.trim()
    const dir = join(t.aw, 'gateway', id)
    writeFileSync(join(dir, 'marker'), 'kept')
    functions(t, `build_gateway ${release}`)
    expect(readFileSync(join(dir, 'marker'), 'utf8')).toBe('kept')

    rmSync(join(dir, '.complete'))
    functions(t, `build_gateway ${release}`)
    expect(existsSync(join(dir, 'marker'))).toBe(false)
    expect(existsSync(join(dir, '.complete'))).toBe(true)
    expect(existsSync(join(dir, 'gateway.js'))).toBe(true)
  })

  test('a release without the gateway entry is refused before anything is stopped', () => {
    const t = setup()
    const release = t.release('1'.repeat(40), 'one')
    rmSync(join(release, 'packages', 'gateway'), { recursive: true })
    const result = functions(t, `build_gateway ${release}`)
    expect(result.code).toBe(1)
    expect(result.err).toContain('this release has no gateway')
  })

  test('prune keeps the newest three builds plus the live and the previous one, and nothing else', () => {
    const t = setup()
    const root = join(t.aw, 'gateway')
    const names = Array.from({ length: 7 }, (_, i) => String(i).repeat(16))
    // names[0] is the oldest. The live build is the second oldest, the previous the oldest: both are older than the newest 3.
    names.forEach((name, i) => {
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(join(root, name, '.complete'), '')
      const when = new Date(Date.now() - (names.length - i) * 3600_000)
      utimesSync(join(root, name), when, when)
    })
    mkdirSync(join(root, '9'.repeat(16)), { recursive: true }) // incomplete: left alone
    mkdirSync(join(root, 'notabuild'), { recursive: true }) // not a build id: left alone
    const live = names[1] as string
    const previous = names[0] as string
    const result = functions(t, `prune_gateway_builds ${live} ${previous}`)
    expect(result.code).toBe(0)
    const left = readdirSync(root).sort()
    expect(left).toEqual([...names.slice(4), live, previous, '9'.repeat(16), 'notabuild'].sort())
  })

  test('prune with nothing recorded removes only what is older than the newest three', () => {
    const t = setup()
    const root = join(t.aw, 'gateway')
    for (let i = 0; i < 5; i++) {
      const name = String(i).repeat(16)
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(join(root, name, '.complete'), '')
      const when = new Date(Date.now() - (5 - i) * 3600_000)
      utimesSync(join(root, name), when, when)
    }
    expect(functions(t, `prune_gateway_builds "" ""`).code).toBe(0)
    expect(readdirSync(root).sort()).toEqual(['2'.repeat(16), '3'.repeat(16), '4'.repeat(16)])
  })
})

// --- a deploy that cannot change a running process restarts nothing; a restart that does happen reports its gap

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']

/** The clone the deploy diffs in (`$AW/repo`), with one commit per entry: path → content. Returns the shas, oldest first. */
function commits(t: Setup, steps: Record<string, string>[]): string[] {
  const repo = join(t.aw, 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(['git', ...GIT, ...args], { cwd: repo })
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${proc.stderr.toString()}`)
    return proc.stdout.toString().trim()
  }
  git('init', '-q', '-b', 'master')
  return steps.map((files, i) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true })
      writeFileSync(join(repo, path), content)
    }
    git('add', '-A')
    git('commit', '-q', '-m', `c${i}`)
    return git('rev-parse', 'HEAD')
  })
}

const BASE = { 'packages/host/src/main.ts': 'v1', 'docs/concept.md': 'v1', 'README.md': 'v1' }

/** A live deploy of the first commit, then the second one deployed. */
function deployTwo(second: Record<string, string>) {
  const t = setup()
  const [first, next] = commits(t, [BASE, second]) as [string, string]
  t.release(first, 'v1')
  expect(t.deploy(first).code).toBe(0)
  writeFileSync(join(t.home, 'launchctl.log'), '')
  t.release(next, 'v1') // only a full deploy uses it: a skipped one builds nothing
  return { t, first, next, result: t.deploy(next) }
}

describeZsh('deploy.sh: a deploy that cannot change a running process', () => {
  test('a docs-only diff stops and starts nothing, records the sha as deployed and leaves running-sha', () => {
    const { t, first, next, result } = deployTwo({
      'docs/concept.md': 'v2',
      'docs/evals/new.md': 'x',
      'README.md': 'v2',
    })
    expect(result.code).toBe(0)
    expect(result.out).toContain('nothing restarted')
    const log = t.launchctlLog()
    expect(log).not.toContain('bootout')
    expect(log).not.toContain('bootstrap')
    expect(t.data('deployed-sha')).toBe(next)
    expect(t.data('running-sha')).toBe(first)
    // The processes still run the first release; verify reads running-sha for that.
    expect(t.loadedPlist(HOST)).toContain(first)
  })

  test('a test file, a test directory and CI config are inert too', () => {
    const { t, result } = deployTwo({
      'packages/host/src/main.test.ts': 'x',
      'packages/host/test/new.ts': 'x',
      '.github/workflows/ci.yml': 'x',
    })
    expect(result.out).toContain('nothing restarted')
    expect(t.launchctlLog()).not.toContain('bootout')
  })

  test('the next deploy diffs against what runs, not against the last recorded sha: a runtime change after a skipped one restarts', () => {
    const t = setup()
    const [first, docs, code] = commits(t, [
      BASE,
      { 'docs/concept.md': 'v2' },
      { 'packages/host/src/main.ts': 'v2' },
    ]) as [string, string, string]
    t.release(first, 'v1')
    expect(t.deploy(first).code).toBe(0)
    expect(t.deploy(docs).out).toContain('nothing restarted')
    t.release(code, 'v1')
    writeFileSync(join(t.home, 'launchctl.log'), '')
    const result = t.deploy(code)
    expect(result.code).toBe(0)
    expect(touches(t.launchctlLog(), HOST, 'bootout')).toBe(1)
    expect(t.data('running-sha')).toBe(code)
    expect(t.data('deployed-sha')).toBe(code)
    expect(t.data('previous-sha')).toBe(first)
  })

  test.each([
    ['source', { 'packages/host/src/main.ts': 'v2' }],
    ['an agent prompt, which the host reads at boot', { 'agents/check/AGENTS.md': 'v2' }],
    ['a markdown file a package reads', { 'packages/capabilities/playbook/core.md': 'v2' }],
    ['the deploy script', { 'scripts/deploy.sh': 'v2' }],
  ])('%s restarts the processes in full', (_name, change) => {
    const { t, next, result } = deployTwo(change)
    expect(result.code).toBe(0)
    expect(result.out).not.toContain('nothing restarted')
    expect(touches(t.launchctlLog(), HOST, 'bootout')).toBe(1)
    expect(t.data('running-sha')).toBe(next)
    expect(t.data('deployed-sha')).toBe(next)
  })

  test('a process that is not healthy takes the full deploy even for a docs-only diff', () => {
    const t = setup()
    const [first, next] = commits(t, [BASE, { 'docs/concept.md': 'v2' }]) as [string, string]
    t.release(first, 'v1')
    expect(t.deploy(first).code).toBe(0)
    t.release(next, 'v1')
    t.markDown(7792)
    writeFileSync(join(t.home, 'launchctl.log'), '')
    const result = t.deploy(next)
    expect(result.out).toContain('audio is not healthy')
    expect(result.out).not.toContain('nothing restarted')
    expect(touches(t.launchctlLog(), HOST, 'bootout')).toBeGreaterThanOrEqual(1) // the stand-in audio never answers: it rolls back
  })

  test('a diff the clone cannot read, or no running sha at all, is a full deploy', () => {
    const t = setup()
    t.release(PREV, 'v1')
    expect(t.deploy(PREV).code).toBe(0)
    t.release(NEW, 'v1')
    writeFileSync(join(t.home, 'launchctl.log'), '')
    expect(t.deploy(NEW).code).toBe(0)
    expect(touches(t.launchctlLog(), HOST, 'bootout')).toBe(1)
  })

  test('verify reads running-sha: the host reports the sha it was started for, and deployed-sha is origin/master', () => {
    const script = readFileSync(join(ROOT, 'scripts', 'verify.sh'), 'utf8')
    expect(script).toContain('RUNNING_FILE="$ROOT/data/running-sha"')
    expect(script).toContain('[[ "$version" == "$running" ]]')
    expect(script).toContain('== "ok $running"')
  })
})

describeZsh('deploy.sh: which paths are inert', () => {
  test.each([
    ['docs/concept.md', true],
    ['docs/evals/2026-11-02-claude-seats.md', true],
    ['README.md', true],
    ['AGENTS.md', true],
    ['REVIEW.md', true],
    ['packages/host/README.md', true],
    ['packages/host/src/review/README.md', true],
    ['packages/host/src/main.test.ts', true],
    ['packages/host/test/support.ts', true],
    ['.github/workflows/ci.yml', true],
    ['.bun-test-timings.json', true],
    ['agents/check/AGENTS.md', false],
    ['agents/check/skills/run-step/SKILL.md', false],
    ['agents/check/agent.json', false],
    ['packages/capabilities/playbook/core.md', false],
    ['packages/audio/src/workflows/podcast/show-bible.md', false],
    ['packages/testing/src/gateway.ts', false],
    ['packages/host/src/main.ts', false],
    ['scripts/deploy.sh', false],
    ['deploy/com.jkrumm.agent-workflows-host.plist.template', false],
    ['bun.lock', false],
    ['Makefile', false],
  ])('%s is inert: %p', (path, inert) => {
    const t = setup()
    const result = functions(t, `is_inert_path '${path}' && print inert || print runtime`)
    expect(result.out.trim()).toBe(inert ? 'inert' : 'runtime')
  })

  test('runtime_changes lists only the paths that can change a process, none for an empty diff, and fails on an unknown sha', () => {
    const t = setup()
    const [a, b, c] = commits(t, [
      BASE,
      { 'docs/concept.md': 'v2', 'packages/host/src/main.ts': 'v2' },
      { 'docs/concept.md': 'v3' },
    ]) as [string, string, string]
    const repo = join(t.aw, 'repo')
    expect(functions(t, `runtime_changes ${repo} ${a} ${b}`).out.trim()).toBe('packages/host/src/main.ts')
    expect(functions(t, `runtime_changes ${repo} ${b} ${c}`).out.trim()).toBe('')
    expect(functions(t, `runtime_changes ${repo} ${a} ${a}`).code).toBe(0)
    expect(functions(t, `runtime_changes ${repo} ${a} ${'f'.repeat(40)}`).code).toBe(1)
  })
})

describeZsh('deploy.sh: the gap report', () => {
  test('a process that was up, did not answer and answered again has its gap printed; one that never came back says so', () => {
    const t = setup()
    const probe = join(t.home, 'probe')
    writeFileSync(
      probe,
      [
        '100.0 host up',
        '100.0 audio up',
        '100.0 gateway down', // down when the probe began: no gap to report
        '103.5 host down',
        '103.9 audio down',
        '110.9 host up',
        '111.4 gateway up',
      ]
        .join('\n')
        .concat('\n'),
    )
    const result = functions(
      t,
      `curl() { [[ "$*" == *7792* ]] && print 000 || print 200 }; PROBE_FILE=${probe}; DATA_DIR=${t.home}; GAPS_LOG=${t.home}/gaps.log; probe_report ${NEW}`,
    )
    expect(result.code).toBe(0)
    expect(result.out).toContain("gap (the time a process's /health did not answer): host 7.4s audio still-down")
    expect(readFileSync(join(t.home, 'gaps.log'), 'utf8')).toContain(`${NEW.slice(0, 12)} host 7.4s audio still-down`)
  })

  test('a restart stamps each stop and each healthy with the seconds since the switch began', () => {
    const t = liveThenNew('v1', 'v2')
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    for (const process of ['host', 'audio', 'gateway']) {
      expect(result.out).toMatch(new RegExp(`\\[deploy\\] \\d+\\.\\ds ${process} stopped`))
      expect(result.out).toMatch(new RegExp(`\\[deploy\\] \\d+\\.\\ds ${process} healthy`))
    }
  })
})

describeZsh('deploy.sh: the gap probe never outlives its deploy', () => {
  test.each(['SIGKILL', 'SIGTERM', 'SIGHUP', 'SIGINT'] as const)(
    '%s mid-switch leaves no probe behind',
    async (signal) => {
      const t = liveThenNew('v1', 'v2')
      // A copy of the script, so its command line is this test's own.
      const script = join(t.home, 'deploy.sh')
      cpSync(join(ROOT, 'scripts', 'deploy.sh'), script)
      t.markDown(7791) // the deploy stays in its health wait, the probe running
      const proc = Bun.spawn([ZSH, script], {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: t.home,
          AGW_DEPLOY_SHA: NEW,
          AGW_DEPLOY_REEXEC: '1',
          HEALTH_WAIT_SECS: '5',
        },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      try {
        expect(await until(() => t.launchctlLog().includes('bootstrap ') && pidsOf(script).length >= 2, 60_000)).toBe(
          true,
        )
        proc.kill(signal)
        await proc.exited
        await until(() => pidsOf(script).length === 0, 30_000)
        expect(pidsOf(script)).toEqual([])
        // The switch ignores HUP, INT, TERM and PIPE: the deploy ran on to its failed rollback and cleaned up. Only
        // SIGKILL stops it mid-switch, and it leaves the lock for the next deploy to take.
        expect(existsSync(join(t.aw, 'data', 'deploy.lock'))).toBe(signal === 'SIGKILL')
      } finally {
        proc.kill('SIGKILL')
        for (const pid of pidsOf(script)) process.kill(pid, 'SIGKILL')
      }
    },
  )

  test('a probe ends at its hard limit while its deploy still runs', () => {
    const t = setup()
    const proc = functions(
      t,
      `DATA_DIR=$HOME; PROBE_LIMIT_SECS=1; PROBE_INTERVAL_S=0.1; curl() { print 200 }; probe_start
sleep 3; kill -0 $PROBE_PID 2>/dev/null && print alive || print ended; probe_stop`,
    )
    expect(proc.out.trim()).toBe('ended')
  })
})

describeZsh('deploy.sh: the switch ignores signals, and a lock without its pid is held', () => {
  test.each(['TERM', 'PIPE'] as const)('a %s after the first bootout does not stop the switch', (signal) => {
    const t = liveThenNew('v1', 'v2')
    writeFileSync(join(t.home, 'signal-on-bootout'), signal)
    const result = t.deploy(NEW)
    expect(result.code).toBe(0)
    // Both processes were started again after the signal, and the release is recorded.
    const bootstrapped = t
      .launchctlLog()
      .split('\n')
      .filter((line) => line.startsWith('bootstrap '))
    expect(bootstrapped.some((line) => line.endsWith(t.plist(HOST)))).toBe(true)
    expect(bootstrapped.some((line) => line.endsWith(t.plist(AUDIO)))).toBe(true)
    expect(t.data('deployed-sha')).toBe(NEW)
  })

  test('a reader that goes away at the first unload does not stop the switch', () => {
    const t = liveThenNew('v1', 'v2')
    // The deploy's stdout is a pipe whose reader exits once the host is stopped: the next print fails (no SIGPIPE
    // death, the switch ignores it), and the deploy goes on to bootstrap both processes.
    const pipeline = `{ ${ZSH} ${join(ROOT, 'scripts', 'deploy.sh')}; echo $? > "$HOME/deploy-rc"; } | sh -c 'while IFS= read -r line; do case "$line" in *"host stopped"*) exec 0<&-; break ;; esac; done'`
    Bun.spawnSync(['/bin/sh', '-c', pipeline], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: t.home,
        AGW_DEPLOY_SHA: NEW,
        AGW_DEPLOY_REEXEC: '1',
        HEALTH_WAIT_SECS: '3',
        PROBE_INTERVAL_S: '1',
      },
    })
    expect(readFileSync(join(t.home, 'deploy-rc'), 'utf8').trim()).toBe('0')
    const bootstrapped = t
      .launchctlLog()
      .split('\n')
      .filter((line) => line.startsWith('bootstrap '))
    expect(bootstrapped.some((line) => line.endsWith(t.plist(HOST)))).toBe(true)
    expect(bootstrapped.some((line) => line.endsWith(t.plist(AUDIO)))).toBe(true)
    expect(t.data('deployed-sha')).toBe(NEW)
  })

  test('a lock with no pid holds the deploy for a minute, then is taken', () => {
    const t = liveThenNew('v1', 'v2')
    const lock = join(t.aw, 'data', 'deploy.lock')
    mkdirSync(lock, { recursive: true })
    const held = t.deploy(NEW)
    expect(held.code).toBe(1)
    expect(held.err).toContain('no pid yet')
    expect(existsSync(lock)).toBe(true)
    const old = new Date(Date.now() - 120_000)
    utimesSync(lock, old, old)
    expect(t.deploy(NEW).code).toBe(0)
  })
})
