// A deploy's SIGTERM reaches the whole process group of a platform process (`secrets-run` signals the group of its
// child). A durable step's ffmpeg must not take it: the run stays resumable and the next process ends it.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freshSchema, inspector, until } from '@agent-workflows/testing/pg'

const WORKER = new URL('./deploy-cut-worker.ts', import.meta.url).pathname

const dir = mkdtempSync(join(tmpdir(), 'agw-deploy-cut-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A worker that leads its own process group, with `script` as its `ffmpeg` (the audio comes back on stdout). */
function worker(name: string, script: string, env: Record<string, string>) {
  const bin = mkdtempSync(join(dir, `${name}-`))
  writeFileSync(join(bin, 'ffmpeg'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return Bun.spawn([process.execPath, WORKER], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    detached: true,
  })
}

async function scenario(name: string) {
  const db = freshSchema(name)
  const sql = inspector(db.schema)
  const status = async () =>
    (await sql.pool.query<{ status: string }>(`select status from "${db.schema}".runs`).catch(() => undefined))?.rows[0] // before the migration
      ?.status
  return { db, sql, status, env: { CUT_SCHEMA: db.schema } }
}

describe('a durable step with an ffmpeg child', () => {
  test("survives the shutdown signal: the run is not failed, and the next process resumes it to 'done'", async () => {
    const s = await scenario('deploycut')
    const started = join(dir, 'started')
    // The first call runs until it is killed, and exits 255 on SIGTERM as ffmpeg does; the next one succeeds.
    const ffmpeg = `[ -f ${started} ] && { printf ok; exit 0; }
trap 'exit 255' TERM
: > ${started}
while :; do sleep 0.05; done`
    const first = worker('first', ffmpeg, { ...s.env, CUT_START: '1' })
    let second: ReturnType<typeof worker> | undefined
    try {
      await until(() => existsSync(started) || undefined, 'the ffmpeg child')
      process.kill(-first.pid, 'SIGTERM')
      expect(await first.exited).toBe(0)
      expect(await s.status()).toBe('running')

      second = worker('second', ffmpeg, s.env)
      await until(async () => ((await s.status()) === 'done' ? true : undefined), 'the resumed run', 15_000)
    } finally {
      first.kill('SIGKILL')
      second?.kill('SIGKILL')
      await second?.exited
      await s.sql.close()
      await s.db.drop()
    }
  }, 30_000)

  test('still fails when ffmpeg fails with no shutdown', async () => {
    const s = await scenario('deployfail')
    const child = worker('broken', 'echo "bad input" >&2; exit 1', { ...s.env, CUT_START: '1' })
    try {
      await until(async () => ((await s.status()) === 'failed' ? true : undefined), 'the failed run', 15_000)
      const { rows } = await s.sql.pool.query<{ error: string }>(`select error from "${s.db.schema}".steps`)
      expect(rows[0]?.error).toContain('ffmpeg compressForStt failed (1): bad input')
    } finally {
      child.kill('SIGKILL')
      await child.exited
      await s.sql.close()
      await s.db.drop()
    }
  }, 30_000)
})
