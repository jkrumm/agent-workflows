// The macOS sandbox every shell command of a shell agent runs under (README §Shell sandbox). The server's `shell` is one
// wrapper (`installShell`) that runs the session's grant (`grantShell`) and refuses a session without one, so a command
// the host did not grant does not run at all.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/**
 * What an agent's shell may reach beyond reading (`permissions.sandbox` in its `agent.json`, `read` when unnamed):
 * `read` writes in its own temp directory only and reaches the factory's reads only; `read-secrets` is `read` that may
 * also read the secrets cache and its key (`secrets-run read`); `check` also writes in the step's `allowDirectories`
 * (the checked tree) and reaches every loopback port but the OpenCode server's (a repo's tests listen and connect).
 */
export const SANDBOX_KINDS = ['read', 'read-secrets', 'check'] as const
export type SandboxKind = (typeof SANDBOX_KINDS)[number]

/**
 * What no shell reads below the owner's home: every service's credentials, several of which open writes over loopback
 * (agw's API secret and door tokens among them). `~/.config` is closed whole: a list of its files would miss the next
 * service's. State directories hold records a shell does read, so those are closed by name (`STATE_SECRETS`).
 */
const UNREADABLE = [
  '.config',
  // Named too, so each is denied where it resolves: a link to a directory outside `~/.config` stays closed.
  '.config/agw',
  '.config/gh',
  '.config/gh-iu',
  '.config/secrets',
  '.config/sops',
  '.agent-workflows/data/door-tokens',
  '.agent-workflows/data/gateway-door-tokens',
  // The audio process's voice library: clips of colleagues' voices that stay on the mini.
  '.local/state/agent-workflows-audio/voices',
  'SourceRoot/dotfiles-private/cache',
  '.hermes',
  '.local/state/apple-developer',
  '.local/state/home-av',
  '.local/state/home-hub',
  '.ssh',
  'Library/Keychains',
  '.aws',
  '.codex',
  '.docker',
  '.git-credentials',
  '.netrc',
  '.npmrc',
]
/** What `read-secrets` reads of those: what `secrets-run read` needs (its backend, the cache and the cache's key). */
const SECRETS = ['.config/secrets', '.config/sops', 'SourceRoot/dotfiles-private/cache']

/**
 * The credentials a service keeps as a direct child of its state directory, closed by the shape of the name, so that
 * this public file names no service and a later one is closed too. The class is positive on purpose: `[^/.]` matches a
 * dot in a profile's regex (measured), which would close job records and lock files.
 */
const STATE_SECRETS = [
  '(m365|auth)(/|$)',
  '([-a-zA-Z0-9_]*-(refresh|token|session|password|pepper|vault)[-a-zA-Z0-9_]*(\\.json)?|[^/]+\\.env[^/]*)$',
]

/**
 * Where the host's tool gate writes its address and key, a key that calls agents' tools: below the state directory, the
 * parent of the server's root.
 */
export const TOOL_GATE_FILE = 'gate.json'

/** The shared and the research Chrome. A browser's debugger reads any file, writes downloads and has the network. */
const BROWSER_DEBUG_PORTS = [9222, 9223]

/**
 * Mach services a command line tool needs: user lookups and logging. Not `com.apple.bsd.dirhelper`: without it a tool
 * finds no per-user temp directory (shared by every process of the user) and `mktemp` takes `TMPDIR`.
 */
const MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
]

/** Where `xcode-select` points. */
const DEVELOPER_DIR_LINK = '/var/db/xcode_select_link'

/** Server env no tool shell keeps: the server's API password and config, and the gateway's door. */
const SCRUBBED = [
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_DB',
  'AGW_GATEWAY_URL',
  'AGW_GATEWAY_TOOL_TOKEN',
]

const SESSION_ID = /^[A-Za-z0-9_-]+$/

/** A path as the kernel sees it (symlinks resolved), for a part that exists; the rest is kept as named. */
function real(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(real(parent), basename(path))
}

/** A string literal of the profile language. */
function literal(value: string): string {
  if (/[\n\r\0]/.test(value)) throw new Error('a sandbox path holds a line break')
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

const subpath = (path: string) => `(subpath ${literal(path)})`
const exact = (path: string) => `(literal ${literal(path)})`
/** A filter for the paths below `dir` whose rest matches `pattern`. */
function below(dir: string, pattern: string): string {
  if (dir.includes('"')) throw new Error('a sandbox regex path holds a quote')
  return `(regex #"^${dir.replace(/[.*+?^$()[\]{}|\\]/g, '\\$&')}/${pattern}")`
}
/** Every `.git` below `dir`, and what it holds. */
const gitBelow = (dir: string) => below(dir, '(.*/)?\\.git(/|$)')
/** One argument of a `/bin/sh` line. */
const word = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export type ProfileInput = {
  kind: SandboxKind
  /** The session's own temp directory. */
  tmp: string
  /** The OpenCode server's state root: never writable (it holds the grants), its `server.json` never readable. */
  root: string
  /** The OpenCode server's port: its API makes sessions with any permissions. */
  serverPort: number
  /** The read-only way to the factory (`startFactoryReads`); `null` without one. */
  factoryPort: number | null
  /** `check` only: the checked trees, and the factory's host-local test slots. */
  writable?: readonly string[]
  slotDir?: string
  ownerHome?: string
}

/** The profile (SBPL). Later rules win. */
export function sandboxProfile(input: ProfileInput): string {
  const { kind } = input
  const home = real(input.ownerHome ?? homedir())
  const root = real(input.root)
  // Never resolved: a link the shell put in the place of its own temp directory (or of the test slots) would hand the
  // next grant the link's target. Both come from paths that are real already.
  const tmp = input.tmp
  const slotDir = kind === 'check' && input.slotDir ? input.slotDir : undefined
  const trees = kind === 'check' ? (input.writable ?? []).map(real) : []
  // The directories a shell writes in. Their own entries stay: a removed one could come back as a link elsewhere.
  const ownEntries = [tmp, ...(slotDir ? [slotDir] : []), ...trees]
  const homePath = (path: string) => subpath(real(join(home, path)))
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    ...trees.map((dir) => `(allow file-write* ${subpath(dir)})`),
    // A hook or a config planted in a git directory would run later, outside any sandbox. The tree's own is closed. One
    // below it is refused where a command names it, not in a directory renamed into the tree (README, accepted risk).
    ...trees.map((dir) => `(deny file-write* ${subpath(join(dir, '.git'))} ${gitBelow(dir)})`),
    `(deny file-write* ${subpath(root)})`,
    ...(slotDir ? [`(allow file-write* ${subpath(slotDir)})`] : []),
    `(allow file-write* ${subpath(tmp)} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))`,
    `(deny file-write-unlink ${ownEntries.map(exact).join(' ')})`,
    `(deny file-read* ${UNREADABLE.map(homePath).join(' ')})`,
    `(deny file-read* ${STATE_SECRETS.map((name) => below(real(join(home, '.local/state')), `[^/]+/${name}`)).join(' ')})`,
    ...(kind === 'read-secrets' ? [`(allow file-read* ${SECRETS.map(homePath).join(' ')})`] : []),
    `(deny file-read* ${exact(join(root, 'server.json'))} ${exact(join(dirname(root), TOOL_GATE_FILE))})`,
    // No network, unix sockets included (herdr-core, Docker, launchd's helpers all listen on one).
    '(deny network*)',
    ...(kind === 'check'
      ? [
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))',
          `(allow network* ${[tmp, ...trees].map(subpath).join(' ')})`,
          `(deny network-outbound ${[input.serverPort, ...BROWSER_DEBUG_PORTS].map((port) => `(remote ip "localhost:${port}")`).join(' ')})`,
        ]
      : input.factoryPort === null
        ? []
        : [`(allow network-outbound (remote ip "localhost:${input.factoryPort}"))`]),
    // A signal reaches only what this command started.
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    // Another process's memory-backed facts: its arguments and environment (the host's holds every secret).
    '(deny process-info* (target others))',
    '(allow process-info* (target same-sandbox))',
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    // The ways to have something else run it: AppleEvents, LaunchServices, launchd, preferences, any other service.
    '(deny appleevent-send)',
    '(deny lsopen)',
    '(deny job-creation)',
    '(deny user-preference-write)',
    '(deny mach-lookup)',
    `(allow mach-lookup ${MACH_SERVICES.map((name) => `(global-name ${literal(name)})`).join(' ')})`,
  ]
  return `${lines.join('\n')}\n`
}

/** Where the sessions' temp directories live: short, since a test's unix socket path has 104 bytes. */
const tmpBase = () => join(real('/tmp'), `agw-sh-${process.getuid?.() ?? 0}`)

const grantsDir = (root: string) => join(root, 'sandbox', 'grants')

export const sandboxTmp = (sessionId: string) =>
  join(tmpBase(), createHash('sha256').update(sessionId).digest('hex').slice(0, 12))

/**
 * Without the per-user temp directory, `/usr/bin/make` (a developer tool shim) finds no cache and looks itself up again
 * on every call: seconds each. The real `make`, alone in a directory first on a sandboxed PATH.
 */
function developerBin(root: string): string {
  const dir = join(root, 'sandbox', 'bin')
  mkdirSync(dir, { recursive: true })
  const make = join(DEVELOPER_DIR_LINK, 'usr/bin/make')
  if (existsSync(make)) {
    const link = join(dir, 'make')
    const tmp = `${link}.tmp-${process.pid}`
    rmSync(tmp, { force: true })
    symlinkSync(realpathSync(make), tmp)
    renameSync(tmp, link)
  }
  return dir
}

/** Atomic: a temp file beside it, renamed over. */
function writeAtomic(path: string, content: string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, content, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, path)
}

/**
 * The server's `shell`: runs the grant of the session the command belongs to (`OPENCODE_SESSION_ID`, which OpenCode's
 * shell tool sets itself) and refuses everything else, a command of the server's shell API too. Named by its content, so
 * a release that changes it changes the server's config. OpenCode falls back to `/bin/zsh` for a configured shell that
 * is no file, so it is rewritten on every spawn and grant. Returns its path.
 */
export function installShell(root: string): string {
  const script = `#!/bin/sh
# agw-shell: every shell tool command of the agw OpenCode server, under its session's sandbox grant.
id=\${OPENCODE_SESSION_ID:-}
case $id in
  '' | *[!A-Za-z0-9_-]*) echo 'agw-shell: refused: this command belongs to no session' >&2; exit 126 ;;
esac
grant=${word(grantsDir(root))}/$id.sh
[ -r "$grant" ] || { echo "agw-shell: refused: session $id has no sandbox grant" >&2; exit 126; }
exec /bin/sh "$grant" "$@"
`
  const dir = join(root, 'sandbox', `shell-${createHash('sha256').update(script).digest('hex').slice(0, 16)}`)
  const path = join(dir, 'agw-shell')
  if (!existsSync(path) || readFileSync(path, 'utf8') !== script) {
    mkdirSync(dir, { recursive: true })
    writeAtomic(path, script, 0o755)
  }
  return path
}

export type GrantInput = Omit<ProfileInput, 'tmp' | 'slotDir'> & { sessionId: string }

/** Writes the session's profile and the script that enters it. Idempotent; the host calls it before every turn. */
export function grantShell(input: GrantInput): { tmp: string; profile: string } {
  const { sessionId, root, kind } = input
  if (!SESSION_ID.test(sessionId)) throw new Error(`session id "${sessionId}" cannot name a sandbox grant`)
  const dir = grantsDir(root)
  const tmp = sandboxTmp(sessionId)
  for (const path of [dir, tmp]) mkdirSync(path, { recursive: true })
  const slotDir = kind === 'check' ? join(real(root), 'home/.local/state/factory/local-slots') : undefined
  if (slotDir) mkdirSync(slotDir, { recursive: true })
  const profile = join(dir, `${sessionId}.sb`)
  writeAtomic(profile, sandboxProfile({ ...input, tmp, ...(slotDir ? { slotDir } : {}) }), 0o600)
  const env: Record<string, string> = {
    TMPDIR: tmp,
    TMPPREFIX: join(tmp, 'zsh'),
    XDG_CACHE_HOME: join(tmp, 'cache'),
    // A package manager's caches follow HOME; the factory's test slots stay the ones every check shares.
    ...(slotDir
      ? {
          HOME: join(tmp, 'home'),
          XDG_DATA_HOME: join(tmp, 'data'),
          XDG_STATE_HOME: join(tmp, 'state'),
          FACTORY_LOCAL_SLOT_DIR: slotDir,
        }
      : input.factoryPort === null
        ? {}
        : { FACTORY_URL: `http://127.0.0.1:${input.factoryPort}` }),
  }
  writeAtomic(
    join(dir, `${sessionId}.sh`),
    [
      `mkdir -p ${word(tmp)} ${env.HOME ? word(env.HOME) : ''} || exit 126`,
      `unset ${SCRUBBED.join(' ')}`,
      ...Object.entries(env).map(([name, value]) => `export ${name}=${word(value)}`),
      `export PATH=${word(developerBin(root))}:"$PATH"`,
      `exec /usr/bin/sandbox-exec -f ${word(profile)} /bin/zsh "$@"`,
      '',
    ].join('\n'),
    0o600,
  )
  return { tmp, profile }
}

/** Removes the grants (and their temp directories) no turn renewed for `maxAgeMs`. */
export function pruneGrants(root: string, maxAgeMs: number, now = Date.now()): string[] {
  const dir = grantsDir(root)
  if (!existsSync(dir)) return []
  const removed: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    try {
      if (now - statSync(path).mtimeMs < maxAgeMs) continue
    } catch {
      continue
    }
    rmSync(path, { force: true })
    if (name.endsWith('.sh')) rmSync(sandboxTmp(name.slice(0, -'.sh'.length)), { recursive: true, force: true })
    removed.push(path)
  }
  return removed
}
