import {
  CapabilityCallError,
  type CallOptions,
  MAX_PROSE_TEXT_CHARS,
  MAX_STEWARD_FINDINGS,
  type VaultClusterInput,
  type VaultClusterOutput,
  type VaultPatchInput,
  isPrivateVaultPath,
  type VaultPatchOutput,
} from '@agent-workflows/capabilities'
import { defineWorkflow } from '@agent-workflows/runtime'
import type { HostWorkflow } from '../../operations.ts'
import { requireEvalPurpose } from '../eval-fixture.ts'
import { refusePatch } from './gate.ts'
import {
  PageInput,
  PageResult,
  type PageResultValue,
  VaultStewardInput,
  type VaultFindingValue,
  VaultStewardOutput,
  type VaultStewardOutputValue,
} from './schema.ts'
import { vaultStewardScorer } from './scorer.ts'
import { fixturePorts, type VaultPorts, vaultPorts } from './vault.ts'

const VAULT_STEWARD_ID = 'vault-steward'
const VAULT_STEWARD_VERSION = '2026-12-08.2'
const VAULT_STEWARD_PAGE_ID = 'vault-steward-page'
const PAGE_CONCURRENCY = 3

/** Pages a run rewrites at most; the port's weekly patch cap binds first. */
export const MAX_PAGES = 10
/** Records past their date are deleted by a lead, not patched. */
const SKIPPED_CHECKS = new Set(['retire-due'])
/** The checks a rewrite of the one page can usually settle: their pages come first, so the others never starve them. */
const REWRITABLE = new Set(['history', 'status', 'repeat'])
/** The port's answers that mean "not written", as opposed to a broken run. */
const PORT_REFUSALS = new Set([
  'INVALID_INPUT',
  'VAULT_CAP_REACHED',
  'VAULT_CLASS_REFUSED',
  'VAULT_HASH_MISMATCH',
  'VAULT_LINT_FAILED',
  'VAULT_LOCKED',
])

type WriteInput = {
  paths: string[]
  stdin: true
  content: string
  message: string
  expectHash: string
  effectKey: string
}

export type VaultStewardCaller = {
  call(id: 'steward.cluster', input: VaultClusterInput, options?: CallOptions): Promise<VaultClusterOutput>
} & {
  call(id: 'steward.patch', input: VaultPatchInput, options?: CallOptions): Promise<VaultPatchOutput>
} & {
  call(id: 'brain.write', input: WriteInput, options?: CallOptions): Promise<{ committed: boolean; sha: string }>
}

export interface VaultStewardDeps {
  registry: VaultStewardCaller
  ports?: VaultPorts
  /** Where `AGW_BRAIN_DIR` is read from. Default `process.env`. */
  env?: Record<string, string | undefined>
}

interface PagePlan {
  page: string
  findings: VaultFindingValue[]
}

const WAIT_TICK_MS = 30_000

/** Sleeps `ms` in ticks that keep the step's idle timer fresh; an abort ends it. */
async function wait(ms: number, signal: AbortSignal, progress: () => void): Promise<void> {
  for (let left = ms; left > 0; left -= WAIT_TICK_MS) {
    signal.throwIfAborted()
    progress()
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, WAIT_TICK_MS)))
  }
  signal.throwIfAborted()
}

/** The model orders the pages; the pages and their findings are the audit's, never the model's. */
export function planPages(findings: VaultFindingValue[], clusters: VaultClusterOutput['pages']): PagePlan[] {
  const byPage = new Map<string, VaultFindingValue[]>()
  for (const f of findings) byPage.set(f.page, [...(byPage.get(f.page) ?? []), f])
  const ordered = [...new Set([...clusters.map((c) => c.page), ...byPage.keys()])].flatMap((page) => {
    const own = byPage.get(page)
    return own ? [{ page, findings: own }] : []
  })
  const rank = (plan: PagePlan) => (plan.findings.some((f) => REWRITABLE.has(f.check)) ? 0 : 1)
  return ordered.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_PAGES)
}

/**
 * `vault-steward`: the vault audit's drift findings turned into at most one gated patch per page. Per page one rewrite
 * (`steward.patch`), the deterministic page gate with the prose keep gate, the vault's lint on a scratch copy and then `brain.write` with the hash of the page as read. A page that fails a gate is dropped and named. No
 * page is ever created. Without `write` nothing is written and the report carries each diff.
 */
export function createVaultSteward(deps: VaultStewardDeps): HostWorkflow[] {
  const { registry } = deps
  const env = deps.env ?? process.env
  const livePorts = deps.ports ?? vaultPorts(env)

  /** One page: read, rewrite, every gate. A child run per page, so a failed call costs that page only. */
  const pageChild = defineWorkflow({
    id: VAULT_STEWARD_PAGE_ID,
    version: VAULT_STEWARD_VERSION,
    input: PageInput,
    output: PageResult,
    async run(ctx, { page, findings, fixture }): Promise<PageResultValue> {
      const ports = fixture ? fixturePorts(fixture) : livePorts
      // What a rewrite of this page alone can settle; a page with none of those is still offered whole.
      const rewritable = findings.filter((f) => REWRITABLE.has(f.check))
      const targeted = rewritable.length ? rewritable : findings
      const checks = [...new Set(targeted.map((f) => f.check))]
      const known = new Set(findings.map((f) => f.check))
      const refuse = (reason: string): PageResultValue => ({ ok: false, page, reason })

      const read = await ctx.step('read', ({ callContext }) => {
        if (fixture) requireEvalPurpose(callContext, VAULT_STEWARD_ID)
        return ports.read(page)
      })
      if (!read) return refuse('no readable page at this path')
      const original = read.content
      if (original.length > MAX_PROSE_TEXT_CHARS) return refuse('the page is too long to rewrite')

      const written = await ctx.step('patch', ({ callContext }) =>
        registry.call(
          'steward.patch',
          {
            page,
            content: original,
            findings: targeted.slice(0, 20).map(({ check, message }) => ({ check, message: message.slice(0, 2_000) })),
          },
          callContext,
        ),
      )
      if (written.failure) return refuse(written.failure)
      const draft = `${written.text.trim()}\n`

      /** The page gate, then the vault's lint with this content in place. */
      const judge = (content: string, linted: { errors: string[]; checks: string[] }): string | null => {
        if (linted.errors.length > 0) return `vault-lint: ${linted.errors[0]?.slice(0, 200)}`
        const added = linted.checks.find((check) => !known.has(check) && !SKIPPED_CHECKS.has(check))
        if (added) return `the rewrite brings a new \`${added}\` finding`
        return checks.some((check) => !linted.checks.includes(check)) ? null : 'the finding is still there'
      }
      const cut = refusePatch(original, draft, checks)
      if (cut) return refuse(cut)
      const refused = judge(draft, await ctx.step('lint', () => ports.lint(page, draft)))
      if (refused) return refuse(refused)

      const diff = await ctx.step('diff', () => ports.diff(page, original, draft))
      return { ok: true, page, checks, content: draft, hash: read.hash, diff }
    },
  })

  const vaultSteward = defineWorkflow({
    id: VAULT_STEWARD_ID,
    version: VAULT_STEWARD_VERSION,
    input: VaultStewardInput,
    output: VaultStewardOutput,
    scorer: vaultStewardScorer,
    async run(ctx, input): Promise<VaultStewardOutputValue> {
      const { fixture } = input
      const ports = fixture ? fixturePorts(fixture) : livePorts
      const write = input.write && !fixture

      const findings = await ctx.step('audit', async ({ callContext }) => {
        if (fixture) requireEvalPurpose(callContext, VAULT_STEWARD_ID)
        const all = await ports.audit()
        // A finding in the diary or the person notes is skipped whatever the lint says: no rule can send the steward there.
        return all
          .filter((f) => !SKIPPED_CHECKS.has(f.check) && !isPrivateVaultPath(f.page))
          .slice(0, MAX_STEWARD_FINDINGS)
      })
      const clusters = findings.length
        ? await ctx.step('cluster', ({ callContext }) =>
            registry.call(
              'steward.cluster',
              { findings: findings.map((f) => ({ ...f, message: f.message.slice(0, 2_000) })) },
              callContext,
            ),
          )
        : { pages: [] }

      const plans = planPages(findings, clusters.pages)
      const results = await ctx.workflow(
        'pages',
        pageChild,
        plans.map((plan) => ({ ...plan, ...(fixture ? { fixture } : {}) })),
        { concurrency: PAGE_CONCURRENCY },
      )
      ctx.signal.throwIfAborted()

      const gated = results.flatMap((r) => (r?.ok ? [r] : []))
      const dropped = results.flatMap((r, i) => {
        if (r?.ok) return []
        return [{ page: plans[i]?.page ?? '', reason: r?.reason ?? 'the page run failed' }]
      })

      // One step, in order: the port counts its weekly cap from the commits before it.
      const refusals = write
        ? await ctx.step('write', async ({ callContext, key, signal, progress }) => {
            // Last week's run committed about this time: wait the minutes until the port's cap no longer counts it.
            if (gated.length) await wait(await ports.patchWindowWaitMs(Date.now()), signal, progress)
            const refused: { page: string; reason: string }[] = []
            for (const { page, checks, content, hash } of gated) {
              try {
                await registry.call(
                  'brain.write',
                  {
                    paths: [page],
                    stdin: true,
                    content,
                    message: `vault: patch ${page} (${checks.join(', ')})`,
                    expectHash: hash,
                    effectKey: key,
                  },
                  callContext,
                )
              } catch (error) {
                if (!(error instanceof CapabilityCallError) || !PORT_REFUSALS.has(error.code)) throw error
                // A re-run of this step finds its own earlier write: the page already is the patch.
                if (error.code === 'VAULT_HASH_MISMATCH' && (await ports.read(page))?.content === content) continue
                refused.push({ page, reason: `${error.code}: ${error.message}` })
              }
            }
            return refused
          })
        : []

      const patched = gated
        .filter((r) => !refusals.some((x) => x.page === r.page))
        .map(({ page, checks, content, diff }) => ({ page, checks, content, diff }))
      const counts = `patched ${patched.length}, dropped ${dropped.length}, port-refused ${refusals.length}`
      const digest = `vault-steward: ${counts}${write ? '' : ' (dry run, nothing written)'}`
      const text = [
        ...(write ? [] : patched.map((p) => p.diff.trimEnd())),
        ...dropped.map((d) => `dropped ${d.page}: ${d.reason}`),
        ...refusals.map((d) => `port-refused ${d.page}: ${d.reason}`),
        digest,
      ].join('\n')
      return { write, patched, dropped, portRefused: refusals, text }
    },
  })

  return [
    {
      workflow: vaultSteward,
      summary: "Patch the vault audit's drift findings, one gated rewrite per page; a dry run without --commit",
      cli: { mutating: true, commitField: 'write', defaultFormat: 'plain', plainField: 'text' },
    },
    { workflow: pageChild, internal: true },
  ]
}
