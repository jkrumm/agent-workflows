// Link targets in page text. `parseHtml` and the browser read leave a marker where an anchor with text ends; the markers
// are turned into ` <url>` here, so both reads print a link the same way and a page's plain text stays what it was.

const OPEN = '\uE000'
const CLOSE = '\uE001'
const MARKER = /\uE000(\d+)\uE001/g
const STRAY = /[\uE000\uE001]/g
/** A longer address is tracking or inline data: it would cost more text than it tells. */
const MAX_LINK_CHARS = 500
/** An href longer than this is not even parsed: tracking can be cut to a short address, megabytes of inline data cannot. */
export const MAX_HREF_CHARS = 4_096
/** Links marked per page: far above any real list, a bound on what a hostile page can make the host parse. */
export const MAX_LINKS = 20_000
const TRACKING_PARAM = /^(?:utm_\w+|gclid|fbclid|msclkid)$/i
const AMAZON_HOST = /(?:^|\.)amazon\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/i
const AMAZON_ITEM = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=\/|$)/i

/** The marker of the `index`th link of a page. */
export const linkMarker = (index: number) => `${OPEN}${index}${CLOSE}`
export const stripMarkers = (text: string) => text.replace(MARKER, '')
/** HTML text without the characters markers are made of. The rendered page keeps its own; `renderLinks` bounds what they cost. */
export const unmarked = (text: string) => text.replace(STRAY, '')

/** The id an Amazon product address names, or undefined for any other address. It need not be the ASIN the page states. */
export function amazonUrlId(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    return AMAZON_HOST.test(url.hostname) ? url.pathname.match(AMAZON_ITEM)?.[1]?.toUpperCase() : undefined
  } catch {
    return undefined
  }
}

const withoutFragment = (url: URL) => {
  const copy = new URL(url)
  // A fragment that is a client-side route names a page of its own.
  if (!/^#[/!]/.test(copy.hash)) copy.hash = ''
  return copy.toString()
}

/**
 * The address a link is printed as, or undefined for one that is no page of its own (not http(s), the page itself, an
 * address too long to be worth it). Absolute, without credentials, fragment or tracking parameters. An Amazon product
 * link, sponsored ones included, is cut to `/dp/<id>`: its real form is hundreds of characters of tracking. Without a
 * `base` (an over-long `<base>`) a relative address is no address.
 */
export function linkTarget(href: string, base: string | undefined, page: string): string | undefined {
  let url: URL
  let self: string
  if (href.length > MAX_HREF_CHARS) return undefined
  // A jump within the page is no page of its own, whatever `<base>` makes of it.
  if (/^#(?![/!])/.test(href.trim())) return undefined
  try {
    url = new URL(href.trim(), base)
    self = withoutFragment(new URL(page))
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.username = ''
  url.password = ''
  if (AMAZON_HOST.test(url.hostname)) {
    const sponsored = url.pathname === '/sspa/click' ? url.searchParams.get('url') : null
    if (sponsored?.startsWith('/') && !sponsored.startsWith('//')) url = new URL(sponsored, url.origin)
    const id = url.pathname.match(AMAZON_ITEM)?.[1]
    if (id) url = new URL(`/dp/${id.toUpperCase()}`, url.origin)
  }
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop deletes keys from the live iterator
  for (const name of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(name)) url.searchParams.delete(name)
  const target = withoutFragment(url)
  return target === self || target.length > MAX_LINK_CHARS ? undefined : target
}

/**
 * Marked page text with each link's address behind its text as ` <url>`. An address is printed once, behind the first
 * link that leads there (a list entry links its item from the title, the rating and the price).
 *
 * The text is hostile and megabytes long, and this runs on the host's event loop: a link's address is worked out once
 * however often its marker repeats (a rendered page can write markers), and no pattern here backtracks over a run.
 */
export function renderLinks(marked: string, hrefs: readonly string[], base: string | undefined, page: string): string {
  // A page writes these two as well (`<base>`, `history.replaceState`), and every link is resolved against them: one too
  // long to be an address costs the page its links rather than the host a parse of it per link. A relative link under a
  // `<base>` that long is left out, not resolved against the page.
  const resolvable = page.length <= MAX_HREF_CHARS
  const resolveAgainst = base !== undefined && base.length <= MAX_HREF_CHARS ? base : undefined
  const printed = new Set<string>()
  const used = new Set<number>()
  return (
    marked
      .replace(MARKER, (_whole, digits: string) => {
        const index = Number(digits)
        const href = hrefs[index]
        if (!resolvable || index >= MAX_LINKS || href === undefined || used.has(index)) return ''
        used.add(index)
        const target = linkTarget(href, resolveAgainst, page)
        if (!target || printed.has(target)) return ''
        printed.add(target)
        return ` <${target}>`
      })
      .split('\n')
      // An address behind a block stands on a line of its own, without the space that parts it from text.
      .map((line) => (line.startsWith(' <') ? line.slice(1) : line).trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}
