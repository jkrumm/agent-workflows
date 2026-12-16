import type { HostRegistry } from '../../../../host/src/workflows/index.ts'
import type { CallOf } from '../../capability-call.ts'
import type { BrainPort } from './ports.ts'

// The vault through the platform's capabilities `brain.search` and `brain.read`, called in-process (`call`): the same
// validation and path containment (`wiki/`, `Areas/`, `Projects/`, no dotfiles, real path inside the vault) as for an
// agent behind the tool gate. Typed by the registry: the calls carry the capabilities' declared input and output.

export interface BrainCapabilities {
  search: CallOf<'brain.search'>
  read: CallOf<'brain.read'>
}

/** The two vault capabilities out of the host's registry. */
export function brainCapabilities(registry: Pick<HostRegistry, 'get'>): BrainCapabilities {
  return { search: registry.get('brain.search'), read: registry.get('brain.read') }
}

export function brainPort(capabilities: BrainCapabilities): BrainPort {
  return {
    async search(query, limit, signal) {
      const result = await capabilities.search.call({ query, maxResults: limit }, { signal })
      return { matches: result.matches, warnings: result.warnings }
    },
    async read(path, maxChars, signal) {
      const note = await capabilities.read.call({ note: path, maxChars }, { signal })
      if (!note.found) return { found: false, reason: note.reason }
      const { frontmatter, body, truncated } = note
      return { found: true, path: note.path, frontmatter, body, truncated }
    },
  }
}
