import { TEST_TIMEOUT_MS } from './per-file-timeout.ts'

/**
 * Polls `check` until it returns a truthy value. The default deadline is a hang guard like the test timeout (a fixed 5 s
 * failed a child process that was only slow to start on a busy step host), ending just before it so the failure still
 * names `label`.
 */
export async function until<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = TEST_TIMEOUT_MS - 2000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(20)
  }
}
