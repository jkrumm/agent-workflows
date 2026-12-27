import { mkdirSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_STATE_DIR, RUN_OUTPUT_RETENTION_MS } from '@agent-workflows/opencode-host'

/**
 * The platform's artifact store: files a run produces for its caller (images, audio). The host writes no caller path: a
 * workflow asks for `artifactDir(workflow, runId)` and reports the absolute paths it wrote in its output.
 *
 * Layout: `<root>/<workflow>/<runId>/<file>`. **The root is fixed**: `artifacts/` under the host's state directory
 * (`~/.local/state/agent-workflows`: durable, outside any release, next to the tool gate's `gate.json`). No environment
 * variable redirects it, because the sweep deletes: a redirectable root could be pointed at a directory that is not ours.
 * Tests pass a `root` to the functions, never through the environment.
 *
 * **Retention: 30 days.** A run's directory is removed once nothing in it changed for `RETENTION_DAYS`. The sweep runs on
 * write (the first `artifactDir` of a process, then at most hourly), so the store needs no schedule of its own; `sweep`
 * is exported for a caller that wants one. A file a caller wants to keep is copied out of the store. The sweep only
 * removes `<workflow>/<runId>` directories whose names match the patterns `artifactDir` accepts.
 */
export const RETENTION_MS = RUN_OUTPUT_RETENTION_MS
export const RETENTION_DAYS = RETENTION_MS / (24 * 60 * 60 * 1000)
const SWEEP_EVERY_MS = 60 * 60 * 1000

/** The store's root: not configurable. */
export const ARTIFACT_ROOT = join(DEFAULT_STATE_DIR, 'artifacts')

const WORKFLOW = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/
const RUN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

export interface ArtifactOptions {
  /** Replaces the root (tests). */
  root?: string
  /** The clock (tests). Default `Date.now()`. */
  now?: number
}

const lastSweep = new Map<string, number>()

/** The run's directory, created (mode 0700: artifacts are the owner's). Names that could leave the store are refused. */
export function artifactDir(workflow: string, runId: string, options: ArtifactOptions = {}): string {
  if (!WORKFLOW.test(workflow)) throw new Error(`artifactDir: invalid workflow id "${workflow}"`)
  if (!RUN.test(runId)) throw new Error(`artifactDir: invalid run id "${runId}"`)
  const root = options.root ?? ARTIFACT_ROOT
  const now = options.now ?? Date.now()
  const dir = join(root, workflow, runId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (now - (lastSweep.get(root) ?? -Infinity) >= SWEEP_EVERY_MS) {
    lastSweep.set(root, now)
    sweep(RETENTION_MS, { root, now })
  }
  return dir
}

/** Writes one artifact through `<path>.tmp` and a rename, so it is whole or absent; a failed write can leave the temp file. */
export async function writeArtifact(path: string, bytes: Uint8Array | string): Promise<void> {
  const temp = `${path}.tmp`
  await Bun.write(temp, bytes)
  await rename(temp, path)
}

export interface SweepResult {
  /** The run directories removed. */
  removed: string[]
}

/**
 * Removes every run directory whose own modification time is older than `olderThanMs` (adding a file touches it).
 * Best effort: an entry that cannot be read or removed is left for the next sweep. Workflow directories left empty are removed.
 */
export function sweep(olderThanMs: number, options: ArtifactOptions = {}): SweepResult {
  const root = options.root ?? ARTIFACT_ROOT
  const cutoff = (options.now ?? Date.now()) - olderThanMs
  const removed: string[] = []
  for (const workflow of listDirs(root).filter((name) => WORKFLOW.test(name))) {
    const workflowDir = join(root, workflow)
    for (const run of listDirs(workflowDir).filter((name) => RUN.test(name))) {
      const dir = join(workflowDir, run)
      try {
        if (statSync(dir).mtimeMs >= cutoff) continue
        rmSync(dir, { recursive: true, force: true })
        removed.push(dir)
      } catch {}
    }
    try {
      rmdirSync(workflowDir) // only succeeds when empty
    } catch {}
  }
  return { removed }
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}
