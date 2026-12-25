// What the reviewer's checkout does not hold: the installed packages a change uses, and the AGENTS.md of each directory
// it touches (`README.md` §The job dir). Plain arguments, no ReviewContext: callers outside a prepare import both.
import { existsSync } from 'node:fs'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'

export interface ReviewPackage {
  name: string
  version: string
  dir: string
}

const MAX_PACKAGES = 20
const SOURCE = /\.(tsx?|jsx?|mjs)$/
/** The string after `from`, `import` or `require`, type-only imports included; `x.from('…')` is a method, not an import. */
const SPECIFIER = /(?<![.\w$])(?:from|import|require)\s*\(?\s*["']([^"'\n]+)["']/g
/** A registry name; nothing relative, no `node:`, `bun:` or other scheme. */
const NAME = /^(@[a-z\d~-][\w.~-]*\/)?[a-z\d~-][\w.~-]*$/i
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException | null)?.code ?? '')

/** Null for a file that is not there; any other failure throws. */
const unlessMissing = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error: unknown) => {
    if (isMissing(error)) return null
    throw error
  })

const textOf = (path: string) => unlessMissing(readFile(path, 'utf8'))

function packageName(specifier: string): string | null {
  const parts = specifier.split('/')
  const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  return name !== 'bun' && !specifier.includes(':') && NAME.test(name) ? name : null
}

/** The keys of the added lines of each package.json in the diff. */
function addedKeys(diff: string): Map<string, string[]> {
  const keys = new Map<string, string[]>()
  let file: string | null = null
  let inHunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null
      inHunk = false
    } else if (line.startsWith('@@')) inHunk = true
    else if (!inHunk && line.startsWith('+++ b/')) file = line.slice(6).replace(/\t$/, '')
    else if (inHunk && file !== null && basename(file) === 'package.json') {
      const key = /^\+\s*"([^"]+)"\s*:\s*"/.exec(line)?.[1]
      if (key) keys.set(file, [...(keys.get(file) ?? []), key])
    }
  }
  return keys
}

async function usedNames(worktree: string, changed: string[], diff: string): Promise<string[]> {
  const names = new Set<string>()
  const sources = await Promise.all(changed.filter((p) => SOURCE.test(p)).map((p) => textOf(join(worktree, p))))
  for (const source of sources) {
    for (const match of (source ?? '').matchAll(SPECIFIER)) {
      const name = packageName(match[1] ?? '')
      if (name) names.add(name)
    }
  }
  for (const [path, keys] of addedKeys(diff)) {
    const text = await textOf(join(worktree, path))
    if (text === null) continue
    const manifest = JSON.parse(text) as Record<string, Record<string, unknown> | undefined>
    const declared = new Set(DEPENDENCY_KEYS.flatMap((k) => Object.keys(manifest[k] ?? {})))
    for (const key of keys) if (declared.has(key) && NAME.test(key)) names.add(key)
  }
  return [...names]
}

/** The registry versions bun.lock names for a package: a `workspace:`, file or github entry starts with no digit. */
function lockedVersions(lock: string, name: string): string[] {
  const entry = new RegExp(`\\["${RegExp.escape(name)}@(\\d[^"]*)"`, 'g')
  return [...new Set([...lock.matchAll(entry)].map((m) => m[1] ?? ''))]
}

interface Store {
  path: string
  entries: string[]
}

async function storeOf(root: string): Promise<Store | null> {
  const path = await unlessMissing(realpath(join(root, 'node_modules', '.bun')))
  return path === null ? null : { path, entries: (await readdir(path)).sort() }
}

/** The package's directory in the first store that holds this version, never one that resolves out of the store. */
async function storeDir(stores: Store[], name: string, version: string): Promise<string | null> {
  const key = `${name.replace('/', '+')}@${version}`
  for (const store of stores) {
    const entry = store.entries.find(
      (e) => e === key || (e.startsWith(`${key}+`) && /^[\da-f]+$/.test(e.slice(key.length + 1))),
    )
    if (!entry) continue
    const dir = await unlessMissing(realpath(join(store.path, entry, 'node_modules', name)))
    if (dir?.startsWith(`${store.path}${sep}`)) return dir
  }
  return null
}

/**
 * The packages the changed files import or a changed package.json adds, at the versions bun.lock at the head names, from
 * the Bun store of the first of `roots` that holds them. Empty without a lock or a store, and on any failure, which is
 * logged: a review is never held up by it.
 */
export async function packagesFor(at: {
  roots: string[]
  worktree: string
  /** Changed paths, relative to the worktree; a deleted one is skipped. */
  changed: string[]
  diff: string
}): Promise<ReviewPackage[]> {
  try {
    const lock = await textOf(join(at.worktree, 'bun.lock'))
    if (lock === null) return []
    const names = await usedNames(at.worktree, at.changed, at.diff)
    const stores = (await Promise.all([...new Set(at.roots)].map(storeOf))).filter((s) => s !== null)
    const found: ReviewPackage[] = []
    for (const name of names.sort()) {
      for (const version of lockedVersions(lock, name).sort()) {
        const dir = await storeDir(stores, name, version)
        if (dir) found.push({ name, version, dir })
        if (found.length === MAX_PACKAGES) return found
      }
    }
    return found
  } catch (error) {
    console.warn(`[agw-review] no packages listed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

/** The AGENTS.md of every directory above a changed path, below the worktree root: absolute, unique, sorted. */
export function nestedAgentsMd(at: { worktree: string; changed: string[] }): string[] {
  const dirs = new Set<string>()
  for (const path of at.changed) {
    for (let dir = dirname(path); dir !== '.' && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
  }
  return [...dirs]
    .map((dir) => join(at.worktree, dir, 'AGENTS.md'))
    .filter((file) => existsSync(file))
    .sort()
}
