import { z } from 'zod'

export const VaultFinding = z.object({ page: z.string().min(1), check: z.string().min(1), message: z.string() })
export type VaultFindingValue = z.output<typeof VaultFinding>

const fixture = z
  .object({ findings: z.array(VaultFinding).max(50), pages: z.record(z.string(), z.string().max(60_000)) })
  .optional()
  .describe('Eval only: these findings and pages instead of the vault; never written')

export const VaultStewardInput = z
  .object({
    write: z
      .boolean()
      .default(false)
      .describe('Commit the patches through the vault write port; the CLI sets it from --commit. Off: a dry run'),
    fixture,
  })
  .strict()

/** The page child's input: one page and its findings. */
export const PageInput = z.object({ page: z.string(), findings: z.array(VaultFinding).min(1), fixture })

export const PageResult = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    page: z.string(),
    checks: z.array(z.string()),
    content: z.string().describe('The page that passed every gate'),
    hash: z.string().describe('The blob sha of the page as it was read'),
    diff: z.string(),
  }),
  z.object({ ok: z.literal(false), page: z.string(), reason: z.string() }),
])
export type PageResultValue = z.output<typeof PageResult>
export type VaultStewardInputValue = z.output<typeof VaultStewardInput>

const refusal = z.object({ page: z.string(), reason: z.string() })

export const VaultStewardOutput = z.object({
  write: z.boolean(),
  patched: z
    .array(z.object({ page: z.string(), checks: z.array(z.string()), content: z.string(), diff: z.string() }))
    .describe('Pages written, or in a dry run the pages that passed every gate'),
  dropped: z.array(refusal).describe('Pages a gate refused'),
  portRefused: z.array(refusal).describe('Pages the vault write port refused'),
  text: z.string().describe('The report: in a dry run each diff, then the refused pages; the digest line last'),
})
export type VaultStewardOutputValue = z.output<typeof VaultStewardOutput>
