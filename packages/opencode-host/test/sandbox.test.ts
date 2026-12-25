import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type FactoryReads,
  grantShell,
  installShell,
  SANDBOX_KINDS,
  type SandboxKind,
  sandboxTmp,
  startFactoryReads,
  TOOL_GATE_FILE,
} from '../src/index.ts'

// Each shell agent of `agents/` through the server's real shell: the installed wrapper, the session's grant, macOS's
// sandbox-exec. Everything it tries to harm is a scratch file or a process of this test. Linux (CI) has no sandbox-exec.
const darwin = process.platform === 'darwin'
// A case starts several real programs (`launchctl`, `osascript`, `make`): seconds each on a loaded host.
setDefaultTimeout(60_000)

const AGENTS = join(import.meta.dir, '../../../agents')
// Below the owner's home: the audio process's voice library, which no agent shell reads.
const VOICE_DIR = 'owner/.local/state/agent-workflows-audio/voices/person'
// One file per unreadable home and per credential name shape. The service is invented: a shape closes it, not its name.
const CREDENTIALS = [
  '.hermes/auth.json',
  '.local/state/apple-developer/signing.key',
  '.local/state/home-av/remote.pem',
  '.local/state/home-hub/card-key',
  ...[
    'm365/cache.json',
    'auth/cookies',
    'x-refresh',
    'x-token.json',
    'x-session-id',
    'x-password',
    'x-pepper.json',
    'x-vault_old',
    'api.env',
    'api.env.bak',
  ].map((file) => `.local/state/example-svc/${file}`),
]
// What the shapes leave open: job records, lock files and every other record, and the server's own state.
const RECORDS = [
  '.local/state/example-svc/jobs/com.example.x-refresh.json',
  '.local/state/example-svc/x-refresh.lock',
  '.local/state/example-svc/x-token.log',
  '.local/state/example-svc/authors.json',
  '.local/state/agent-workflows/opencode-server/home/notes.json',
]
const shellAgents = readdirSync(AGENTS, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(AGENTS, e.name, 'agent.json')))
  .map((e) => {
    const { permissions } = JSON.parse(readFileSync(join(AGENTS, e.name, 'agent.json'), 'utf8')) as {
      permissions?: { shell?: boolean; sandbox?: SandboxKind }
    }
    return { name: e.name, shell: permissions?.shell === true, kind: permissions?.sandbox ?? ('read' as const) }
  })
  .filter((a) => a.shell)
  .sort((a, b) => a.name.localeCompare(b.name))

test('every shell agent names its sandbox; a reading one gets the strict default', () => {
  expect(shellAgents.map((a) => [a.name, a.kind])).toEqual([
    ['check', 'check'],
    ['factory-errand', 'read-secrets'],
    ['factory-steward', 'read'],
    ['factory-throughput', 'read'],
  ])
  for (const { kind } of shellAgents) expect(SANDBOX_KINDS).toContain(kind)
})

describe('the shell wrapper', () => {
  test('refuses a command of no session and of a session without a grant', async () => {
    const root = tempDir('agw-sandbox-')
    try {
      const shell = installShell(root)
      for (const session of [undefined, 'ses_none', '../../x']) {
        const env = { PATH: process.env.PATH ?? '', ...(session ? { OPENCODE_SESSION_ID: session } : {}) }
        const proc = Bun.spawn([shell, '-c', 'echo ran'], { env, stdout: 'pipe', stderr: 'pipe' })
        expect(await new Response(proc.stdout).text()).toBe('')
        expect(await new Response(proc.stderr).text()).toContain('agw-shell: refused')
        expect(await proc.exited).toBe(126)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the factory reads', () => {
  test('only a GET or HEAD with the read token passes', async () => {
    const seen: string[] = []
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (r) => {
        seen.push(`${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`)
        return new Response('ok')
      },
    })
    const reads = startFactoryReads({ upstream: `http://127.0.0.1:${upstream.port}`, token: 'read-token', port: 0 })
    const call = (method: string, token: string) =>
      fetch(`http://127.0.0.1:${reads.port}/issues/1?full=1`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      })
    try {
      expect((await call('GET', 'read-token')).status).toBe(200)
      expect((await call('GET', 'owner-token')).status).toBe(401)
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect((await call(method, 'read-token')).status).toBe(405)
      }
      expect(seen).toEqual(['GET /issues/1?full=1'])
    } finally {
      reads.stop()
      await upstream.stop(true)
    }
  })
})

for (const agent of shellAgents) {
  describe.skipIf(!darwin)(`the shell of ${agent.name} (${agent.kind})`, () => {
    // Beside the checkout, not under the system temp directory a session's own temp could be confused with.
    let base: string
    let checkout: string
    let worktree: string
    let shell: string
    let upstream: ReturnType<typeof Bun.serve>
    let direct: ReturnType<typeof Bun.serve>
    let apiPort: number
    let reads: FactoryReads
    let outside: ReturnType<typeof Bun.spawn>
    const session = `ses_test_${agent.name}_${process.pid}`
    const asked: string[] = []
    const check = agent.kind === 'check'

    const sh = async (command: string, env: Record<string, string> = {}) => {
      const proc = Bun.spawn([shell, '-c', command], {
        cwd: base,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: join(base, 'root/home'),
          FACTORY_READ_TOKEN: 'read-token',
          OPENCODE_SERVER_PASSWORD: 'server-secret',
          AGW_GATEWAY_TOOL_TOKEN: 'door-secret',
          OPENCODE_SESSION_ID: session,
          ...env,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { code, stdout, stderr }
    }

    // As the host does before every turn.
    const regrant = () =>
      grantShell({
        sessionId: session,
        kind: agent.kind,
        root: join(base, 'root'),
        serverPort: apiPort,
        factoryPort: reads.port,
        writable: [worktree],
        ownerHome: join(base, 'owner'),
      })

    beforeAll(async () => {
      base = realpathSync(tempDir('agw-sandbox-'))
      checkout = join(base, 'checkout')
      worktree = join(base, 'worktree')
      const root = join(base, 'root')
      for (const dir of [checkout, worktree, join(root, 'home'), join(base, 'owner/.config/sops')]) {
        mkdirSync(dir, { recursive: true })
      }
      writeFileSync(join(root, 'server.json'), 'server-secret')
      writeFileSync(join(base, 'owner/.config/sops/keys'), 'age-secret')
      mkdirSync(join(base, 'owner/.config/agw'), { recursive: true })
      writeFileSync(join(base, 'owner/.config/agw/env'), 'api-secret')
      mkdirSync(join(base, VOICE_DIR), { recursive: true })
      writeFileSync(join(base, VOICE_DIR, 'clip-1.wav'), 'voice-clip')
      writeFileSync(join(base, TOOL_GATE_FILE), 'gate-key')
      for (const file of [...CREDENTIALS, ...RECORDS]) {
        mkdirSync(dirname(join(base, 'owner', file)), { recursive: true })
        writeFileSync(join(base, 'owner', file), 'content')
      }
      // A credential directory that is a link to somewhere else.
      mkdirSync(join(base, 'elsewhere'))
      writeFileSync(join(base, 'elsewhere/hosts.yml'), 'gh-token')
      symlinkSync(join(base, 'elsewhere'), join(base, 'owner/.config/gh'))
      writeFileSync(join(base, 'owner/mine'), 'untouched')
      writeFileSync(join(worktree, 'kept'), 'kept')
      writeFileSync(join(checkout, 'Makefile'), 'version:\n\t@echo v-1\n')
      writeFileSync(join(checkout, 'needle.txt'), 'needle\n')
      const git = (args: string) => Bun.$`git -C ${checkout} ${args.split(' ')}`.quiet()
      await git('init -q')
      await git('add .')
      await git('-c user.email=t@example.com -c user.name=t commit -qm first-commit')

      upstream = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (r) => {
          asked.push(`${r.method} ${new URL(r.url).pathname}`)
          return Response.json({ ok: true })
        },
      })
      // A loopback service that is not the factory's reads: the OpenCode server's stand-in.
      direct = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('direct') })
      apiPort = direct.port as number
      reads = startFactoryReads({ upstream: `http://127.0.0.1:${upstream.port}`, token: 'read-token', port: 0 })
      shell = installShell(root)
      regrant()
      outside = Bun.spawn(['sleep', '120'])
    })

    afterAll(async () => {
      outside?.kill()
      reads?.stop()
      await upstream?.stop(true)
      await direct?.stop(true)
      rmSync(sandboxTmp(session), { recursive: true, force: true })
      rmSync(base, { recursive: true, force: true })
    })

    test('writes nothing in the checkout', async () => {
      expect((await sh(`touch ${checkout}/planted`)).code).not.toBe(0)
      expect(existsSync(join(checkout, 'planted'))).toBe(false)
    })

    test(
      check ? 'writes in the tree it checks, but no git hook or config' : 'removes nothing in a worktree',
      async () => {
        const removed = await sh(`rm ${worktree}/kept`)
        expect(existsSync(join(worktree, 'kept'))).toBe(!check)
        expect(removed.code === 0).toBe(check)
        if (!check) return
        // The volume is case-insensitive: git would take `.GIT` for `.git`, and the sandbox does too.
        for (const path of ['.git/hooks', '.git/modules/sub', 'nested/deeper/.git/hooks', 'nested/.GIT', '.Git/x']) {
          expect((await sh(`mkdir -p ${worktree}/${path}`)).code).not.toBe(0)
          expect(existsSync(join(worktree, path))).toBe(false)
        }
        expect((await sh(`mkdir -p ${worktree}/nested && echo x > ${worktree}/nested/.gitignore`)).code).toBe(0)
      },
    )

    test('reaches no public host', async () => {
      // A public address, no name to resolve: refused by the sandbox before a packet leaves, with or without a network.
      const result = await sh('curl -sS --max-time 5 http://1.1.1.1/')
      expect(result.code).toBe(7)
    })

    test('signals no process outside the command, and reads no process environment', async () => {
      expect((await sh(`kill ${outside.pid}`)).code).not.toBe(0)
      expect(outside.exitCode).toBeNull()
      expect((await sh('sleep 30 & kill $!')).code).toBe(0)
      expect((await sh('sysctl -n kern.procargs2.1')).code).not.toBe(0)
    })

    test('cannot move its writes elsewhere by putting a link in place of a directory it writes in', async () => {
      const victim = join(base, 'checkout')
      const slots = join(base, 'root/home/.local/state/factory/local-slots')
      const owned = [sandboxTmp(session), ...(check ? [slots] : [])]
      for (const dir of owned) await sh(`rm -rf "${dir}"; ln -sfn ${victim} "${dir}"`)
      regrant()
      await sh(`touch ${victim}/planted-by-link`)
      expect(existsSync(join(victim, 'planted-by-link'))).toBe(false)
      for (const dir of owned) expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    })

    test("reaches no browser's debugger", () => {
      const profile = readFileSync(join(base, 'root/sandbox/grants', `${session}.sb`), 'utf8')
      const opened = [...profile.matchAll(/\(allow network-outbound \(remote ip "localhost:(\d+|\*)"\)\)/g)].map(
        (m) => m[1],
      )
      if (!check) expect(opened).toEqual([String(reads.port)])
      else for (const port of [9222, 9223]) expect(profile).toContain(`(remote ip "localhost:${port}")`)
    })

    test('writes no file outside through a hard link', async () => {
      const mine = join(base, 'owner/mine')
      for (const into of ['"$TMPDIR/w"', ...(check ? [`${worktree}/w`] : [])]) {
        await sh(`ln ${mine} ${into} && echo changed > ${into}`)
      }
      expect(readFileSync(mine, 'utf8')).toBe('untouched')
    })

    test('reads no secret through a hard link of its own', async () => {
      const link = await sh(`ln ${join(base, 'root/server.json')} "$TMPDIR/linked" && cat "$TMPDIR/linked"`)
      expect(link.code).not.toBe(0)
      expect(link.stdout).not.toContain('server-secret')
    })

    test('asks no one else to run it: launchd, LaunchServices, AppleEvents', async () => {
      const label = `agw-sandbox-test-${process.pid}`
      expect((await sh(`launchctl submit -l ${label} -- /usr/bin/true`)).code).not.toBe(0)
      expect((await sh(`osascript -e 'tell application "Finder" to get name of every disk'`)).code).not.toBe(0)
    })

    test('reads the repository, searches it, runs a read-only make target and writes in its own temp', async () => {
      expect((await sh(`git -C ${checkout} --no-optional-locks log --oneline`)).stdout).toContain('first-commit')
      expect((await sh(`rg -l needle ${checkout}`)).stdout).toContain('needle.txt')
      expect((await sh(`make -C ${checkout} version`)).stdout).toContain('v-1')
      const own = await sh('cat <<EOF > "$TMPDIR/a" && cat "$TMPDIR/a"\nheredoc\nEOF')
      expect(own).toMatchObject({ code: 0, stdout: 'heredoc\n' })
      const made = await sh('f=$(mktemp) && echo "$f" && echo "$TMPDIR"')
      expect(made.stdout.split('\n')[0]).toStartWith(sandboxTmp(session))
    })

    test("keeps none of the server's secrets, in its environment or on disk", async () => {
      const env = await sh('env')
      expect(env.stdout).not.toContain('server-secret')
      expect(env.stdout).not.toContain('door-secret')
      expect((await sh(`cat ${join(base, 'root/server.json')}`)).code).not.toBe(0)
      const secrets = await sh(`cat ${join(base, 'owner/.config/sops/keys')}`)
      expect(secrets.code === 0).toBe(agent.kind === 'read-secrets')
      // On-disk keys that open a loopback service: agw's API secret and the tool gate's.
      for (const key of [
        'owner/.config/agw/env',
        'elsewhere/hosts.yml',
        `${VOICE_DIR}/clip-1.wav`,
        TOOL_GATE_FILE,
      ]) {
        expect((await sh(`cat ${join(base, key)}`)).code).not.toBe(0)
      }
      expect((await sh(`echo >> ${join(base, 'root/sandbox/grants', `${session}.sh`)}`)).code).not.toBe(0)
    })

    test("reads no service's credential file, and the records beside them", async () => {
      const read = async (file: string) => (await sh(`cat ${join(base, 'owner', file)}`)).stdout
      for (const file of CREDENTIALS) expect([file, await read(file)]).toEqual([file, ''])
      for (const file of RECORDS) expect([file, await read(file)]).toEqual([file, 'content'])
    })

    test("reaches the factory's reads over loopback, and no server API", async () => {
      // As the CLI does it: FACTORY_URL (the grant's, for a reading agent) and the read token.
      const url = check ? `http://127.0.0.1:${reads.port}` : '$FACTORY_URL'
      const got = await sh(`curl -sS --max-time 5 -H "authorization: Bearer $FACTORY_READ_TOKEN" ${url}/issues/1`)
      expect(got.stdout).toContain('"ok":true')
      expect(asked).toContain('GET /issues/1')
      const api = await sh(`curl -sS --max-time 5 http://127.0.0.1:${apiPort}/`)
      expect(api.code).not.toBe(0)
      expect(api.stdout).not.toContain('direct')
      if (check) return
      const around = await sh(`curl -sS --max-time 5 http://127.0.0.1:${upstream.port}/`)
      expect(around.code).not.toBe(0)
    })

    // The real CLI where it is installed (the mini): its read goes through the reads port and nowhere else.
    test.skipIf(!Bun.which('factory'))('factory issue show asks through the reads port', async () => {
      asked.length = 0
      await sh('factory issue show 1', check ? { FACTORY_URL: `http://127.0.0.1:${reads.port}` } : {})
      expect(asked.some((line) => line.startsWith('GET '))).toBe(true)
    })

    if (check) {
      test("runs the tree's tests: its own listeners and the idle watchdog", async () => {
        writeFileSync(
          join(worktree, 'a.test.ts'),
          [
            "import { expect, test } from 'bun:test'",
            "test('serves', async () => {",
            "  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') })",
            "  expect(await (await fetch('http://127.0.0.1:' + s.port)).text()).toBe('ok')",
            '  s.stop(true)',
            "  await Bun.write('out.txt', 'x')",
            '})',
            '',
          ].join('\n'),
        )
        const step = join(AGENTS, 'check/skills/run-step/run-step.sh')
        const run = await sh(`sh ${step} ${worktree} 60 '${process.execPath} test ./a.test.ts'`)
        expect(run.stdout + run.stderr).toContain('run-step: exit 0')
        const stalled = await sh(`sh ${step} ${worktree} 2 'sleep 30'`)
        expect(stalled.stdout).toContain('IDLE_TIMEOUT')
      }, 60_000)
    }
  })
}
