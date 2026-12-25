import type { Json } from '@agent-workflows/runtime'

/**
 * The cap on a paged answer's JSON, in UTF-8 bytes. OpenCode cuts a tool result over 51,200 bytes (or 2,000 lines) into a
 * file the agent may not read; the cap keeps a part inside that, with room for the answer's other fields and the
 * plugin's note.
 */
export const ANSWER_BYTES = 50_000

/** The long field of each tool whose answer is paged. Its agent's plugin takes `offset` (characters into the field). */
export const PAGED_FIELDS: Readonly<Record<string, string>> = {
  web_fetch: 'text',
  web_youtube: 'transcript',
}

const isRecord = (value: Json): value is Record<string, Json> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Whether an `offset` argument is one the gate takes: a whole number of characters, 0 or more. */
export const isOffset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff

/**
 * The answer's `field` from character `offset`, cut so its JSON stays within ANSWER_BYTES. An answer that fits whole is
 * returned as it is. A cut part ends at the last line end that fits, else between two characters (never inside a
 * surrogate pair), and says so: `truncated`, `offset` (where the part starts), `nextOffset` (where the next part starts)
 * and `left` (characters after this part). The parts of one field join back to it with no gap.
 */
export function pageAnswer(result: Json, field: string, offset: number): Json {
  if (!isRecord(result) || typeof result[field] !== 'string') return result
  const whole = result[field]
  if (offset === 0 && bytesOf(result) <= ANSWER_BYTES) return result
  const rest = whole.slice(offset)
  const piece = { ...result, [field]: rest, offset }
  if (bytesOf(piece) <= ANSWER_BYTES) return piece
  // Sized as it is returned: the paging fields count against the cap too.
  const part = (text: string): Record<string, Json> => {
    const next = offset + text.length
    return { ...result, [field]: text, truncated: true, offset, nextOffset: next, left: whole.length - next }
  }
  return part(
    rest.slice(
      0,
      fitting(rest, (text) => bytesOf(part(text))),
    ),
  )
}

const bytesOf = (value: Json) => Buffer.byteLength(JSON.stringify(value))

/** How many characters of `rest` fit (`rest` does not fit whole): the longest prefix whose answer stays in the cap. */
function fitting(rest: string, size: (text: string) => number): number {
  // `size` grows with the prefix: lo fits (or is 0), hi (the whole of `rest`) does not.
  let lo = 0
  let hi = rest.length
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1
    if (size(rest.slice(0, mid)) <= ANSWER_BYTES) lo = mid
    else hi = mid
  }
  let end = lo
  if (end > 0 && isHigh(rest.charCodeAt(end - 1)) && isLow(rest.charCodeAt(end))) end--
  if (end > 0) {
    const lineEnd = rest.lastIndexOf('\n', end - 1)
    if (lineEnd >= 0) end = lineEnd + 1
  }
  // When the answer's other fields alone take the cap, one character still goes, so the next call moves on.
  return end > 0 ? end : isHigh(rest.charCodeAt(0)) ? 2 : 1
}

/** The paged tools' field and offset, when `tool` is one of them. */
export const pagedField = (tool: string): string | undefined =>
  Object.hasOwn(PAGED_FIELDS, tool) ? PAGED_FIELDS[tool] : undefined
