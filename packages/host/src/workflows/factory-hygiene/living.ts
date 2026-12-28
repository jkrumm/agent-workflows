import { open } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isFileUnder } from './guard.ts'

/** Paths that hold records or copies, by convention. `docs/` is required where the bare name is also a feature's. */
const RECORD_PATHS = [
  /(^|\/)(\.changes|vendor|vendored|third_party)\//,
  /(^|\/)docs\/(archive|history|research|audits)\//,
  /(^|\/)(CHANGELOG|CHANGES|HISTORY|RELEASE[-_]NOTES)([-_.]v?\d[\w.-]*)?\.md$/i,
  // A dated file or directory is a snapshot of that day.
  /(^|\/)\d{4}-\d{2}-\d{2}[^/]*/,
]

/** What a document says about itself in its first lines. Narrow on purpose: "Historical record of a connection" is living. */
const RECORD_MARKERS = [
  /^(>|#).*\bHISTORICAL\b/,
  /^>?\s*\*\*Historical\b/,
  /^>?\s*\**Status\**\s*:\**\s*(historical|superseded|archived)\b/i,
  /^Snapshot (for|before|of|\d{4}-\d{2}-\d{2})\b/,
  /^type:\s*Snapshot\s*$/,
  // Frontmatter of an upstream copy: `source: owner/repo@sha`.
  /^source:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{7,}\b/,
]
const HEAD_LINES = 12
const HEAD_BYTES = 4096

/** A directory with its own `LICENSE` below a `VENDORED.md` is one of the copies that file lists. */
function isVendoredCopy(root: string, path: string): boolean {
  let licensed = false
  for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) {
    if (licensed && existsSync(join(root, dir, 'VENDORED.md'))) return true
    licensed ||= existsSync(join(root, dir, 'LICENSE'))
  }
  return false
}

async function head(file: string): Promise<string[]> {
  const handle = await open(file, 'r')
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0)
    return buffer.toString('utf8', 0, bytesRead).split(/\r?\n/).slice(0, HEAD_LINES)
  } finally {
    await handle.close()
  }
}

/**
 * True when the document at `path` (relative to `root`) does not describe the current code: release notes, a dated or
 * archived record, a vendored copy. Such a document cannot be stale. A path that is no file below `root`, or cannot be
 * opened, is not known to be a record: it answers false and is left to the agent and the guard.
 */
export async function isRecord(root: string, path: string): Promise<boolean> {
  if (RECORD_PATHS.some((pattern) => pattern.test(path))) return true
  if (!isFileUnder(root, path)) return false
  if (isVendoredCopy(root, path)) return true
  let lines: string[]
  try {
    lines = await head(join(root, path))
  } catch {
    // One unreadable candidate must not fail the sweep of the others.
    return false
  }
  return lines.some((line) => RECORD_MARKERS.some((marker) => marker.test(line)))
}
