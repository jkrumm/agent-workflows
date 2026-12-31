import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fail } from '../errors.ts'

/** Pages rendered of one PDF; the rest are left out and the read says so. */
export const MAX_RENDER_PAGES = 8
/** The longest side of a rendered page: legible print for a vision model, under 3 MP for any page format. */
const RENDER_SIDE_PX = 1600
/** A hostile or broken file must not hold the call: poppler is killed past this. */
const RENDER_MS = 30_000

/**
 * The first pages of a PDF as PNG files, by poppler's `pdftoppm` in its own process (killable, and without the host's
 * environment: it parses a file from the web). The files sit in a new temporary directory the caller owns.
 */
export async function renderPdfPages(
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<{ dir: string; pages: string[] }> {
  const binary = Bun.which('pdftoppm')
  if (!binary) throw fail('NOT_CONFIGURED', 'web.read: pdftoppm (poppler) is not on PATH')
  const dir = await mkdtemp(join(tmpdir(), 'agw-pdf-'))
  try {
    const input = join(dir, 'input.pdf')
    await writeFile(input, bytes)
    const limit = AbortSignal.any([signal, AbortSignal.timeout(RENDER_MS)])
    limit.throwIfAborted()
    const proc = Bun.spawn(
      [
        binary,
        '-png',
        '-f',
        '1',
        '-l',
        String(MAX_RENDER_PAGES),
        '-scale-to',
        String(RENDER_SIDE_PX),
        input,
        join(dir, 'page'),
      ],
      // Its own process group: a deploy signals the host's whole group (docs/gotchas.md).
      { env: {}, detached: true, stdout: 'ignore', stderr: 'pipe', signal: limit, killSignal: 'SIGKILL' },
    )
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (signal.aborted) throw fail('CANCELLED', 'cancelled')
    if (code !== 0) {
      const why = limit.aborted ? `timed out after ${RENDER_MS / 1000} s` : stderr.slice(0, 200).trim()
      throw fail('UPSTREAM_ERROR', `web.read: the PDF's pages could not be rendered: ${why}`, {})
    }
    await rm(input)
    // pdftoppm pads the page number to the width of the last one, so the names sort in page order.
    const pages = (await readdir(dir)).filter((name) => name.endsWith('.png')).toSorted()
    if (pages.length === 0) throw fail('UPSTREAM_ERROR', 'web.read: the PDF rendered no page', {})
    return { dir, pages: pages.map((name) => join(dir, name)) }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}
