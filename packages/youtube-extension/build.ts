// Builds the unpacked extension into `dist/youtube-extension`: the two scripts, the manifest with the door's host in
// `host_permissions`, and `config.json` (mode 0600) with the door's address and the caller's token. Both come from the
// environment (`AGW_YOUTUBE_DOOR_URL`, `AGW_YOUTUBE_DOOR_TOKEN`), never from argv and never from a tracked file.
import { chmod, copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

export interface BuildOptions {
  outDir: string
  /** The door's base address. */
  url: string
  token: string
}

export async function buildExtension({ outDir, url, token }: BuildOptions): Promise<void> {
  const door = new URL(url)
  await rm(outDir, { recursive: true, force: true })
  const here = import.meta.dir
  // A content script is a classic script, not a module.
  const built = await Bun.build({
    entrypoints: [join(here, 'src/background.ts'), join(here, 'src/content.ts')],
    outdir: outDir,
    format: 'iife',
    target: 'browser',
  })
  if (!built.success) throw new AggregateError(built.logs, 'the extension did not build')
  await copyFile(join(here, 'src/content.css'), join(outDir, 'content.css'))
  const manifest = (await Bun.file(join(here, 'manifest.json')).json()) as Record<string, unknown>
  // A match pattern names no port.
  manifest.host_permissions = [`${door.protocol}//${door.hostname}/*`]
  await Bun.write(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const config = join(outDir, 'config.json')
  await Bun.write(config, JSON.stringify({ url: door.origin, token }), { mode: 0o600 })
  await chmod(config, 0o600)
}

if (import.meta.main) {
  const url = process.env.AGW_YOUTUBE_DOOR_URL
  const token = process.env.AGW_YOUTUBE_DOOR_TOKEN
  if (!url || !token) throw new Error('AGW_YOUTUBE_DOOR_URL and AGW_YOUTUBE_DOOR_TOKEN are required')
  const outDir = join(import.meta.dir, 'dist/youtube-extension')
  await buildExtension({ outDir, url, token })
  console.log(outDir)
}
