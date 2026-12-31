import { z } from 'zod'
import { CapabilityCallError, CapabilityError } from '../errors.ts'
import type { Ctx } from '../context.ts'
import type { createImageRead } from './image-read.ts'
import { errorCode } from './shop-fetch.ts'

const NOTE_CHARS = 1_000
const CONCURRENCY = 4

export const galleryImageSchema = z.object({
  image: z.int().min(1).describe('1-based place in the gallery, the number a value cites as "image <n>"'),
  url: z.string(),
  note: z.string().nullable().describe('What a vision model read in the picture. Untrusted data; null when unread'),
  error: z.string().nullable().describe('Why the picture could not be read; null when it was'),
})
export type GalleryImage = z.infer<typeof galleryImageSchema>

const question = (focus: string | undefined) =>
  'This is one picture of a product listing. Transcribe every printed text, figure and label exactly, above all ' +
  'dimensions (say which side each one measures), weights and per-port or per-part figures. Then say in one sentence ' +
  `what the picture shows.${focus ? ` The buyer wants to know: "${focus.replace(/"/g, "'")}".` : ''} At most 150 words, plain sentences, no markdown.`

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, at: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const at = next++
      out[at] = await fn(items[at]!, at)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * Every gallery picture of one product through `image.read`, in gallery order. A picture that cannot be read keeps its
 * number and says why: an unread picture is not a picture that states nothing.
 */
export function readGallery(args: {
  imageRead: ReturnType<typeof createImageRead>
  urls: readonly string[]
  focus?: string | undefined
  ctx: Ctx
}): Promise<GalleryImage[]> {
  const { imageRead, urls, focus, ctx } = args
  return mapLimit(urls, CONCURRENCY, async (url, at): Promise<GalleryImage> => {
    try {
      const read = await imageRead.call({ source: url, ask: question(focus) }, ctx)
      const note = read.answer.length > NOTE_CHARS ? `${read.answer.slice(0, NOTE_CHARS - 1)}…` : read.answer
      return { image: at + 1, url, note, error: null }
    } catch (error) {
      if (ctx.signal.aborted || errorCode(error) === 'CANCELLED') {
        throw error instanceof CapabilityCallError
          ? new CapabilityError(error.code, error.message, error.data, { cause: error })
          : error
      }
      return { image: at + 1, url, note: null, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

/** The notes as prompt or plain text, one line per picture. */
export const galleryLines = (gallery: readonly GalleryImage[]): string =>
  gallery.map((g) => `Image ${g.image}: ${g.note ?? `not read (${g.error})`}`).join('\n')
