import { join } from 'node:path'
import { defineWorkflowModule } from '../registry.ts'
import { plainSuite } from '../suite.ts'
import { createVaultSteward } from './index.ts'

/** The eval set is committed beside the module: every case is a `fixture` of synthetic pages, never written. */
export const CASES_PATH = join(import.meta.dir, 'eval', 'cases.jsonl')

export default defineWorkflowModule({
  id: 'vault-steward',
  create: (deps) => createVaultSteward({ registry: deps.registry, logger: deps.logger }),
  suite: { read: () => plainSuite.read(CASES_PATH) },
})
