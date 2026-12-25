import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// brain-sync's mkdir lock (dotfiles brain/brain-sync.sh), as every writer of the vault takes it.

const LOCK_TTL_MS = 10 * 60_000
/** brain-sync's own rule: a lock without a pid file younger than this is a run still claiming it. */
const PIDLESS_GRACE_MS = 60_000

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: a live process of another user.
    return errno(error) === 'EPERM'
  }
}

/** A held lock nobody will release: its pid is dead, its expiry has passed, or it has had no pid past the grace. */
async function stale(dir: string, now: number): Promise<boolean> {
  const read = (name: string) =>
    readFile(join(dir, name), 'utf8').then(
      (t) => t.trim(),
      () => '',
    )
  const [pid, expires] = await Promise.all([read('pid'), read('expires')])
  if (expires && Number(expires) * 1000 < now) return true
  if (/^\d+$/.test(pid)) return !alive(Number(pid))
  try {
    return now - (await lstat(dir)).mtimeMs >= PIDLESS_GRACE_MS
  } catch {
    return false
  }
}

export interface Lock {
  dir: string
  token: string
}

export interface LockRequest {
  lockDir: string
  /** Retries of a live lock before giving up. */
  attempts: number
  delayMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
}

/**
 * The lock with a `pid`, an `expires` (epoch seconds, 10 minutes on) and an `owner` token. A stale one is moved aside
 * atomically (one rename wins) and taken; a live one is retried, then `null`.
 */
export async function acquireLock(request: LockRequest): Promise<Lock | null> {
  const dir = request.lockDir
  // The default lives under ~/Library/Caches, which does not exist off macOS.
  await mkdir(dirname(dir), { recursive: true })
  let reclaims = 0
  for (let attempt = 0; ;) {
    try {
      await mkdir(dir)
      const token = randomUUID()
      await Promise.all([
        writeFile(join(dir, 'pid'), String(process.pid)),
        writeFile(join(dir, 'expires'), String(Math.floor((request.now() + LOCK_TTL_MS) / 1000))),
        writeFile(join(dir, 'owner'), token),
      ])
      return { dir, token }
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error
    }
    if (reclaims < 3 && (await stale(dir, request.now()))) {
      reclaims++
      const aside = `${dir}.stale-${randomUUID()}`
      try {
        await rename(dir, aside)
        await rm(aside, { recursive: true, force: true })
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error
      }
      continue
    }
    if (attempt++ >= request.attempts) return null
    await request.sleep(request.delayMs)
  }
}

/** Removes the lock only while it is still this call's (an expired one may have been reclaimed by another). */
export async function releaseLock(lock: Lock): Promise<void> {
  const owner = await readFile(join(lock.dir, 'owner'), 'utf8').catch(() => '')
  if (owner === lock.token) await rm(lock.dir, { recursive: true, force: true }).catch(() => undefined)
}
