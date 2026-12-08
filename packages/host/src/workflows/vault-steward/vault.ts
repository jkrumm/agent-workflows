import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { classOf, openVault, readNote } from '@agent-workflows/capabilities'
import { createExec, type Env, type Exec } from '../../process.ts'
import type { VaultFindingValue } from './schema.ts'

/** What the steward reads of the vault. It never writes there: that is `brain.write`'s. */
export interface VaultPorts {
  /** The drift findings of `make vault-audit` on pages of the `knowledge` class. */
  audit(): Promise<VaultFindingValue[]>
  /** A page as it is now, with its git blob sha; null for a page that is missing or not readable. */
  read(page: string): Promise<{ content: string; hash: string } | null>
  /** The vault's lint with `content` in place of the page, run on a scratch copy. */
  lint(page: string, content: string): Promise<{ errors: string[]; checks: string[] }>
  diff(page: string, before: string, after: string): Promise<string>
  /** How long until last week's patches leave the port's 7-day cap window, when that is within a few hours; else 0. */
  patchWindowWaitMs(now: number): Promise<number>
}

const HELPER_TIMEOUT_MS = 5 * 60_000
const WEEK_MS = 7 * 24 * 60 * 60_000
/** The weekly run fires 7 days after the last one, give or take the minutes its model calls take. */
const MAX_WINDOW_WAIT_MS = 2 * 60 * 60_000
const VERDICT = /^vault-audit: (ok - no drift finding|FAIL - \d+ drift finding)/

/** git's blob sha of the text, so the hash the port checks is the hash of exactly the bytes the writer read. */
export const blobHash = (content: string): string => {
  const bytes = Buffer.from(content, 'utf8')
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/** The audit's lines as findings; throws unless the last word is the audit's own verdict (an empty list must mean clean). */
export function parseAudit(stdout: string): VaultFindingValue[] {
  const lines = stdout.split('\n').filter(Boolean)
  if (!lines.some((line) => VERDICT.test(line)))
    throw new Error(`make vault-audit gave no verdict: ${lines.slice(-3).join(' | ').slice(0, 300)}`)
  return lines.flatMap((line) => {
    const [page, check, ...message] = line.split('\t')
    return page && check && message.length ? [{ page, check, message: message.join('\t') }] : []
  })
}

export function vaultPorts(env: Env = process.env, exec: Exec = createExec(env)): VaultPorts {
  const open = () => openVault({ env })
  const scratch = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(tmpdir(), 'agw-vault-steward-'))
    try {
      return await use(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  const run = (argv: string[], cwd: string) => exec(argv, { cwd, timeoutMs: HELPER_TIMEOUT_MS })

  return {
    async audit() {
      const vault = await open()
      const out = await run(['make', '--no-print-directory', 'vault-audit'], vault.root)
      return parseAudit(out.stdout).filter((f) => classOf(vault.classes, f.page)?.name === 'knowledge')
    },
    async read(page) {
      const note = await readNote(await open(), page)
      if (!note || note.truncated) return null
      return { content: note.text, hash: blobHash(note.text) }
    },
    async lint(page, content) {
      const { root } = await open()
      return scratch(async (dir) => {
        // With .git: the lint reads `git ls-files` to check the write classes. A clone where the file system has one.
        await cp(root, dir, {
          recursive: true,
          mode: constants.COPYFILE_FICLONE,
          filter: (source) => basename(source) !== 'node_modules',
        })
        await writeFile(join(dir, page), content)
        const out = await run(['node', '.scripts/vault-lint.mjs', '--drift', '--json'], dir)
        let report: { errors?: unknown[]; findings?: { page: string; check: string }[] }
        try {
          report = JSON.parse(out.stdout) as typeof report
        } catch {
          return { errors: [`vault-lint gave no JSON report: ${out.stderr.trim().slice(0, 200)}`], checks: [] }
        }
        if (!Array.isArray(report.errors) || !Array.isArray(report.findings))
          return { errors: ['vault-lint report has no errors and findings lists'], checks: [] }
        return {
          errors: report.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))),
          checks: report.findings.filter((f) => f.page === page).map((f) => f.check),
        }
      })
    },
    async patchWindowWaitMs(now) {
      const { root } = await open()
      const out = await run(
        [
          'git',
          'log',
          `--since=${new Date(now - WEEK_MS).toISOString()}`,
          '--format=%ct%x09%(trailers:key=Vault-Port,valueonly,separator=%x2C)',
          'HEAD',
        ],
        root,
      )
      const leaving = out.stdout.split('\n').flatMap((line) => {
        const [ct, trailers = ''] = line.split('\t')
        const left = Number(ct) * 1000 + WEEK_MS - now
        const patch = trailers.split(',').some((v) => v.trim().toLowerCase() === 'patch')
        return patch && left > 0 && left <= MAX_WINDOW_WAIT_MS ? [left] : []
      })
      // A second past the boundary: commit times have no finer grain.
      return leaving.length ? Math.max(...leaving) + 1000 : 0
    },
    async diff(page, before, after) {
      return scratch(async (dir) => {
        for (const [side, text] of [
          ['a', before],
          ['b', after],
        ] as const) {
          await mkdir(dirname(join(dir, side, page)), { recursive: true })
          await writeFile(join(dir, side, page), text)
        }
        const out = await run(
          ['git', '-c', 'core.quotePath=false', 'diff', '--no-index', '--no-prefix', '--', `a/${page}`, `b/${page}`],
          dir,
        )
        // `git diff --no-index` exits 1 when the files differ.
        if (out.code !== 0 && out.code !== 1) throw new Error(`git diff failed: ${out.stderr.trim().slice(0, 200)}`)
        return out.stdout
      })
    },
  }
}

/** An eval case as a vault: the pages in memory, no lint errors, every finding taken as resolved. */
export function fixturePorts(fixture: { findings: VaultFindingValue[]; pages: Record<string, string> }): VaultPorts {
  return {
    audit: async () => fixture.findings,
    read: async (page) => {
      const content = fixture.pages[page]
      return content === undefined ? null : { content, hash: blobHash(content) }
    },
    lint: async () => ({ errors: [], checks: [] }),
    diff: async (page, before, after) => `--- ${page}\n${before}\n+++ ${page}\n${after}`,
    patchWindowWaitMs: async () => 0,
  }
}
