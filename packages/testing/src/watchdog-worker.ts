// The thread behind ./watchdog.ts: counts the busy seconds without a beat from the test file's event loop.
import { writeSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'

const limit = workerData as number
/** CPU a second of this process must have burned to count, in microseconds: a quarter of a core. */
const BUSY_US = 250_000
let stuck = 0
let used = process.cpuUsage()

parentPort?.on('message', () => {
  stuck = 0
})

// Counted in ticks rather than read from the clock, so a suspended machine is not a stall. An idle tick does not count:
// bun runs a file's synchronous tests back to back, so a file of `spawnSync` scripts holds the loop for minutes while
// its children do the work.
setInterval(() => {
  const spent = process.cpuUsage(used)
  used = process.cpuUsage()
  if (spent.user + spent.system > BUSY_US) stuck++
  if (stuck <= limit) return
  // Straight to the descriptor: a worker's console goes through the loop that is stuck.
  writeSync(
    2,
    `test watchdog: the event loop did not turn for ${limit} busy s (promises that resolve without end, which bun's test timeout cannot interrupt, or a synchronous busy loop); killing this test process, resident ${Math.round(process.memoryUsage.rss() / 2 ** 20)} MiB\n`,
  )
  process.kill(process.pid, 'SIGKILL')
}, 1000)
