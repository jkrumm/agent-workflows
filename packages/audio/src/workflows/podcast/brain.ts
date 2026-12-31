import { isPrivateVaultPath, PRIVATE_VAULT_PREFIXES } from '@agent-workflows/capabilities'
import type { HostRegistry } from '../../../../host/src/workflows/index.ts'
import type { CallOf } from '../../capability-call.ts'
import type { BrainPort } from './ports.ts'

// The vault through the platform's capabilities `brain.search` and `brain.read`, called in-process (`call`): the same
// validation and path containment (`wiki/`, `Areas/`, `Projects/`, no dotfiles, real path inside the vault) as for an
// agent behind the tool gate. Typed by the registry: the calls carry the capabilities' declared input and output.
// The diary and the person notes (`PRIVATE_VAULT_PREFIXES`) are dropped here too: a hit there is not returned, a read of
// one is "not found", on the path asked for and on the path the capability resolved.

export interface BrainCapabilities {
  search: CallOf<'brain.search'>
  read: CallOf<'brain.read'>
}

/** The two vault capabilities out of the host's registry. */
export function brainCapabilities(registry: Pick<HostRegistry, 'get'>): BrainCapabilities {
  return { search: registry.get('brain.search'), read: registry.get('brain.read') }
}

const privateReason = (path: string) =>
  `"${path}": the diary and the person notes (${PRIVATE_VAULT_PREFIXES.join(', ')}) are not read by the podcast`

export function brainPort(capabilities: BrainCapabilities): BrainPort {
  return {
    async search(query, limit, signal) {
      const result = await capabilities.search.call({ query, maxResults: limit }, { signal })
      return { matches: result.matches.filter((m) => !isPrivateVaultPath(m.path)), warnings: result.warnings }
    },
    async read(path, maxChars, signal) {
      if (isPrivateVaultPath(path)) return { found: false, reason: privateReason(path) }
      const note = await capabilities.read.call({ note: path, maxChars }, { signal })
      if (!note.found) return { found: false, reason: note.reason }
      if (isPrivateVaultPath(note.path)) return { found: false, reason: privateReason(path) }
      const { frontmatter, body, truncated } = note
      return { found: true, path: note.path, frontmatter, body, truncated }
    },
  }
}
