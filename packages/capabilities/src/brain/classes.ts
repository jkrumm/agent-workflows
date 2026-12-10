import { lstat, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { fail } from '../errors.ts'

const CLASSES_FILE = '.scripts/vault-classes.json'
const specSchema = z.object({
  version: z.literal(1),
  classes: z.record(
    z.string(),
    z.object({ agentRead: z.boolean(), committed: z.boolean(), paths: z.array(z.string()) }),
  ),
  ignore: z.array(z.string()),
})

export interface VaultClass {
  name: string
  agentRead: boolean
  committed: boolean
  globs: { re: RegExp; literal: number }[]
}

/** The form two vault paths are compared in: NFC and case-folded. */
export const fold = (path: string) => path.normalize('NFC').toLowerCase()

function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      source += '(?:[\\s\\S]*/)?'
      i += 2
    } else if (glob.startsWith('**', i)) {
      source += '[\\s\\S]*'
      i++
    } else if (glob[i] === '*') {
      source += '[^/]*'
    } else {
      source += (glob[i] as string).replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    }
  }
  return new RegExp(`^${source}$`)
}

async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

/** Load the map once per vault call; older vaults without it retain the positive-list rules. */
export async function loadClasses(root: string): Promise<VaultClass[]> {
  let text: string
  try {
    text = await readFile(join(root, CLASSES_FILE), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        if (await absent(join(root, CLASSES_FILE))) {
          if (await absent(join(root, '.scripts'))) return []
          // A dangling .scripts symlink is not a missing map.
          try {
            await stat(join(root, '.scripts'))
            return []
          } catch {
            // Fail closed below.
          }
        }
      } catch {
        // Fail closed below.
      }
    }
    throw fail('NOT_CONFIGURED', `brain unavailable: ${CLASSES_FILE} is unreadable`)
  }
  try {
    const spec = specSchema.parse(JSON.parse(text))
    // A map with no class would read as no map at all, and the fallback would open the positive list: it is malformed.
    if (Object.keys(spec.classes).length === 0) throw new Error('no classes')
    return Object.entries(spec.classes).map(([name, cls]) => ({
      name,
      agentRead: cls.agentRead,
      committed: cls.committed,
      globs: cls.paths.map((path) => {
        const glob = fold(path)
        return { re: globToRegExp(glob), literal: (glob.split(/[*?]/)[0] as string).length }
      }),
    }))
  } catch {
    throw fail('NOT_CONFIGURED', `brain unavailable: ${CLASSES_FILE} is malformed`)
  }
}

/** The matching class whose glob has the longest literal prefix; ties retain file order. */
export function classOf(classes: VaultClass[], path: string): VaultClass | null {
  let best: VaultClass | null = null
  let longest = -1
  const rel = fold(path)
  for (const cls of classes) {
    for (const glob of cls.globs) {
      if (glob.literal > longest && glob.re.test(rel)) {
        best = cls
        longest = glob.literal
      }
    }
  }
  return best
}
