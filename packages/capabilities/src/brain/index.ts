import { type BrainDeps } from './vault.ts'
import { createRead } from './read.ts'
import { createSearch } from './search.ts'
import { createWrite } from './write.ts'

export type { BrainDeps } from './vault.ts'

/** The vault tools as capabilities over `AGW_BRAIN_DIR`: `brain.search` and `brain.read` read, `brain.write` is the write port. */
export function createBrainCapabilities(deps: BrainDeps = {}) {
  return [createSearch(deps), createRead(deps), createWrite(deps)] as const
}
