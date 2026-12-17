import { z } from 'zod'
import type { Ctx } from '../context.ts'
import { CapabilityError, fail } from '../errors.ts'
import { defineCapability } from '../procedure.ts'
import { isBlockedError, type ShopFetch } from './shop-fetch.ts'
import {
  alternateProductId,
  alternateSearchUrl,
  casekingProductId,
  casekingSearchUrl,
  mindfactoryProductId,
  mindfactorySearchUrl,
  parseAlternateProduct,
  parseAlternateSearch,
  parseCasekingProduct,
  parseCasekingSearch,
  parseMindfactoryProduct,
  parseMindfactorySearch,
} from './shop-direct-parse.ts'
import { readShopify } from './shop-shopify.ts'
import {
  isShopifySource,
  shopifyProductHandle,
  shopifyHost,
  SHOPIFY_HOSTS,
  shopifySource,
} from './shop-shopify-parse.ts'
import {
  AGGREGATORS,
  type AnySource,
  anySourceSchema,
  DIRECT_SHOPS,
  geizhalsProductId,
  geizhalsSearchUrl,
  HISTORY_PERIODS,
  type History,
  historySchema,
  idealoHistoryUrl,
  idealoProductId,
  idealoSearchUrl,
  idealoShopUrl,
  normMpn,
  OFFER_SOURCES,
  type Offer,
  type OfferSource,
  offerSchema,
  parseGeizhalsProduct,
  parseGeizhalsSearch,
  parseIdealoHistory,
  parseIdealoProduct,
  parseIdealoShopName,
  pageNamesMpn,
  parseIdealoSearch,
  type Product,
  productSchema,
  type ProductPage,
  type SearchCandidate,
  type SearchPage,
} from './shop-offers-parse.ts'

/** Search, product and history pages are read at most once an hour per process: a price moves, a part number does not. */
const OFFERS_TTL_MS = 3_600_000

const sourceResultSchema = z.object({
  source: anySourceSchema,
  product: productSchema,
  offers: z.array(offerSchema).describe('The offers on the page read, cheapest total first'),
  lowestTotalEur: z.number().nullable().describe('The cheapest total with shipping among `offers`'),
  history: historySchema.nullable().describe('The price series when `--history` asked for one; idealo only'),
  cached: z.boolean(),
  fetchedAt: z.string(),
})
export type SourceResult = z.infer<typeof sourceResultSchema>

/** What a call returns per source: a product read, or (`product` null) a source that found none, with the `reason`. */
const offerResultSchema = sourceResultSchema.extend({
  product: productSchema
    .nullable()
    .describe('The product read; null when the source found no product for the query (see `reason`)'),
  reason: z
    .string()
    .nullable()
    .describe('Why the source returned no product (`offers` is empty); null when a product was read'),
})
type OfferResult = z.infer<typeof offerResultSchema>

const offersInput = z.object({
  product: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('A manufacturer part number, or a product page URL on one of the sources'),
  source: z
    .string()
    .default('idealo')
    .describe(
      "Which site to read, one search page and one product page each: idealo, geizhals (price comparison, many shops per page), alternate, mindfactory, caseking (the shop's own page) or shopify:<host> (a Shopify store's own listing: shopify:www.it-veith.de). `all` reads idealo and geizhals (as it always did), `shops` the three tech shops, `everything` every fixed source (not the Shopify stores); a URL names its own site",
    ),
  history: z
    .enum(HISTORY_PERIODS)
    .optional()
    .describe('Also return the idealo price series for 3 months, 6 months or a year (one more read)'),
  fresh: z.boolean().default(false).describe('Read the pages again even if this process read them within the hour'),
  deliverBy: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD')
    .optional()
    .describe(
      'Drop the offers whose delivery date (deliveryBy) is later than this day, YYYY-MM-DD; an offer with no date is kept and flagged deliveryUnknown',
    ),
})

const offersOutput = z.object({
  query: z.string(),
  results: z.array(offerResultSchema),
  deliveryFilter: z
    .object({
      deliverBy: z.string(),
      dropped: z.int().describe('Offers dropped for a delivery date later than deliverBy'),
      unknown: z.int().describe('Offers kept with no delivery date (deliveryUnknown)'),
    })
    .nullable()
    .describe('What --deliver-by did; null without the flag'),
  errors: z
    .array(z.object({ source: anySourceSchema, code: z.string(), message: z.string() }))
    .describe(
      'Sources that could not answer while another did (`source: all`): a wall, an upstream error; a call that no source answers fails. A source that found no product is a result with a reason, not an error',
    ),
  text: z.string().describe('The offers as plain text, for `--format plain`'),
})

type PageCtx = Pick<Ctx, 'signal' | 'addUsage'>

const SITES = {
  idealo: {
    searchUrl: idealoSearchUrl,
    parseSearch: parseIdealoSearch,
    parseProduct: parseIdealoProduct,
    productId: idealoProductId,
  },
  geizhals: {
    searchUrl: geizhalsSearchUrl,
    parseSearch: parseGeizhalsSearch,
    parseProduct: parseGeizhalsProduct,
    productId: geizhalsProductId,
  },
  alternate: {
    searchUrl: alternateSearchUrl,
    parseSearch: parseAlternateSearch,
    parseProduct: parseAlternateProduct,
    productId: alternateProductId,
  },
  mindfactory: {
    searchUrl: mindfactorySearchUrl,
    parseSearch: parseMindfactorySearch,
    parseProduct: parseMindfactoryProduct,
    productId: mindfactoryProductId,
  },
  caseking: {
    searchUrl: casekingSearchUrl,
    parseSearch: parseCasekingSearch,
    parseProduct: parseCasekingProduct,
    productId: casekingProductId,
  },
} as const

/** The cheapest total with shipping among the offers, null when none states one. */
const lowestTotal = (offers: Offer[]): number | null => {
  const totals = offers.map((o) => o.totalEur).filter((t): t is number => t !== null)
  return totals.length === 0 ? null : Math.min(...totals)
}

const cheapestFirst = (a: Offer, b: Offer) =>
  (a.totalEur ?? Number.POSITIVE_INFINITY) - (b.totalEur ?? Number.POSITIVE_INFINITY)

const isUrl = (ref: string) => /^https?:\/\//i.test(ref)

/** The site a product page URL belongs to, or INVALID_INPUT. */
function sourceOfUrl(ref: string): AnySource {
  for (const source of OFFER_SOURCES) if (SITES[source].productId(ref)) return source
  const store = shopifyProductHandle(ref)
  if (store) return shopifySource(store.host)
  throw fail(
    'INVALID_INPUT',
    `shop.offers: not a product page URL of ${[...OFFER_SOURCES, ...SHOPIFY_HOSTS.map(shopifySource)].join(', ')}: ${ref.slice(0, 120)}`,
  )
}

const notFound = (message: string) => fail('NOT_FOUND', `shop.offers: ${message}`)

/** The typed error of a page the site answered 404 for. */
export const isMissingPage = (error: unknown) =>
  error instanceof CapabilityError &&
  error.code === 'UPSTREAM_ERROR' &&
  (error.data as { status?: number } | undefined)?.status === 404

export interface ReadArgs {
  source: AnySource
  /** A part number, or the product page URL of the site (a watch keeps it after the first search). */
  ref: string
  /** The part number the page must name: set with a URL; with a part number `ref` is the one. */
  expectMpn?: string
  history?: (typeof HISTORY_PERIODS)[number]
  fresh: boolean
}

/** Product pages of an idealo search whose cards name no part number are read to look for it, at most this many (one request each). */
const MAX_PROBES = 2

interface Located {
  url: string
  /** The page itself when the site redirected straight to it. */
  landed?: ProductPage
  /** Product pages to read in order until one names the part number: the cards of a list that carry none (idealo SSDs, CPUs). */
  probes?: { url: string; name: string }[]
}

/** The product page a search by part number leads to: its URL, and the page itself when the site redirected straight to it. */
async function locate(shop: ShopFetch, args: ReadArgs & { source: OfferSource }, ctx: PageCtx): Promise<Located> {
  const site = SITES[args.source]
  if (isUrl(args.ref)) {
    if (!site.productId(args.ref)) throw fail('INVALID_INPUT', `shop.offers: not a ${args.source} product page URL`)
    return { url: args.ref }
  }
  let search: SearchPage
  try {
    const read = await shop.page(
      {
        url: site.searchUrl(args.ref),
        ttlMs: OFFERS_TTL_MS,
        fresh: args.fresh,
        label: `the ${args.source} search for ${args.ref}`,
        parse: site.parseSearch,
      },
      ctx,
    )
    search = read.value
  } catch (error) {
    if (isMissingPage(error)) throw notFound(`${args.source} lists no product for part number ${args.ref}`)
    throw error
  }
  if (search.kind === 'product') return { url: search.page.product.url, landed: search.page }
  const wanted = normMpn(args.ref)
  const named = (c: SearchCandidate) => [c.mpn, ...(c.tokens ?? [])].some((word) => word && normMpn(word) === wanted)
  const exact = search.candidates.find(named)
  if (exact) return { url: exact.url }
  // A shop whose search cards carry no part number (caseking, mindfactory): a search with exactly one hit is read, and the
  // product page's own part number, checked in `readSource`, decides. Several hits are not read one by one, and that is an
  // error, not "the shop does not list it": the product may be among them.
  const blind = search.candidates.filter((c) => c.mpnOnPage)
  if (blind.length === 1 && search.candidates.length === 1) return { url: blind[0]!.url }
  // idealo prints no part number in the name of an SSD or a CPU, so no card can equal it. The search ranks the product that
  // carries it first, so the first cards without a part number are read and the product page's offer titles decide.
  const probes = search.candidates
    .filter((c) => c.probe)
    .map((c) => ({ url: c.url, name: c.name }))
    .slice(0, MAX_PROBES)
  if (probes.length > 0) return { url: probes[0]!.url, probes }
  if (blind.length > 1)
    throw fail(
      'UPSTREAM_ERROR',
      `shop.offers: the ${args.source} search for ${args.ref} lists ${blind.length} products with no part number on the card; none was read`,
      {},
    )
  const near = search.candidates
    .slice(0, 5)
    .map((c) => c.mpn ?? c.name)
    .join(', ')
  throw notFound(`${args.source} has no product with part number ${args.ref}${near ? ` (near misses: ${near})` : ''}`)
}

/**
 * One site's offers for ONE exact product. A search by part number only ever yields the product whose part number equals
 * the one asked (letters and digits, any case); the product page's own part number is checked again. No equal part
 * number is NOT_FOUND, with the near misses named, never a similar product (a 2 x 16 GB kit for a 2 x 32 GB question).
 */
export async function readSource(shop: ShopFetch, args: ReadArgs, ctx: PageCtx): Promise<SourceResult> {
  if (isShopifySource(args.source)) return readShopify(shop, { ...args, source: args.source }, ctx)
  return readFixedSource(shop, { ...args, source: args.source }, ctx)
}

/**
 * The product page of ONE exact product on a fixed site: located by part number or URL, the part number checked against the
 * page's own (or its offer titles'). Reads the page and nothing else (no shop names, no history), so a door that wants only the
 * page, `shop.specs`, costs the reads the page costs.
 */
export async function readProductPage(
  shop: ShopFetch,
  args: ReadArgs & { source: OfferSource },
  ctx: PageCtx,
): Promise<{ page: ProductPage; cached: boolean; fetchedAt: string }> {
  const mpn = isUrl(args.ref) ? (args.expectMpn ?? null) : args.ref
  const located = await locate(shop, args, ctx)
  const tries = located.probes ?? [{ url: located.url, name: '' }]
  let page: ProductPage | undefined
  let cached = false
  let fetchedAt = new Date().toISOString()
  const read: ProductPage[] = []
  for (const [index, candidate] of tries.entries()) {
    const got =
      located.landed && index === 0
        ? { value: located.landed, cached: false, fetchedAt }
        : await shop.page(
            {
              url: candidate.url,
              ttlMs: OFFERS_TTL_MS,
              fresh: args.fresh,
              label: `the ${args.source} product page`,
              parse: SITES[args.source].parseProduct,
            },
            ctx,
          )
    read.push(got.value)
    if (mpn === null || pageNamesMpn(got.value, mpn)) {
      ;({ value: page, cached, fetchedAt } = got)
      break
    }
  }
  if (!page) {
    if (!located.probes)
      throw notFound(`the ${args.source} page names part number ${read[0]!.product.mpn ?? 'none'}, not ${mpn}`)
    throw notFound(
      `${args.source} has no product with part number ${mpn} (the first ${read.length} search hits without a part number were read and their offer titles do not name it: ${read.map((p) => p.product.name).join(', ')})`,
    )
  }
  // The page names no part number of its own: the offers' titles named the one asked, and the output says so.
  if (mpn !== null && page.product.mpn === null)
    page = { ...page, product: { ...page.product, mpn, mpnBasis: 'offer titles' } }
  return { page, cached, fetchedAt }
}

async function readFixedSource(
  shop: ShopFetch,
  args: ReadArgs & { source: OfferSource },
  ctx: PageCtx,
): Promise<SourceResult> {
  const { page, cached, fetchedAt } = await readProductPage(shop, args, ctx)
  const history = args.history && args.source === 'idealo' ? await readHistory(shop, page.product.id, args, ctx) : null
  const named = args.source === 'idealo' ? await nameIdealoShops(shop, page.offers, ctx) : page.offers
  const offers = [...named].sort(cheapestFirst)
  return {
    source: args.source,
    product: page.product,
    offers,
    lowestTotalEur: lowestTotal(offers),
    history,
    cached,
    fetchedAt,
  }
}

/**
 * The offers with the shop names the offer blocks left out filled in from idealo's Shop pages: the name kept for the shop id,
 * else one read of the shop's page, kept (shop-names.ts). A shop id is read at most once a call, and a page that cannot be
 * read (the daily cap, a wall) leaves the name null: the offer still carries `shopId`.
 */
async function nameIdealoShops(shop: ShopFetch, offers: Offer[], ctx: PageCtx): Promise<Offer[]> {
  const { names } = shop
  const unknown = [...new Set(offers.flatMap((o) => (o.shop === null && o.shopId ? [o.shopId] : [])))]
  if (!names || unknown.length === 0) return offers
  const found = new Map<string, string>()
  for (const sid of unknown) {
    const kept = await names.get(sid)
    if (kept) {
      found.set(sid, kept)
      continue
    }
    try {
      const read = await shop.page(
        {
          url: idealoShopUrl(sid),
          ttlMs: OFFERS_TTL_MS,
          fresh: false,
          label: `the idealo shop page ${sid}`,
          parse: parseIdealoShopName,
        },
        ctx,
      )
      found.set(sid, read.value)
      await names.put(sid, read.value)
    } catch (error) {
      if (ctx.signal.aborted) throw error
    }
  }
  return offers.map((o) =>
    o.shop === null && o.shopId && found.has(o.shopId) ? { ...o, shop: found.get(o.shopId)! } : o,
  )
}

async function readHistory(shop: ShopFetch, id: string, args: ReadArgs, ctx: PageCtx): Promise<History> {
  const period = args.history!
  const read = await shop.page(
    {
      url: idealoHistoryUrl(id, period),
      ttlMs: OFFERS_TTL_MS,
      fresh: args.fresh,
      label: 'the idealo price history',
      parse: (html) => parseIdealoHistory(html, period),
    },
    ctx,
  )
  return read.value
}

/** The result with the offers that arrive after `deliverBy` dropped; an offer with no date stays, flagged. */
function filterDelivery(
  result: OfferResult,
  deliverBy: string,
): { result: OfferResult; dropped: number; unknown: number } {
  let unknown = 0
  const offers: Offer[] = []
  for (const offer of result.offers) {
    if (offer.deliveryBy && offer.deliveryBy > deliverBy) continue
    if (offer.deliveryBy) offers.push(offer)
    else {
      unknown += 1
      offers.push({ ...offer, deliveryUnknown: true })
    }
  }
  return {
    result: { ...result, offers, lowestTotalEur: lowestTotal(offers) },
    dropped: result.offers.length - offers.length,
    unknown,
  }
}

/** The result of a source that found no product: no offers, and why. */
const noProduct = (source: AnySource, reason: string): OfferResult => ({
  source,
  product: null,
  offers: [],
  lowestTotalEur: null,
  history: null,
  cached: false,
  fetchedAt: new Date().toISOString(),
  reason,
})

const money = (n: number | null) => (n === null ? '-' : n.toFixed(2).replace('.', ','))
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** "2 x 16 GB (32 GB)" for a memory kit; "capacity not stated" when the product reads like memory and the page gives none. */
function describeMemory(product: Product): string | null {
  if (product.memory) {
    const { modules, moduleGb, totalGb } = product.memory
    return `${modules} x ${moduleGb} GB (${totalGb} GB)`
  }
  return /\bDDR\d|\bDIMM\b|\bRAM\b|Arbeitsspeicher/i.test(product.name) ? 'capacity not stated on the page' : null
}

/** What a Shopify store's listing adds: capacity and price per GB, the struck-through price, the tags and what they mean, other listings. */
function storeFacts(product: Product): string[] {
  const perGb = product.pricePerGbEur == null ? null : product.pricePerGbEur.toFixed(3).replace('.', ',')
  const facts = [
    product.capacityGb == null ? null : `capacity ${product.capacityGb} GB${perGb ? `, ${perGb} EUR/GB` : ''}`,
    product.compareAtEur == null ? null : `compare-at price ${money(product.compareAtEur)}`,
    product.tags && product.tags.length > 0 ? `tags ${product.tags.join(', ')}` : null,
    ...(product.notes ?? []).map((note) => `note: ${note}`),
  ]
  return facts.filter((f): f is string => f !== null)
}

/** Plain columns, no drawing characters: total, item, shipping, shop, variant (when a title names one), rating, payment, delivery. */
function renderOffers(results: OfferResult[], filter: z.infer<typeof offersOutput>['deliveryFilter']): string {
  const note = filter
    ? `\n\n--deliver-by ${filter.deliverBy}: ${filter.dropped} offers dropped for a later delivery date, ${filter.unknown} kept with no delivery date`
    : ''
  return (
    results
      .map((r) => {
        const { product } = r
        if (!product) return `[${r.source}] no product: ${r.reason}`
        const memory = describeMemory(product)
        const head = [
          `${product.name} [${r.source}]`,
          `part number ${product.mpn ?? 'not stated'}${product.mpnBasis ? ' (named in the offer titles)' : ''}${product.gtin ? `, GTIN ${product.gtin}` : ''}`,
          ...(memory ? [`memory ${memory}`] : []),
          `${product.offerCount} offers (${r.offers.length} ${filter ? 'kept by --deliver-by' : 'listed'})`,
          ...(product.dataTime ? [`data from ${product.dataTime}`] : []),
          ...storeFacts(product),
          product.url,
        ].join('\n')
        const withVariant = r.offers.some((o) => o.variant)
        const rows = r.offers.map((o) => [
          money(o.totalEur),
          money(o.priceEur),
          money(o.shippingEur),
          `${o.shop ?? (o.shopId ? `sid ${o.shopId}` : '-')}${o.marketplace ? ' (marketplace)' : ''}`,
          ...(withVariant ? [clip(o.variant ?? '-', 32)] : []),
          o.rating === null ? '-' : `${o.rating} (${o.ratingCount ?? '?'})`,
          `${o.paymentMethods.join('/') || '-'}${o.prepaymentOnly ? ' [prepayment only]' : ''}`,
          `${clip(o.delivery ?? '-', 60)}${o.inStock === false ? ' [unavailable]' : ''}${o.deliveryUnknown ? ' [delivery date unknown]' : ''}`,
        ])
        const header = [
          'Total',
          'Item',
          'Ship',
          'Shop',
          ...(withVariant ? ['Variant'] : []),
          'Rating',
          'Payment',
          'Delivery',
        ]
        const widths = header.map((h, c) => Math.max(h.length, ...rows.map((row) => row[c]!.length)))
        const line = (cells: string[]) =>
          cells
            .map((cell, c) => cell.padEnd(widths[c]!))
            .join('  ')
            .trimEnd()
        const history = r.history
          ? `\nhistory ${r.history.period}: ${r.history.points.length} days, low ${money(r.history.lowestEur)}, avg ${money(r.history.averageEur)}, high ${money(r.history.highestEur)}`
          : ''
        return [head, line(header), ...rows.map(line)].join('\n') + history
      })
      .join('\n\n') + note
  )
}

/** The sources a call reads: a URL names its own; `all`, `shops` and `everything` are groups; else one listed source. */
function sourcesOf(product: string, source: string): AnySource[] {
  if (isUrl(product)) return [sourceOfUrl(product)]
  if (source === 'everything') return [...OFFER_SOURCES]
  if (source === 'all') return [...AGGREGATORS]
  if (source === 'shops') return [...DIRECT_SHOPS]
  if ((OFFER_SOURCES as readonly string[]).includes(source)) return [source as OfferSource]
  if (shopifyHost(source)) return [source as AnySource]
  throw fail(
    'INVALID_INPUT',
    `shop.offers: unknown source ${source}; use ${[...OFFER_SOURCES, 'all', 'shops', 'everything', ...SHOPIFY_HOSTS.map(shopifySource)].join(', ')}`,
  )
}

/**
 * `shop.offers`: the offers for ONE exact product from idealo.de, geizhals.de and the tech shops, parsed in code (no
 * model). Every page is read under the shop conduct, in the research Chrome where the host turns a plain client away.
 */
export const createShopOffers = (shop: ShopFetch) =>
  defineCapability({
    id: 'shop.offers',
    summary:
      'Offers for one exact product by part number or product URL from idealo.de and geizhals.de (many shops per page), from the tech shops Alternate, Mindfactory and Caseking (their own price) and from a listed Shopify store (shopify:www.it-veith.de: price, availability, tags, capacity and price per GB): total with shipping, shop, rating, payment, delivery, memory module count and size, optional idealo price history; parsed in code, no model',
    input: offersInput,
    output: offersOutput,
    cli: { positional: ['product'], defaultFormat: 'plain', plainField: 'text' },
    async handler({ product, source, history, fresh, deliverBy }, ctx) {
      const sources = sourcesOf(product, source)
      if (history && !sources.includes('idealo'))
        throw fail(
          'INVALID_INPUT',
          'shop.offers: --history reads the idealo price series; geizhals has none that is readable',
        )
      const results: OfferResult[] = []
      const failures: { source: AnySource; error: unknown }[] = []
      let read = 0
      for (const one of sources) {
        try {
          results.push({
            ...(await readSource(shop, { source: one, ref: product, history, fresh }, ctx)),
            reason: null,
          })
          read += 1
        } catch (error) {
          if (sources.length === 1 || ctx.signal.aborted) throw error
          failures.push({ source: one, error })
          // A source that finds no product is an answer, kept in place among the results with its reason.
          if (error instanceof CapabilityError && error.code === 'NOT_FOUND')
            results.push(noProduct(one, error.message.replace(/^shop\.offers: /, '')))
        }
      }
      // Nothing was read: a wall first, then an error that is no "not listed", and a NOT_FOUND only when every source said so.
      if (read === 0) {
        const isMissing = (error: unknown) => error instanceof CapabilityError && error.code === 'NOT_FOUND'
        throw (failures.find((f) => isBlockedError(f.error)) ??
          failures.find((f) => !isMissing(f.error)) ??
          failures[0])!.error
      }
      const filtered = deliverBy ? results.map((r) => filterDelivery(r, deliverBy)) : null
      const kept = filtered ? filtered.map((f) => f.result) : results
      const deliveryFilter =
        deliverBy && filtered
          ? {
              deliverBy,
              dropped: filtered.reduce((n, f) => n + f.dropped, 0),
              unknown: filtered.reduce((n, f) => n + f.unknown, 0),
            }
          : null
      return {
        query: product,
        results: kept,
        deliveryFilter,
        errors: failures
          .filter(({ error }) => !(error instanceof CapabilityError && error.code === 'NOT_FOUND'))
          .map(({ source: s, error }) => ({
            source: s,
            code: error instanceof CapabilityError ? error.code : 'UPSTREAM_ERROR',
            message: error instanceof Error ? error.message : String(error),
          })),
        text: renderOffers(kept, deliveryFilter),
      }
    },
  })
