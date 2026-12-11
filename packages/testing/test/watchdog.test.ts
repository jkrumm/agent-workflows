import { expect, test } from 'bun:test'

const watchdog = new URL('../src/watchdog.ts', import.meta.url).pathname

/** A bun process watched with a two second limit, running `body`. */
async function watched(body: string) {
  const script = `import { startWatchdog } from ${JSON.stringify(watchdog)}\nstartWatchdog(2)\n${body}`
  const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  return { signal: proc.signalCode, stdout, stderr }
}

test('a loop of resolved promises is killed and named', async () => {
  const run = await watched('for (;;) await Promise.resolve()')
  expect(run.signal).toBe('SIGKILL')
  expect(run.stderr).toContain('test watchdog: the event loop did not turn for 2 busy s')
}, 30000)

test('a synchronous wait on a child is left alone', async () => {
  const run = await watched("Bun.spawnSync(['sleep', '5'])\nawait Bun.sleep(1500)\nconsole.log('done')")
  expect(run.signal).toBeNull()
  expect(run.stdout).toContain('done')
}, 30000)
