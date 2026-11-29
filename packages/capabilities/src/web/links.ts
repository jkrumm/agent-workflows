// Link targets in page text. `parseHtml` and the browser read leave a marker where an anchor with text ends; the markers
// are turned into ` <url>` here, so both reads print a link the same way and a page's plain text stays what it was.

const OPEN = '\uE000'
const CLOSE = '\uE001'
const MARKER = /\uE000(\d+)\uE001/g
const STRAY = /[\uE000\uE001]/g
/** A longer address is tracking or inline data: it would cost more text than it tells. */
const MAX_LINK_CHARS = 500
const TRACKING_PARAM = /^(?:utm_\w+|gclid|fbclid|msclkid)$/i
const AMAZON_HOST = /(?:^|\.)amazon\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/i
const AMAZON_ITEM = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=\/|$)/i

/** The marker of the `index`th link of a page. */
export const linkMarker = (index: number) => `${OPEN}${index}${CLOSE}`
export const stripMarkers = (text: string) => text.replace(MARKER, '')
/** Page text without the characters markers are made of: a page cannot write one. */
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
 * link, sponsored ones included, is cut to `/dp/<id>`: its real form is hundreds of characters of tracking.
 */
export function linkTarget(href: string, base: string, page: string = base): string | undefined {
  let url: URL
  let self: string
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
  for (const name of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(name)) url.searchParams.delete(name)
  const target = withoutFragment(url)
  return target === self || target.length > MAX_LINK_CHARS ? undefined : target
}

/**
 * Marked page text with each link's address behind its text as ` <url>`. An address is printed once, behind the first
 * link that leads there (a list entry links its item from the title, the rating and the price).
 */
export function renderLinks(marked: string, hrefs: readonly string[], base: string, page: string = base): string {
  const printed = new Set<string>()
  return marked
    .replace(MARKER, (_whole, index: string) => {
      const href = hrefs[Number(index)]
      const target = href === undefined ? undefined : linkTarget(href, base, page)
      if (!target || printed.has(target)) return ''
      printed.add(target)
      return ` <${target}>`
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n /g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
