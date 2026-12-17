import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// The names of idealo shops by shop id (sid), kept in the shop data directory (`idealo-shops.json`). An offer block that
// names no shop is resolved from the shop's idealo Shop page; a shop's name does not change, so a name is read once and
// kept for months. This is a cache: a missing or damaged file is an empty one, it only costs reads the budget counts.

/** How long a name is trusted: shops rename themselves about never. */
export const NAME_TTL_MS = 180 * 24 * 3_600_000

type Names = Record<string, { name: string; at: number }>

export interface ShopNames {
  /** The name kept for `sid`, or null when none is kept or it is older than the TTL. */
  get(sid: string): Promise<string | null>
  put(sid: string, name: string): Promise<void>
}

export function createShopNames(args: { dir: string; now: () => number }): ShopNames {
  const path = join(args.dir, 'idealo-shops.json')

  async function load(): Promise<Names> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Names) : {}
    } catch {
      return {}
    }
  }

  /** Puts run one after another, so each read-modify-write sees the one before it. */
  let tail: Promise<unknown> = Promise.resolve()

  return {
    async get(sid) {
      const entry = (await load())[sid]
      return entry && typeof entry.name === 'string' && args.now() - entry.at < NAME_TTL_MS ? entry.name : null
    },
    put(sid, name) {
      const run = tail.then(async () => {
        const kept: Names = { ...(await load()), [sid]: { name, at: args.now() } }
        await mkdir(args.dir, { recursive: true })
        const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(tmp, `${JSON.stringify(kept, null, 2)}\n`)
        await rename(tmp, path)
      })
      tail = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    },
  }
}
