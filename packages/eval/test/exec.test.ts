import { expect, test } from 'bun:test'
import { exec } from '../src/exec.ts'

test('a timeout ends a grandchild that holds the pipes, so the call returns', async () => {
  const startedAt = Date.now()
  const out = await exec('sh', ['-c', 'echo out; sleep 30 & wait'], { timeoutMs: 200 })
  expect(out.code).not.toBe(0)
  expect(out.stdout).toBe('out\n')
  expect(Date.now() - startedAt).toBeLessThan(5000)
})
