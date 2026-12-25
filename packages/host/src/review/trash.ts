// A review's checkout goes without stopping the host: renamed away at once, deleted behind the answer. A synchronous
// delete of a whole checkout held the one event loop for up to 27 s.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

export type TrashPorts = {
  stateDir: string
  /** The recursive delete; absent: `fs.promises.rm`. A missing path is no error. */
  remove?: (path: string) => Promise<void>
}

export const trashRoot = (stateDir: string) => join(stateDir, 'review-trash')

/** Per trash root, for this process: one deletion at a time. */
const queues = new Map<string, Promise<void>>()

const warn = (what: string, error: unknown) =>
  console.warn(`[agw-review] ${what}: ${error instanceof Error ? error.message : String(error)}`)

/** Queues `path`, an entry of the trash, for deletion; never waited for. A failure is logged and left to the next sweep. */
export function deleteTrashed(ports: TrashPorts, path: string): void {
  const root = trashRoot(ports.stateDir)
  const remove = ports.remove ?? ((target: string) => rm(target, { recursive: true, force: true }))
  const next = (queues.get(root) ?? Promise.resolve())
    .then(() => remove(path))
    .catch((error: unknown) => warn(`could not delete ${path}`, error))
  queues.set(root, next)
}

/** `dir` is gone when this returns. When it cannot be renamed into the trash it is deleted here and now. */
export function discardDir(ports: TrashPorts, dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return
  const root = trashRoot(ports.stateDir)
  const trashed = join(root, randomUUID())
  try {
    mkdirSync(root, { recursive: true })
    renameSync(dir, trashed)
  } catch (error) {
    warn(`could not move ${dir} to the trash, deleting it in place`, error)
    rmSync(dir, { recursive: true, force: true })
    return
  }
  deleteTrashed(ports, trashed)
}
