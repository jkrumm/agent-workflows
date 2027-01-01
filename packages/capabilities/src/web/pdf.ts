import type { PdfReply, PdfRequest } from './pdf-worker.ts'

/** The wall-clock limit of one parse; a PDF that takes longer is a hostile or broken file, not a slow one. */
const PDF_PARSE_MS = 20_000

/** Words among all tokens below this share, and the text layer is a drawing's labels, not something to read. */
const DIAGRAM_WORD_SHARE = 0.15
/** A line with this many words is a sentence, and a document that holds one is read as text. */
const SENTENCE_WORDS = 8

/** A figure with its unit is short; a longer token is not one, and the unit pattern backtracks on a long run of letters. */
const MAX_FIGURE_CHARS = 32

/** A table row puts different quantities side by side (`5V 3A`) or bare numbers; a drawing's labels share one unit. */
function isRow(parts: readonly string[]): boolean {
  const units = parts
    .filter((part) => part.length <= MAX_FIGURE_CHARS && /^\d/.test(part))
    .map((part) => /[^\d.,;:]*(?=[.,;:]*$)/.exec(part)![0])
  return units.length > 1 && (units.includes('') || new Set(units).size > 1)
}

/**
 * Whether a PDF's text layer is a diagram: nearly all figures and short labels, no sentences (a power table drawn as
 * pictures reads back as loose watt numbers). A word is a token with three letters in a row that does not start with a
 * digit. A table of bare figures is told apart by its rows, which are most of its lines.
 */
export function isDiagramText(pages: readonly string[]): boolean {
  let tokens = 0
  let words = 0
  let lines = 0
  let rows = 0
  for (const line of pages.flatMap((page) => page.split('\n'))) {
    const parts = line.split(/\s+/).filter(Boolean)
    const inLine = parts.filter((part) => !/^\d/.test(part) && /\p{L}{3}/u.test(part)).length
    if (inLine >= SENTENCE_WORDS) return false
    tokens += parts.length
    words += inLine
    if (parts.length === 0) continue
    lines += 1
    if (isRow(parts)) rows += 1
  }
  return tokens > 0 && words / tokens < DIAGRAM_WORD_SHARE && rows * 2 < lines
}

/** The parse ran past its time limit and the worker was terminated. */
export class PdfTimeout extends Error {
  constructor(readonly ms: number) {
    super(`PDF parse timed out after ${ms} ms`)
  }
}

/** The parse failed inside the worker (damaged, encrypted, not a PDF) or the worker itself broke. */
export class PdfFailure extends Error {}

/**
 * The text of each page of a PDF, parsed in a worker thread: pdf.js cannot be interrupted, so the only way to bound it is
 * to terminate the thread. The caller's abort signal rejects with its own reason; the time limit with `PdfTimeout`.
 * `pages` holds at most `maxPages` entries and `totalPages` says how many the file has.
 */
export function extractPdfPages(
  bytes: Uint8Array,
  opts: { signal?: AbortSignal; timeoutMs?: number; maxPages?: number; worker?: URL | string } = {},
): Promise<{ pages: string[]; totalPages: number }> {
  const {
    signal,
    timeoutMs = PDF_PARSE_MS,
    maxPages,
    worker: entry = new URL('./pdf-worker.ts', import.meta.url),
  } = opts
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const worker = new Worker(entry)
    const settle = (finish: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      worker.terminate()
      finish()
    }
    const timer = setTimeout(() => settle(() => reject(new PdfTimeout(timeoutMs))), timeoutMs)
    const onAbort = () => settle(() => reject(signal?.reason))
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.onmessage = (event: MessageEvent<PdfReply>) =>
      settle(() => ('error' in event.data ? reject(new PdfFailure(event.data.error)) : resolve(event.data)))
    worker.onerror = (event) => settle(() => reject(new PdfFailure(event.message || 'the PDF worker failed')))
    worker.addEventListener('messageerror', () =>
      settle(() => reject(new PdfFailure('the PDF worker sent an unreadable reply'))),
    )
    const request: PdfRequest = { bytes, ...(maxPages === undefined ? {} : { maxPages }) }
    // The buffer moves to the worker instead of being copied; the caller has no use for it afterwards.
    worker.postMessage(request, [bytes.buffer as ArrayBuffer])
  })
}
