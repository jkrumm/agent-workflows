import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isPrivateVaultPath, PRIVATE_VAULT_PREFIXES } from '@agent-workflows/capabilities'

// `sourcePaths`: the notes the owner names as an episode's source, read as legacy read them (audio-gateway
// `podcast-research.ts` `resolveInVault` / `readBrainNotes`): any non-hidden `.md` inside the vault, raw (frontmatter
// included), symlink-safe. Deliberately wider than the vault capability the research agent's tools use (`wiki/`,
// `Areas/`, `Projects/` only), but never the diary and the person notes (`PRIVATE_VAULT_PREFIXES`): the source is the caller's own choice of notes (an `Inbox/` draft included), the agent's
// reads are the model's. A symlinked note may also resolve to a markdown note in a sibling repo under the vault's
// parent directory (`~/SourceRoot` by default); anywhere else a symlink is refused. A note is never cut: one above the source limit fails
// the run with a clear error.

/** Legacy's limit on the whole source; a single note above it can never fit. */
export const SOURCE_NOTE_MAX_CHARS = 200_000

export interface SourceReader {
  /** The note's raw text; throws a message naming the path when it may not be read or is too long. */
  read(path: string): Promise<string>
}

/** `.md` only, no path segment starting with "." (no `.obsidian/`, no dotfile, no hidden directory). */
function allowed(rel: string): boolean {
  const segments = rel.split(/[\\/]/).filter(Boolean)
  if (segments.some((segment) => segment.startsWith('.'))) return false
  return rel.toLowerCase().endsWith('.md')
}

/**
 * The path on disk for a vault-relative path, segment by segment: the entry whose name is the segment's NFC form. A
 * vault synced from macOS can hold either form of a name and Linux file systems keep the bytes as written (APFS
 * matches either), so the file system alone does not settle it; this matches on any of them, as the vault capability
 * does (`canonical`). `null` when a segment has no such entry. `.` and `..` were refused before this runs.
 */
async function onDisk(root: string, rel: string): Promise<string | null> {
  let dir = root
  for (const segment of rel.split(sep).filter(Boolean)) {
    const wanted = segment.normalize('NFC')
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return null
    }
    // The exact name first: two entries that differ only in normalization are distinct files there.
    const name = entries.includes(segment) ? segment : entries.find((entry) => entry.normalize('NFC') === wanted)
    if (name === undefined) return null
    dir = join(dir, name)
  }
  return dir
}

/** The refusal for a private folder, naming the rule. */
export const privateRefusal = (requested: string) =>
  `"${requested}": the diary and the person notes (${PRIVATE_VAULT_PREFIXES.join(', ')}) are never a podcast source`

const escapes = (rel: string) => rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)

export function vaultSourceReader(vaultDir: string): SourceReader {
  return {
    async read(requested) {
      // The vault may store a name decomposed or composed; the caller's form is normalised, `onDisk` finds the entry.
      const path = requested.normalize('NFC')
      if (isAbsolute(path)) throw new Error(`"${requested}": the path must be relative to the vault`)
      const lexical = relative(vaultDir, resolve(vaultDir, path))
      if (escapes(lexical)) throw new Error(`"${requested}": the path escapes the vault`)
      if (!allowed(lexical)) throw new Error(`"${requested}": only markdown notes outside hidden directories`)
      if (isPrivateVaultPath(lexical)) throw new Error(privateRefusal(requested))
      let real: string
      let root: string
      let siblings: string
      try {
        root = await realpath(vaultDir)
        siblings = await realpath(dirname(vaultDir))
        const found = await onDisk(vaultDir, lexical)
        if (found === null) throw new Error('no entry')
        real = await realpath(found)
      } catch {
        throw new Error(`"${requested}": not found`)
      }
      // The rule holds for what is read, not only for the name asked for: a symlink that points out of the vault is
      // refused like `..` unless it resolves to a note under the vault's parent; one inside the vault that points at a
      // hidden or non-markdown file (`.git/config`) is refused like that file.
      const inVault = relative(root, real)
      const within = escapes(inVault) ? relative(siblings, real) : inVault
      if (escapes(within)) throw new Error(`"${requested}": the path escapes the vault`)
      if (!allowed(within)) throw new Error(`"${requested}": only markdown notes outside hidden directories`)
      if (isPrivateVaultPath(within)) throw new Error(privateRefusal(requested))
      if (!(await stat(real)).isFile()) throw new Error(`"${requested}": not a file`)
      const text = await readFile(real, 'utf8')
      if (text.length > SOURCE_NOTE_MAX_CHARS) {
        throw new Error(
          `"${requested}": the note has ${text.length} characters, above the ${SOURCE_NOTE_MAX_CHARS} limit`,
        )
      }
      return text
    },
  }
}
