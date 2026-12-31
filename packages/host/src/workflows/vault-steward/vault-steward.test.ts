import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createCapabilities, type VaultPatchOutput } from '@agent-workflows/capabilities'
import { createVaultSteward, MAX_PAGES, planPages } from './index.ts'
import { refusePatch } from './gate.ts'
import type { VaultStewardOutputValue } from './schema.ts'
import { blobHash, parseAudit, vaultPorts } from './vault.ts'

/** What the fake registry and context read of an input; the workflow's own types are checked by tsc. */
type Loose = { page: string; content: string; text: string; findings?: { check: string }[] }

const base = tempDir('agw-vault-steward-test-')
afterAll(() => rmSync(base, { recursive: true, force: true }))

const PAGE = 'Areas/Home/Router.md'
const BEFORE = '# Router\n\nThe router sits in the hallway cupboard.\n\nStand 2026-08-01: the guest network is on.\n'
const AFTER = '# Router\n\nThe router sits in the hallway cupboard.\n\nThe guest network is switched on.\n'

// The fake vault lint: BROKEN is an error, a "Stand 20" line is a history finding.
const LINT = `import { readFileSync, readdirSync } from 'node:fs'
const pages = readdirSync('.', { recursive: true }).filter((p) => p.endsWith('.md'))
const errors = pages.filter((p) => readFileSync(p, 'utf8').includes('BROKEN')).map((p) => p + ': broken')
const findings = pages.filter((p) => readFileSync(p, 'utf8').includes('Stand 20')).map((page) => ({ page, check: 'history' }))
console.log(JSON.stringify({ ok: errors.length === 0, errors, findings }))
`

const CLASSES = {
  version: 1,
  classes: {
    knowledge: { agentRead: true, committed: true, paths: ['wiki/**', 'Areas/**'] },
    derived: { agentRead: false, committed: true, paths: ['Areas/Documents/**'] },
  },
  ignore: ['.*/**', 'Makefile'],
}

let n = 0
function makeVault(pages: Record<string, string>, audit: [string, string][]) {
  const root = join(base, `v${n++}`)
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  put('.scripts/vault-lint.mjs', LINT)
  put('.scripts/vault-classes.json', JSON.stringify(CLASSES))
  put(
    '.audit',
    [
      ...audit.map(([page, check]) => `${page}\t${check}\tmessage`),
      `vault-audit: FAIL - ${audit.length} drift finding(s)`,
      '',
    ].join('\n'),
  )
  put('Makefile', 'vault-audit:\n\t@cat .audit; exit 1\n')
  for (const [rel, text] of Object.entries(pages)) put(rel, text)
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('add', '-A')
  git('commit', '-qm', 'seed')
  return { root, put, git, read: (rel: string) => readFileSync(join(root, rel), 'utf8') }
}

interface Fakes {
  patch?: (page: string, content: string) => string | VaultPatchOutput
  /** Collects the checks the writer was asked for. */
  asked?: string[]
  windowWaitMs?: () => Promise<number>
}

async function run(vault: ReturnType<typeof makeVault>, fakes: Fakes = {}, write = true) {
  const env = { ...process.env, AGW_BRAIN_DIR: vault.root }
  const port = createCapabilities(
    undefined,
    {},
    {},
    { env, write: { lockDir: join(vault.root, '..', `lock${n}`) } },
  ).find((c) => c.id === 'brain.write')
  const patched: string[] = []
  const registry = {
    async call(id: string, input: Loose): Promise<unknown> {
      if (id === 'brain.write') return port?.call(input as never)
      if (id === 'steward.cluster') return { pages: [] }
      if (id === 'steward.patch') {
        patched.push(input.page)
        fakes.asked?.push(...(input.findings?.map((f) => f.check) ?? []))
        const out = fakes.patch?.(input.page, input.content) ?? AFTER
        return typeof out === 'string' ? { text: out, model: 'fake' } : out
      }
      throw new Error(`unexpected ${id}`)
    },
  }
  const [entry] = createVaultSteward({
    registry: registry as never,
    env,
    ports: { ...vaultPorts(env), ...(fakes.windowWaitMs ? { patchWindowWaitMs: fakes.windowWaitMs } : {}) },
  })
  const signal = new AbortController().signal
  type Child = { input: { parse(value: unknown): unknown }; run(ctx: unknown, input: unknown): Promise<unknown> }
  type Body = (scope: unknown) => unknown
  const ctx: Record<string, unknown> = {
    runId: 'run-1',
    signal,
    step: async (id: string, body: Body) =>
      body({ callContext: { signal, addUsage: () => {} }, key: `run-1:${id}`, signal, progress: () => {} }),
    workflow: async (_id: string, child: Child, inputs: unknown[]) =>
      Promise.all(inputs.map((input) => child.run(ctx, child.input.parse(input)))),
  }
  const workflow = entry?.workflow as unknown as Child
  const out = (await workflow.run(ctx, workflow.input.parse({ write }))) as VaultStewardOutputValue
  return { out, patched }
}

const digestOf = (out: VaultStewardOutputValue) => out.text.split('\n').at(-1)

describe('vault-steward', () => {
  test('a patched page is committed through the port, and the digest line is the last output', async () => {
    const vault = makeVault({ [PAGE]: BEFORE }, [[PAGE, 'history']])
    const { out } = await run(vault)
    expect(vault.read(PAGE)).toBe(AFTER)
    expect(vault.git('log', '-1', '--format=%s').trim()).toBe(`vault: patch ${PAGE} (history)`)
    expect(digestOf(out)).toBe('vault-steward: patched 1, dropped 0, port-refused 0')
  })

  test('the write waits out the cap window first, and a dry run never asks', async () => {
    const asked: string[] = []
    const vault = makeVault({ [PAGE]: BEFORE }, [[PAGE, 'history']])
    const windowWaitMs = async () => {
      asked.push(vault.read(PAGE))
      return 5
    }
    await run(vault, { windowWaitMs }, false)
    expect(asked).toEqual([])
    await run(vault, { windowWaitMs })
    expect(asked).toEqual([BEFORE])
    expect(vault.read(PAGE)).toBe(AFTER)
  })

  test('a dry run prints the diff and writes nothing', async () => {
    const vault = makeVault({ [PAGE]: BEFORE }, [[PAGE, 'history']])
    const { out } = await run(vault, {}, false)
    expect(out.text).toContain('-Stand 2026-08-01: the guest network is on.')
    expect(out.text).toContain('+The guest network is switched on.')
    expect(vault.git('status', '--short')).toBe('')
    expect(vault.git('rev-list', '--count', 'HEAD').trim()).toBe('1')
    expect(digestOf(out)).toBe('vault-steward: patched 1, dropped 0, port-refused 0 (dry run, nothing written)')
  })

  test('a finding on a derived page and a retire-due finding are skipped', async () => {
    const derived = 'Areas/Documents/Scan.md'
    const vault = makeVault({ [derived]: BEFORE, [PAGE]: BEFORE }, [
      [derived, 'history'],
      [PAGE, 'retire-due'],
    ])
    const { out, patched } = await run(vault)
    expect(patched).toEqual([])
    expect(digestOf(out)).toBe('vault-steward: patched 0, dropped 0, port-refused 0')
  })

  test('a page whose hash changed between read and write is not written', async () => {
    const vault = makeVault({ [PAGE]: BEFORE }, [[PAGE, 'history']])
    const edited = `${BEFORE}\nThe owner typed this meanwhile.\n`
    const { out } = await run(vault, {
      patch: () => {
        vault.put(PAGE, edited)
        return AFTER
      },
    })
    expect(vault.read(PAGE)).toBe(edited)
    expect(out.portRefused[0]?.reason).toStartWith('VAULT_HASH_MISMATCH')
    expect(digestOf(out)).toBe('vault-steward: patched 0, dropped 0, port-refused 1')
  })

  test.each([
    ['a lint error', { patch: () => AFTER.replace('switched on', 'BROKEN') }, 'vault-lint'],
    ['a finding the rewrite leaves', { patch: () => BEFORE.replace('is on.', 'is up.') }, 'still there'],
    ['a failed prose gate', { patch: () => AFTER.replace('is switched on', 'is a seamless one') }, 'prose gate'],
    ['a rewrite that drops the page', { patch: () => '# Router\n' }, 'drops too much'],
    [
      'a writer that cannot',
      { patch: () => ({ text: '', model: 'fake', failure: 'writer cannot: needs a split' }) },
      'cannot',
    ],
  ] as [string, Fakes, string][])('%s drops the page', async (_name, fakes, reason) => {
    const vault = makeVault({ [PAGE]: BEFORE }, [[PAGE, 'history']])
    const { out } = await run(vault, fakes)
    expect(vault.read(PAGE)).toBe(BEFORE)
    expect(out.dropped[0]?.page).toBe(PAGE)
    expect(out.dropped[0]?.reason).toContain(reason)
    expect(out.text).toContain(`dropped ${PAGE}`)
    expect(digestOf(out)).toBe('vault-steward: patched 0, dropped 1, port-refused 0')
  })

  test('the writer gets only what a rewrite can settle; the finding it leaves does not refuse the page', async () => {
    const vault = makeVault({ [PAGE]: BEFORE }, [
      [PAGE, 'length'],
      [PAGE, 'history'],
    ])
    const asked: string[] = []
    const { out } = await run(vault, { asked })
    expect(asked).toEqual(['history'])
    expect(out.patched[0]?.checks).toEqual(['history'])
  })

  test('a finding in the diary or the person notes is skipped, whatever the lint says', async () => {
    const diary = 'Areas/Tagebuch/2026-01-01.md'
    const person = 'Areas/Personen/Anna.md'
    const vault = makeVault({ [diary]: BEFORE, [person]: BEFORE }, [
      [diary, 'history'],
      [person, 'history'],
    ])
    const { out, patched } = await run(vault)
    expect(patched).toEqual([])
    expect(vault.read(diary)).toBe(BEFORE)
    expect(vault.read(person)).toBe(BEFORE)
    expect(digestOf(out)).toBe('vault-steward: patched 0, dropped 0, port-refused 0')
  })

  test('a finding on a missing page creates no note', async () => {
    const missing = 'Areas/Home/Gone.md'
    const vault = makeVault({ [PAGE]: BEFORE }, [[missing, 'history']])
    const { out, patched } = await run(vault)
    expect(patched).toEqual([])
    expect(existsSync(join(vault.root, missing))).toBe(false)
    expect(out.dropped).toEqual([{ page: missing, reason: 'no readable page at this path' }])
  })
})

describe('parts', () => {
  test('an audit without a verdict line fails instead of reading as clean', () => {
    expect(() => parseAudit('make: *** No rule to make target\n')).toThrow('no verdict')
    expect(parseAudit('vault-audit: ok - no drift finding\n')).toEqual([])
  })

  test('the blob hash is git’s', () => {
    expect(blobHash('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
  })

  test('rewritable pages come first, at most MAX_PAGES, and the model adds no page', () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      page: `p${i}`,
      check: i === 11 ? 'history' : 'length',
      message: '',
    }))
    const plan = planPages(findings, [
      { page: 'invented', checks: [] },
      { page: 'p3', checks: [] },
    ])
    expect(plan.map((p) => p.page).slice(0, 2)).toEqual(['p11', 'p3'])
    expect(plan).toHaveLength(MAX_PAGES)
  })

  test('the page gate refuses an appended note, a changed key and a lost or retargeted link', () => {
    const page =
      '---\ntype: x\n---\n\nSee [the docs](https://example.com) and [the plan](Plan.md) for the long story of this router, which sits in the hallway cupboard and serves both floors.\nThe guest network has its own password, printed on the card that hangs next to the front door.\n'
    const refused = (candidate: string, checks = ['history']) => refusePatch(page, candidate, checks)
    expect(refused(`${page}\nUpdate: more text appended to the end of the page here.\n`)).toContain('appends')
    expect(refused(page.replace('(https://example.com)', '(the-admin-page)  '))).not.toBeNull()
    expect(refused(page.replace('(Plan.md)', '(Other.md)'))).toContain('link target')
    const spaced = page.replace('(Plan.md)', '(<Home/My Plan.md>)')
    expect(refusePatch(spaced, spaced.replace('My Plan', 'My Notes'), [])).toContain('link target')
    expect(refused(page.replace('type: x', 'type: y'))).toContain('frontmatter')
    expect(refused(page.replace('type: x', 'type: y'), ['tree'])).toBeNull()
    expect(refused(page.replace('---\ntype: x\n---\n\n', ''), ['tree'])).toContain('lost the frontmatter')
    expect(refused(page.replace('type: x', 'type: x\ndrift-ok: [length]'), ['tree'])).toContain('drift-ok')
  })

  test('the page gate keeps every number but a date', () => {
    const page =
      'Stand 2026-08-01: the box costs 285 euro, it sits in the hallway cupboard, it serves both floors of the house, and the guest network of August 2026 stays on all week for every visitor who asks for the card by the door.\n'
    const fixed = page.replace('Stand 2026-08-01: ', '').replace(' of August 2026', '')
    expect(refusePatch(page, fixed, ['history'])).toBeNull()
    expect(refusePatch(page, fixed.replace('285', 'some'), ['history'])).toContain('the number 285')
  })

  test('a port or a range is no date, and a repeat fix may drop a second copy of a number', () => {
    const page =
      'The service listens on Port 2049 and the range 8000-8099, as the long note about the router in the cupboard says. It costs 285 euro, and again: it costs 285 euro. Seen on 01.08.2026 and 8. August 2026.\n'
    const refused = (candidate: string, check = 'history') => refusePatch(page, candidate, [check])
    expect(refused(page.replace('Port 2049', 'the port'))).toContain('the number 2049')
    expect(refused(page.replace('8000-8099', '9000-9099'))).toContain('the number 8000')
    expect(refused(page.replace(' Seen on 01.08.2026 and 8. August 2026.', ' Seen twice.'))).toBeNull()
    const once = page.replace(' and again: it costs 285 euro', ' as said')
    expect(refused(once)).toContain('the number 285')
    expect(refused(once, 'repeat')).toBeNull()
  })

  test('a patch of nearly a week ago is waited out of the cap window, an older or newer one is not', async () => {
    const vault = makeVault({ [PAGE]: BEFORE }, [])
    const ports = vaultPorts({ ...process.env, AGW_BRAIN_DIR: vault.root })
    const now = Date.now()
    const week = 7 * 24 * 60 * 60_000
    const commit = (at: number) =>
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'vault: patch', '-m', 'Vault-Port: patch'], {
        cwd: vault.root,
        env: { ...process.env, GIT_COMMITTER_DATE: new Date(at).toISOString() },
      })
    commit(now - week + 30 * 60_000)
    const waited = await ports.patchWindowWaitMs(now)
    expect(waited).toBeGreaterThan(29 * 60_000)
    expect(waited).toBeLessThanOrEqual(30 * 60_000 + 1000)
    expect(await ports.patchWindowWaitMs(now + 60 * 60_000)).toBe(0)
    expect(await ports.patchWindowWaitMs(now - 3 * 24 * 60 * 60_000)).toBe(0)
  })
})
