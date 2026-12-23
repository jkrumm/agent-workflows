/** One subprocess call. Helper processes (git, bun install, psql) get a timeout; agent calls never do. */
export interface ExecOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  /** `false`: `env` is the whole environment, not added to the parent's. */
  inheritEnv?: boolean
  stdin?: string
  timeoutMs?: number
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export type Exec = (cmd: string, args: string[], options?: ExecOptions) => Promise<ExecResult>

/** How long after the group kill a call waits for the pipes: a holder outside the group must not hold the caller. */
const DRAIN_GRACE_MS = 5_000

/**
 * Its own process group, since a deploy signals the host's; the timeout kills that group, grandchildren holding the
 * pipes included.
 */
export const exec: Exec = async (cmd, args, options = {}) => {
  const proc = Bun.spawn([cmd, ...args], {
    cwd: options.cwd,
    env: options.inheritEnv === false ? options.env : { ...process.env, ...options.env },
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
    ([stdout, stderr, code]) => ({ code, stdout, stderr }),
  )
  const { timeoutMs } = options
  if (!timeoutMs) return finished
  const timers: ReturnType<typeof setTimeout>[] = []
  const deadline = new Promise<ExecResult>((resolve) => {
    timers.push(
      setTimeout(() => {
        try {
          process.kill(-proc.pid, 'SIGKILL')
        } catch {
          // ESRCH: the group is already empty.
        }
        const late = { code: 124, stdout: '', stderr: `${cmd} timed out` }
        timers.push(setTimeout(resolve, DRAIN_GRACE_MS, late))
      }, timeoutMs),
    )
  })
  try {
    return await Promise.race([finished, deadline])
  } finally {
    for (const timer of timers) clearTimeout(timer)
  }
}

export const brief = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max)}…` : text).trim()
