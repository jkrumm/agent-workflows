import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDir } from '../src/tmp.ts'

const PRELOAD = resolve(import.meta.dir, '..', 'src', 'preload.ts')

test('a bare bun test gives the second file the load-scaled timeout, not the 5 s default', async () => {
  const dir = tempDir('agw-timeout-')
  writeFileSync(join(dir, 'bunfig.toml'), `[test]\npreload = [${JSON.stringify(PRELOAD)}]\n`)
  writeFileSync(join(dir, 'a.test.ts'), `import { test } from 'bun:test'\ntest('first', () => {})\n`)
  // Just past bun's 5 s default, well under the floor of the load-scaled one.
  writeFileSync(join(dir, 'b.test.ts'), `import { test } from 'bun:test'\ntest('slow', () => Bun.sleep(5200))\n`)

  const proc = Bun.spawn([process.execPath, 'test', './a.test.ts', './b.test.ts'], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = await new Response(proc.stderr).text()

  expect({ code: await proc.exited, output }).toMatchObject({ code: 0 })
})
