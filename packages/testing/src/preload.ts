// bunfig.toml [test] preload. Under `bun test --isolate` this runs once per test file, without it once per run;
// `timeEveryTestFile` gives each file the load-scaled timeout either way. Bun binds a test's timeout when the test is
// registered, so nothing finer than a file is possible.
import { timeEveryTestFile } from './per-file-timeout.ts'
import { removeTempDirs } from './tmp.ts'
import { startWatchdog } from './watchdog.ts'

timeEveryTestFile()
startWatchdog()

import { afterAll } from 'bun:test'

// A finished file's heap is not given back to the OS until a full collection: without it a parallel worker keeps
// every file's garbage in its resident size (the full test step peaked at 4.7 GiB, 3.2 GiB with it).
afterAll(() => {
  removeTempDirs()
  Bun.gc(true)
})
