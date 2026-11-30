import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { quoteKey, type PathLooks } from '@agent-workflows/capabilities'

/** A proof file larger than this is not read for its quotes: a quote in it is not found. */
const MAX_FILE_BYTES = 4 * 1024 * 1024

const outside = (base: string, path: string) => {
  const rel = relative(base, path)
  return rel.startsWith('..') || isAbsolute(rel)
}

/**
 * What the checkout holds for each path the guard asks about: outside it (by name or by where a link leads), nothing there, a
 * directory, or a file with its line count and which of the asked quotes it holds (whitespace collapsed). A path is taken
 * relative to the checkout; an absolute one counts only below it. Run inside the workflow's `paths` step, so a replay
 * reads the journal and the guard sees what the first run saw.
 */
export async function lookPaths(
  checkout: string,
  lookups: Array<{ path: string; quotes: string[] }>,
): Promise<PathLooks> {
  const base = await realpath(checkout)
  const looks: PathLooks = {}
  for (const { path, quotes } of lookups) {
    const named = isAbsolute(path) ? path : join(checkout, path)
    if (outside(checkout, named)) {
      looks[path] = { inside: false }
      continue
    }
    const real = await realpath(named).catch(() => null)
    if (real === null) {
      looks[path] = { inside: true, kind: 'none' }
      continue
    }
    if (outside(base, real)) {
      looks[path] = { inside: false }
      continue
    }
    const info = await stat(real)
    if (info.isDirectory()) {
      looks[path] = { inside: true, kind: 'dir' }
      continue
    }
    if (!info.isFile()) {
      looks[path] = { inside: true, kind: 'none' }
      continue
    }
    const text = info.size <= MAX_FILE_BYTES ? await readFile(real, 'utf8') : ''
    const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    const body = quoteKey(text)
    looks[path] = { inside: true, kind: 'file', lines, found: quotes.filter((q) => q !== '' && body.includes(q)) }
  }
  return looks
}
