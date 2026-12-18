/** The most cache breakpoints one prompt takes, on either wire. */
export const MAX_CACHE_BREAKS = 2

/**
 * The prompt cut at its `cacheBreaks` offsets: `breaks.length + 1` pieces that join to the prompt, the last one after the
 * final breakpoint. The offsets must ascend strictly inside the prompt (0 < offset < prompt length), at most
 * `MAX_CACHE_BREAKS` of them; anything else throws before a request is sent.
 */
export function splitAtBreaks(prompt: string, breaks: number[]): string[] {
  if (breaks.length > MAX_CACHE_BREAKS) {
    throw new Error(`cacheBreaks takes at most ${MAX_CACHE_BREAKS} offsets, got ${breaks.length}`)
  }
  breaks.forEach((offset, i) => {
    const previous = breaks[i - 1] ?? 0
    if (!Number.isInteger(offset) || offset <= previous || offset >= prompt.length) {
      throw new Error(
        `cacheBreaks must ascend strictly inside the prompt (0 < offset < ${prompt.length}), got ${offset}`,
      )
    }
  })
  const pieces: string[] = []
  let start = 0
  for (const offset of breaks) {
    pieces.push(prompt.slice(start, offset))
    start = offset
  }
  pieces.push(prompt.slice(start))
  return pieces
}
