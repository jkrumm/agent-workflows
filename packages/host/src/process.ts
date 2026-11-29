import { killProcessGroup } from './workflows/check/exec.ts'

/** One finished helper process. `code` is null when it never started, was killed, or timed out. */
export type ExecResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean }

export type ExecOptions = {
  cwd: string
  /** A hang guard for a plain helper (git), never a budget for an agent. */
  timeoutMs: number
  env?: Record<string, string>
  signal?: AbortSignal
  /** Written to the helper's stdin, which is otherwise closed. */
  stdin?: string
}

/** What the review and the factory run helpers through: argv, no shell. Tests replace it; it never throws. */
export type Exec = (argv: readonly string[], options: ExecOptions) => Promise<ExecResult>

export type Env = Record<string, string | undefined>

/** The only `GIT_*` variables a helper gets: paths of the host's own git config. Everything else (`GIT_DIR`, `GIT_ASKPASS`, `GIT_SSH_COMMAND`, `GIT_CONFIG_COUNT`, …) can redirect or run something. */
const GIT_PASSED = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'])

/**
 * What a helper (git) may see of the host's environment: an allowlist, never a copy. A `pr`/`branch`
 * clone is untrusted code and configs read by git, and the host's own process holds the API secret and the IU key.
 * `PATH` falls back to the process's own so a test env without one still finds `git`.
 */
export function helperEnv(source: Env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (['PATH', 'HOME', 'TMPDIR', 'LANG', 'TERM'].includes(name) || name.startsWith('LC_')) out[name] = value
    else if (GIT_PASSED.has(name)) out[name] = value
  }
  out.PATH ??= process.env.PATH ?? ''
  return { ...out, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
}

/**
 * Added to the calls that talk to the remote (`fetch`, `ls-remote`) and to no other: the agent socket and the config
 * directory that carry the host's git credentials, and the proxy and CA settings that reach it. Deliberate: a helper that only reads a checkout never needs them, and
 * a clone's other tools must not hold them.
 */
const NETWORK_VARS = [
  'SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME',
  // How the remote is reached and trusted: a proxy, a CA bundle.
  ...['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()]),
  'GIT_SSL_CAINFO',
  'SSL_CERT_FILE',
]

export function networkEnv(source: Env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of NETWORK_VARS) {
    const value = source[name]
    if (value) out[name] = value
  }
  return out
}

const TERM_GRACE_MS = 5_000
const DEADLINE_GRACE_MS = 10_000

/**
 * Signals the helper's whole process group. Helpers are spawned `detached`, so each leads a group of its own and a
 * grandchild holding the pipes goes with it (`pkill -P` reaches direct children only). The same kill the check workflow uses.
 */
export function killTree(proc: Bun.Subprocess, signal: 'TERM' | 'KILL') {
  killProcessGroup(proc.pid, signal === 'TERM' ? 'SIGTERM' : 'SIGKILL')
  if (proc.exitCode === null) proc.kill(signal === 'TERM' ? 'SIGTERM' : 'SIGKILL')
}

/** The helper runner on `source`'s allowlisted environment (`ports.env`). */
export const createExec =
  (source: Env): Exec =>
  async (argv, options) => {
    const failed = (message: string): ExecResult => ({ stdout: '', stderr: message, code: null, timedOut: false })
    let proc: Bun.Subprocess<'ignore' | Uint8Array, 'pipe', 'pipe'>
    try {
      proc = Bun.spawn([...argv], {
        cwd: options.cwd,
        env: { ...helperEnv(source), ...options.env },
        stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true, // its own process group: a timeout or abort signals the group, grandchildren included
      })
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error))
    }
    const timers: ReturnType<typeof setTimeout>[] = []
    let timedOut = false
    timers.push(
      setTimeout(() => {
        timedOut = true
        killTree(proc, 'TERM')
        timers.push(setTimeout(() => killTree(proc, 'KILL'), TERM_GRACE_MS))
      }, options.timeoutMs),
    )
    const onAbort = () => killTree(proc, 'TERM')
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()
    const deadline = new Promise<null>((resolve) => {
      timers.push(setTimeout(() => resolve(null), options.timeoutMs + DEADLINE_GRACE_MS))
    })
    const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    finished.catch(() => {}) // a late rejection after the deadline must not go unhandled
    try {
      const outcome = await Promise.race([finished, deadline])
      if (!outcome) {
        killTree(proc, 'KILL')
        return { stdout: '', stderr: 'timed out', code: null, timedOut: true }
      }
      const [stdout, stderr, code] = outcome
      return { stdout, stderr, code: timedOut ? null : code, timedOut }
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error))
    } finally {
      for (const timer of timers) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // Only when something cut the run short: after a clean exit the group id may already belong to someone else.
      if (timedOut || options.signal?.aborted) killTree(proc, 'KILL')
    }
  }

export const defaultExec: Exec = createExec(process.env)

/** The last `n` non-empty lines of `text`, for a one-line failure reason. */
export function tail(text: string, n = 3): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-n)
    .join(' | ')
}
