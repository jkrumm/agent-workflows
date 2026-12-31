import { amazonUrlId } from './links.ts'

// What `web.fetch` knows about pages beyond one request: when a read is an empty shell rather than the page, which other
// spellings of the same URL are worth a second read, and which URL parameters are a site's own plumbing.

/** Query parameters of Reddit's JS challenge redirect: the page is the same without them. */
const CHALLENGE_PARAMS = ['solution', 'js_challenge', 'jsc_token']

/** `raw` without a bot-challenge redirect's parameters (`?solution=...&js_challenge=1&jsc_token=...`): the clean permalink. */
export function cleanUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (!url.searchParams.has('js_challenge')) return raw
    for (const param of CHALLENGE_PARAMS) url.searchParams.delete(param)
    return url.toString()
  } catch {
    return raw
  }
}

const MAX_ALTERNATES = 4
const isBgg = (host: string) => host === 'boardgamegeek.com' || host.endsWith('.boardgamegeek.com')

/**
 * Other spellings of the same page, in the order worth trying: pagination as a query (`/page/2` → `?page=2`) or as a path
 * (`?page=2` → `/page/2`), and a BoardGameGeek geeklist by its id alone (the slug dropped). A site that builds the page
 * for one spelling and serves an empty shell for another is why: the read of the first may come back without its items
 * while the second returns them. Same host and scheme only, so no alternate leaves what the SSRF guard already vetted.
 */
export function alternateUrls(raw: string): string[] {
  let base: URL
  try {
    base = new URL(raw)
  } catch {
    return []
  }
  base.hash = ''
  const seen = new Set<string>([base.toString()])
  const found: URL[] = []
  const add = (candidate: URL) => {
    const text = candidate.toString()
    if (seen.has(text)) return
    seen.add(text)
    found.push(candidate)
  }
  const pathPage = base.pathname.match(/^(.*?)\/page[/-](\d+)\/?$/i)
  if (pathPage) {
    const next = new URL(base)
    next.pathname = pathPage[1] || '/'
    next.searchParams.set('page', pathPage[2]!)
    add(next)
  }
  const queryPage = base.searchParams.get('page')
  if (queryPage && /^\d+$/.test(queryPage)) {
    const next = new URL(base)
    next.searchParams.delete('page')
    next.pathname = `${base.pathname.replace(/\/+$/, '')}/page/${queryPage}`
    add(next)
  }
  if (isBgg(base.hostname)) {
    for (const from of [base, ...found]) {
      const slug = from.pathname.match(/^\/geeklist\/(\d+)\/(?!page[/-]\d)[^/]+\/?$/i)
      if (!slug) continue
      const next = new URL(from)
      next.pathname = `/geeklist/${slug[1]}`
      add(next)
    }
  }
  return found.map((u) => u.toString()).slice(0, MAX_ALTERNATES)
}

const LOGIN_PATH = /(?:^|\/)(?:log-?in|sign-?in|sign_in|signin|sso|auth|authenticate|accounts?\/login)(?:\/|$)/i
const LOGIN_HOST = /^(?:login|signin|sso|auth|accounts)\./i

/**
 * A redirect from `requested` to a sign-in page: the final address is a login path (or a login host) and the page asked
 * for is not. The page that was read is then the wall in front of it, whatever text it carries. A page that is itself
 * a login page (the requested path says so) is no wall: it is what was asked for.
 */
export function isLoginWall(requested: string, final: string): boolean {
  let from: URL
  let to: URL
  try {
    from = new URL(requested)
    to = new URL(final)
  } catch {
    return false
  }
  if (from.hostname === to.hostname && from.pathname === to.pathname) return false
  if (LOGIN_PATH.test(from.pathname) || LOGIN_HOST.test(from.hostname)) return false
  return LOGIN_PATH.test(to.pathname) || (to.hostname !== from.hostname && LOGIN_HOST.test(to.hostname))
}

/** The ASIN as a product page's details print it: a table cell or `ASIN : B0…` with direction marks around the colon. */
const STATED_ASIN = /\bASIN[\s\u200e\u200f:]{1,12}(B0[A-Z0-9]{8}|\d{9}[\dX])\b/g

/**
 * One line that puts the identifier an Amazon product page states at the head of its text: the details sit tens of
 * thousands of characters down, past a reader's cut, and the id in the address can be another one (a variant, a merged
 * listing) that the shop's own search does not find. Undefined for another page, or one that does not state exactly one.
 */
export function productIdNotice(url: string, text: string): string | undefined {
  const asked = amazonUrlId(url)
  if (!asked) return undefined
  const [stated, ...others] = new Set([...text.matchAll(STATED_ASIN)].map((m) => m[1]!))
  if (!stated || others.length) return undefined
  return stated === asked
    ? `[agw: this page's product details state ASIN ${stated}, the same id as in its URL.]`
    : `[agw: this page's product details state ASIN ${stated}; the id in its URL is ${asked}. They differ: the product's ASIN is ${stated}. Name both when you cite it.]`
}

/** A consent banner's buttons and settings link, English and German. */
const CONSENT_CONTROL =
  /(?:accept|reject|allow|decline)\s+(?:all|only|essential|optional|cookies)|cookie[\s-]+(?:preferences|settings|einstellungen)|(?:alle|nur)\b[^\n]{0,40}?(?:akzeptieren|ablehnen|erlauben|zulassen)|cookies\s+(?:akzeptieren|ablehnen|zulassen)/i
/** A line that belongs to the banner's own text. */
const CONSENT_LINE =
  /cookie|consent|privacy|tracking|personali[sz]|datenschutz|einwillig|zustimm|akzeptieren|ablehnen|accept all|reject all/i
/** A wall is a short read: a longer text holds something besides the banner and the menus. */
const WALL_MAX_CHARS = 6_000
/** A line this long is a sentence of the page, not a menu entry. */
const PROSE_LINE_CHARS = 80
/** This many lines with a figure are an address, a price list or specifications, not a menu (a © year line not counted). */
const FIGURE_LINES = 2

/**
 * Whether the text of a read is only a consent banner and navigation: it names cookies, offers the banner's controls,
 * and what is left without the banner's lines is shorter than them, holds no sentence, address or second figure.
 */
export function isCookieWall(text: string): boolean {
  if (text.length > WALL_MAX_CHARS || !/cookie/i.test(text) || !CONSENT_CONTROL.test(text)) return false
  const lines = text.split('\n').map((line) => line.trim())
  const rest = lines.filter((line) => !CONSENT_LINE.test(line))
  const length = (of: string[]) => of.reduce((sum, line) => sum + line.length, 0)
  return (
    length(rest) <= length(lines) - length(rest) &&
    rest.every((line) => line.length < PROSE_LINE_CHARS && !line.includes('@')) &&
    rest.filter((line) => /\d/.test(line) && !line.includes('©')).length < FIGURE_LINES
  )
}

/** A page this short that says one of these is an app asking for a browser, or a list that rendered empty. */
const NOTICE_MAX_CHARS = 1500
const NOTICE =
  /(?:enable|requires?|needs?|without|disabled?)\W+(?:java\s?script|js)\b|java\s?script\W+(?:is\W+|must\W+be\W+)?(?:required|disabled|needed|not enabled|turned off)|no (?:results|items|games|entries|products|listings) (?:were )?(?:found|to show|available)|nothing (?:was )?found|keine (?:ergebnisse|produkte|treffer)/i

/** Lists whose items a read must hold: a page of one of these without a single item marker was read before its list rendered. */
const LISTS: { host: (host: string) => boolean; path: RegExp; marker: RegExp; what: string }[] = [
  // A geeklist prints each item's ordinal on a line of its own (`#26`); the XML API lives under /xmlapi2 and is no page.
  { host: isBgg, path: /^\/geeklist\/\d+/i, marker: /^#\d+\b/m, what: 'geeklist items' },
]

/**
 * Why a read of `url` is the shell of the page rather than the page, or undefined when it is complete as far as can be
 * told: a JS-required or no-results notice in a short text, or a page of a known list kind without its items. A page
 * that is merely short is not incomplete.
 */
export function incompleteReason(url: string, text: string): string | undefined {
  if (text.length < NOTICE_MAX_CHARS && NOTICE.test(text)) {
    return `a ${text.length}-character page that only says JavaScript is required or nothing was found`
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  for (const list of LISTS) {
    if (list.host(parsed.hostname) && list.path.test(parsed.pathname) && !list.marker.test(text)) {
      return `no ${list.what} in the text (the list was not rendered)`
    }
  }
  return undefined
}
