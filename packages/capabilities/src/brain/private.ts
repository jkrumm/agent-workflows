/**
 * The vault folders the podcast and the steward never read: the owner's diary and his person notes. The podcast's
 * source reader, its brain port and the steward import this one list, so a folder added here is refused by all three
 * at once. `agw brain` and `agw vault` do not import it: they still read these folders, as the owner decided.
 */
import { posix } from 'node:path'

export const PRIVATE_VAULT_PREFIXES = ['Areas/Tagebuch/', 'Areas/Personen/'] as const

/**
 * Whether a path lies inside a private folder. The path is posix-normalised first (`./` and `.` segments and `..` go,
 * as the capability's own path check does), so `./Areas/Tagebuch/x.md` is the same note to this check and to the vault.
 */
export function isPrivateVaultPath(path: string): boolean {
  const lower = posix.normalize(path.normalize('NFC')).toLowerCase()
  return PRIVATE_VAULT_PREFIXES.some((prefix) => lower.startsWith(prefix.toLowerCase()))
}
