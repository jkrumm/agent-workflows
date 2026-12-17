import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import {
  geizhalsSearchUrl,
  idealoHistoryUrl,
  idealoSearchUrl,
  idealoShopUrl,
  normMpn,
  pageNamesMpn,
  parseGeizhalsPayment,
  parseGeizhalsProduct,
  parseGeizhalsSearch,
  parseIdealoHistory,
  parseIdealoProduct,
  variantOfTitle,
  parseIdealoSearch,
  deliveryByDate,
  parseIdealoShopName,
} from './shop-offers-parse.ts'
import { createShopNames, NAME_TTL_MS } from './shop-names.ts'
import { readSource } from './shop-offers.ts'
import { parseItem } from './shop-parse.ts'
import {
  failure,
  fixture,
  GEIZHALS_CMK,
  IDEALO_CATEGORY,
  IDEALO_CMK,
  IDEALO_PVV,
  idealoPages,
  rig,
} from './shop-rig.test.ts'

describe('part numbers', () => {
  test('compare as letters and digits, in any case', () => {
    expect(normMpn('cmk48gx5m2b5600c40')).toBe(normMpn('CMK48GX5M2B5600C40'))
    expect(normMpn('CMK-48GX5 M2B5600C40')).toBe('CMK48GX5M2B5600C40')
    expect(normMpn('CMK48GX5M2B5600C4')).not.toBe(normMpn('CMK48GX5M2B5600C40'))
  })
})

describe('idealo parsers', () => {
  test('a search list: name, part number, link and id of every card', async () => {
    const page = parseIdealoSearch(await fixture('idealo-search-cmk'), IDEALO_CATEGORY)
    expect(page.kind).toBe('list')
    if (page.kind !== 'list') return
    expect(page.candidates.map((c) => c.mpn)).toEqual([
      'CMK48GX5M2B5600C40',
      'CMH48GX5M2B5600C40',
      'CMK48GX5M2B7000C40',
      'CMK32GX5M2B5600C40W',
    ])
    expect(page.candidates[0]).toEqual({
      id: '202332264',
      url: IDEALO_CMK,
      name: 'Corsair Vengeance 48GB Kit DDR5-5600 CL40 (CMK48GX5M2B5600C40)',
      mpn: 'CMK48GX5M2B5600C40',
    })
  })

  test('a search redirected to a product page is that product', async () => {
    const page = parseIdealoSearch(await fixture('idealo-product-cmk'), IDEALO_CMK)
    expect(page.kind).toBe('product')
  })

  test('a page that is no search list is an unknown layout, not an empty result', () => {
    expect(() => parseIdealoSearch('<html><body>nothing</body></html>', IDEALO_CATEGORY)).toThrow('unrecognized')
    expect(parseIdealoSearch('<div data-testid="delphi-hint">x</div>', IDEALO_CATEGORY)).toEqual({
      kind: 'list',
      candidates: [],
    })
  })

  test('the product page of the Corsair 2 x 24 GB kit: product facts and every offer field', async () => {
    const { product, offers } = parseIdealoProduct(await fixture('idealo-product-cmk'), `${IDEALO_CMK}?x=1`)
    expect(product).toEqual({
      source: 'idealo',
      id: '202332264',
      url: IDEALO_CMK,
      name: 'Corsair Vengeance 48GB Kit DDR5-5600 CL40 (CMK48GX5M2B5600C40)',
      mpn: 'CMK48GX5M2B5600C40',
      gtin: null,
      memory: { modules: 2, moduleGb: 24, totalGb: 48 },
      offerCount: 11,
      dataTime: '2026-11-17T15:14',
    })
    expect(offers).toHaveLength(11)
    expect(offers[0]).toEqual({
      shop: 'it-veith.de',
      marketplace: false,
      priceEur: 564.85,
      shippingEur: 0,
      totalEur: 564.85,
      totalEurNoPrepayment: 564.85,
      rating: 4.7,
      ratingCount: 204,
      paymentMethods: ['Rechnung', 'Vorkasse', 'PayPal', 'Visa', 'Mastercard', 'Klarna'],
      prepaymentOnly: false,
      delivery: 'Lieferung: bis Do. 19.11.',
      deliveryBy: '2026-11-19',
      inStock: null,
      title:
        '✔️ Corsair Vengeance DDR5 48GB (2x24GB) 5600MHz C40 Intel-Optimierter Desktop-Speicher (Onboard-Spannungsregelung, Benutzerdefinierte XMP 3.0-Profile, Kompakt Formfaktor) Schwarz, CMK48GX5M2B5600C40',
      // A sentence of marketing text names no variant.
      variant: null,
    })
    // A marketplace seller is marked in the shop name or by the shop type; the suffix is not part of the name.
    const byShop = (name: string) => offers.find((o) => o.shop === name)
    expect(byShop('otto.de')).toMatchObject({ marketplace: true, rating: 2.2, ratingCount: 170 })
    expect(byShop('Galaxus.de')?.marketplace).toBe(true)
    expect(byShop('eBay')?.marketplace).toBe(true)
    expect(byShop('proshop.de')?.marketplace).toBe(false)
    // A shop with no rating has none, never a guess.
    expect(byShop('pccomponentes.de')).toMatchObject({ rating: null, ratingCount: null })
    expect(offers.every((o) => o.totalEur !== null && o.paymentMethods.length > 0)).toBe(true)
  })

  test('every offer keeps its rating where idealo draws a star icon before it, and "Amazon Marketplace" is a marketplace', async () => {
    const html = (await fixture('idealo-product-cmk')).replace(
      '&quot;shop_name&quot;:&quot;kaufland.de&quot;',
      '&quot;shop_name&quot;:&quot;Amazon Marketplace&quot;',
    )
    expect(html).toContain('<svg></svg>')
    const { offers } = parseIdealoProduct(html, IDEALO_CMK)
    expect(offers.filter((o) => o.rating === null).map((o) => o.shop)).toEqual(['pccomponentes.de'])
    expect(offers.find((o) => o.shop === 'Amazon Marketplace')).toMatchObject({ marketplace: true, rating: 4.5 })
  })

  test('the product page of the Patriot 2 x 16 GB kit states 2 x 16 GB (32 GB), and that the list is a first page of 28', async () => {
    const { product, offers } = parseIdealoProduct(await fixture('idealo-product-pvv'), IDEALO_PVV)
    expect(product.mpn).toBe('PVV532G600C30K')
    expect(product.memory).toEqual({ modules: 2, moduleGb: 16, totalGb: 32 })
    expect(product.offerCount).toBe(28)
    expect(offers.length).toBeLessThan(28)
  })

  test('a product page without a title or an offer list is an unknown layout', () => {
    expect(() => parseIdealoProduct('<html></html>', IDEALO_CMK)).toThrow('unrecognized')
    expect(() => parseIdealoProduct('<html></html>', 'https://www.idealo.de/preisvergleich/x.html')).toThrow(
      'not an idealo',
    )
  })

  test('the history answer: daily points in euros and the period statistics', async () => {
    const history = parseIdealoHistory(await fixture('idealo-history'), '1Y')
    expect(history.period).toBe('1Y')
    expect(history.points).toHaveLength(60)
    expect(history.points[0]).toEqual({ date: '2025-11-17', priceEur: 222.8 })
    expect(history.points.at(-1)).toEqual({ date: '2026-11-17', priceEur: 564.85 })
    expect(history).toMatchObject({ lowestEur: 174.92, averageEur: 523.88, highestEur: 740.44 })
    expect(() => parseIdealoHistory('<html><body><pre>not json</pre></body></html>', '1Y')).toThrow('not JSON')
    expect(() => parseIdealoHistory('<html></html>', '1Y')).toThrow('no JSON')
  })
})

describe('geizhals parsers', () => {
  test('a search list: the card names its part number', async () => {
    const page = parseGeizhalsSearch(await fixture('geizhals-search-cmk'), 'https://geizhals.de/?fs=x&hloc=de')
    expect(page).toEqual({
      kind: 'list',
      candidates: [
        {
          id: '2900586',
          url: GEIZHALS_CMK,
          name: 'Corsair Vengeance schwarz UDIMM 48GB Kit, DDR5-5600, CL40-40-40-77',
          mpn: 'CMK48GX5M2B5600C40',
        },
      ],
    })
  })

  test('a loose search lists unrelated products; none of them carries the part number asked for', async () => {
    const page = parseGeizhalsSearch(await fixture('geizhals-search-fuzzy'), 'https://geizhals.de/?fs=x&hloc=de')
    if (page.kind !== 'list') throw new Error('expected a list')
    expect(page.candidates.length).toBeGreaterThan(1)
    expect(page.candidates.some((c) => c.mpn !== null && normMpn(c.mpn) === normMpn('ZZQ9NOSUCHMPN77'))).toBe(false)
  })

  test('a layout with no cards and no "no results" notice is unknown', () => {
    expect(() => parseGeizhalsSearch('<html><body>x</body></html>', 'https://geizhals.de/?fs=x')).toThrow(
      'unrecognized',
    )
    expect(parseGeizhalsSearch('<html><body>Leider keine Treffer</body></html>', 'https://geizhals.de/?fs=x')).toEqual({
      kind: 'list',
      candidates: [],
    })
  })

  test('the product page: JSON-LD facts, module count from the spec table, offers with shipping and the data time', async () => {
    const { product, offers } = parseGeizhalsProduct(await fixture('geizhals-product-cmk'), `${GEIZHALS_CMK}?hloc=de`)
    expect(product).toEqual({
      source: 'geizhals',
      id: '2900586',
      url: GEIZHALS_CMK,
      name: 'Corsair Vengeance schwarz UDIMM 48GB Kit, DDR5-5600, CL40-40-40-77',
      mpn: 'CMK48GX5M2B5600C40',
      gtin: '0840006665021',
      memory: { modules: 2, moduleGb: 24, totalGb: 48 },
      offerCount: 9,
      dataTime: '2026-11-17T16:14:04+01:00',
    })
    expect(offers).toHaveLength(9)
    expect(offers[0]).toMatchObject({
      shop: '25now',
      priceEur: 770.07,
      shippingEur: 0,
      totalEur: 770.07,
      rating: 5,
      ratingCount: 1,
      paymentMethods: ['Vorkasse', 'PayPal'],
      prepaymentOnly: false,
      marketplace: null,
      delivery: '1-3 Werktage',
    })
    const byShop = (name: string) => offers.find((o) => o.shop === name)
    // Shipping is priced per way to pay: free for prepayment, 8,90 € otherwise.
    expect(byShop('edigitech')).toMatchObject({
      priceEur: 856.92,
      shippingEur: 0,
      totalEur: 856.92,
      totalEurNoPrepayment: 865.82,
    })
    expect(byShop('Mindfactory')).toMatchObject({ shippingEur: 8.9, totalEur: 860.79, ratingCount: 9056 })
    // The site's own "unavailable" marking is carried.
    expect(byShop('Proshop.de')?.inStock).toBe(false)
  })

  test('the delivery-and-payment note: methods, free shipping, per-method prices, fees that are not shipping', () => {
    expect(parseGeizhalsPayment('Vorkasse, PayPal GRATISVERSAND . Lieferung nur innerhalb Deutschlands.')).toEqual({
      methods: ['Vorkasse', 'PayPal'],
      shipping: 0,
      shippingNoPrepayment: 0,
    })
    expect(parseGeizhalsPayment('Vorkasse kostenfrei. Kreditkarte, PayPal € 8,90 .')).toEqual({
      methods: ['Vorkasse', 'Kreditkarte', 'PayPal'],
      shipping: 0,
      shippingNoPrepayment: 8.9,
    })
    expect(
      parseGeizhalsPayment(
        'Vorkasse, Kreditkarte, Klarna € 6,90 . Finanzierung € 1,00 . Expressversand ab € 16,90 möglich.',
      ),
    ).toMatchObject({ shipping: 6.9, shippingNoPrepayment: 6.9 })
    expect(parseGeizhalsPayment('Vorkasse GRATISVERSAND .')).toMatchObject({ shipping: 0, shippingNoPrepayment: null })
    expect(parseGeizhalsPayment('Lieferung nur innerhalb Deutschlands.')).toEqual({
      methods: [],
      shipping: null,
      shippingNoPrepayment: null,
    })
  })
})

describe('amazon item seller', () => {
  test('a page Amazon sells itself names Amazon and says so, instead of null', async () => {
    const item = parseItem(await fixture('item-sold-by-amazon'), 'B0GGJ9YH2D')
    expect(item).toMatchObject({
      title: 'CORSAIR Vengeance RGB RS DDR5 64GB (2 x 32GB) Bis zu 6000MHz AMD Intel RAM',
      priceEur: 929.99,
      seller: 'Amazon',
      soldByAmazon: true,
    })
  })

  test('a third-party seller is not Amazon; a page that names none is null, which is a parse miss', async () => {
    expect(parseItem(await fixture('item-with-specs'), 'B0BLBS5SD6')).toMatchObject({
      seller: 'HOMPER',
      soldByAmazon: false,
    })
    expect(parseItem(await fixture('item-unavailable-no-specs'), 'B0DHH3N6T2')).toMatchObject({
      seller: null,
      soldByAmazon: false,
    })
  })
})

describe('shop.offers', () => {
  test('a part number: search, then the one product page, every offer with its facts; no direct request is made', async () => {
    const r = rig({ pages: await idealoPages() })
    const out = await r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options)
    expect(r.chrome.reads).toEqual([idealoSearchUrl('CMK48GX5M2B5600C40'), IDEALO_CMK])
    expect(r.direct).toEqual([])
    expect(out.errors).toEqual([])
    expect(out.results).toHaveLength(1)
    const result = out.results[0]!
    expect(result.product).toMatchObject({
      mpn: 'CMK48GX5M2B5600C40',
      memory: { modules: 2, moduleGb: 24, totalGb: 48 },
      offerCount: 11,
    })
    expect(result.offers[0]).toMatchObject({ shop: 'it-veith.de', totalEur: 564.85, rating: 4.7, ratingCount: 204 })
    expect(result.offers[0]!.paymentMethods).toContain('PayPal')
    expect(result.lowestTotalEur).toBe(564.85)
    expect(result.offers.map((o) => o.totalEur)).toEqual(result.offers.map((o) => o.totalEur).sort((a, b) => a! - b!))
    expect(out.text).toContain('memory 2 x 24 GB (48 GB)')
    expect(out.text).toContain('it-veith.de')
    // The pause between two page reads is the shop conduct's, browser or not.
    expect(r.usage.map((u) => u.model)).toEqual(['shop-browser', 'shop-browser'])
  })

  test('the 2 x 16 GB kit is stated as 2 x 16 GB (32 GB), never 64 GB', async () => {
    const pages = await idealoPages()
    // Asked in lower case: the search is the asker's text, the comparison is not case-sensitive.
    const r = rig({
      pages: { ...pages, [idealoSearchUrl('pvv532g600c30k')]: pages[idealoSearchUrl('PVV532G600C30K')]! },
    })
    const out = await r.offers.call({ product: 'pvv532g600c30k' }, r.options)
    expect(out.results[0]!.product!.memory).toEqual({ modules: 2, moduleGb: 16, totalGb: 32 })
    expect(out.text).toContain('2 x 16 GB (32 GB)')
    expect(out.text).not.toContain('64')
  })

  test('a part number with no exact match is NOT_FOUND and names the near misses; no product page is read', async () => {
    const r = rig({
      pages: {
        [idealoSearchUrl('CMK48GX5M2B5600C4')]: { html: await fixture('idealo-search-cmk'), finalUrl: IDEALO_CATEGORY },
      },
    })
    const error = await failure(r.offers.call({ product: 'CMK48GX5M2B5600C4' }, r.options))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('no product with part number CMK48GX5M2B5600C4')
    expect(error.message).toContain('CMK48GX5M2B5600C40')
    expect(r.chrome.reads).toHaveLength(1)
  })

  test('a search the site answers 404 is NOT_FOUND too', async () => {
    const r = rig({ pages: { [idealoSearchUrl('ZZQ9')]: { fail: 'the page answered HTTP 404' } } })
    const error = await failure(r.offers.call({ product: 'ZZQ9' }, r.options))
    expect(error.code).toBe('NOT_FOUND')
  })

  test('a product page whose own part number differs from the one asked is NOT_FOUND, whatever the search said', async () => {
    const pages = await idealoPages()
    // The search claims the page is the product asked for; the page names another part number.
    pages[IDEALO_CMK] = {
      html: (pages[IDEALO_CMK]!.html as string).replaceAll('CMK48GX5M2B5600C40', 'CMK48GX5M2B5600C41'),
    }
    const r = rig({ pages })
    const error = await failure(r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('not CMK48GX5M2B5600C40')
  })

  test('geizhals: a loose search that lists other products is NOT_FOUND; the exact one is read', async () => {
    const pages = {
      [geizhalsSearchUrl('CMK48GX5M2B5600C40')]: { html: await fixture('geizhals-search-cmk') },
      [geizhalsSearchUrl('ZZQ9NOSUCHMPN77')]: { html: await fixture('geizhals-search-fuzzy') },
      [GEIZHALS_CMK]: { html: await fixture('geizhals-product-cmk') },
    }
    const r = rig({ pages })
    const out = await r.offers.call({ product: 'CMK48GX5M2B5600C40', source: 'geizhals' }, r.options)
    expect(out.results[0]!.product).toMatchObject({ source: 'geizhals', gtin: '0840006665021' })
    expect(out.results[0]!.lowestTotalEur).toBe(770.07)
    const none = await failure(r.offers.call({ product: 'ZZQ9NOSUCHMPN77', source: 'geizhals' }, r.options))
    expect(none.code).toBe('NOT_FOUND')
  })

  test('a product URL names its own site; a URL of another shop is refused', async () => {
    const r = rig({ pages: await idealoPages() })
    const out = await r.offers.call({ product: IDEALO_PVV }, r.options)
    expect(out.results[0]!.product!.id).toBe('204432987')
    expect(r.chrome.reads).toEqual([IDEALO_PVV])
    const refused = await failure(r.offers.call({ product: 'https://www.example.com/x' }, r.options))
    expect(refused.code).toBe('INVALID_INPUT')
  })

  test('--history adds the idealo series with one more read; geizhals has none', async () => {
    const pages = {
      ...(await idealoPages()),
      [idealoHistoryUrl('202332264', '1Y')]: { html: await fixture('idealo-history') },
    }
    const r = rig({ pages })
    const out = await r.offers.call({ product: 'CMK48GX5M2B5600C40', history: '1Y' }, r.options)
    expect(out.results[0]!.history).toMatchObject({ period: '1Y', lowestEur: 174.92 })
    expect(r.chrome.reads.at(-1)).toBe(idealoHistoryUrl('202332264', '1Y'))
    expect(out.text).toContain('history 1Y: 60 days')
    const refused = await failure(
      r.offers.call({ product: 'CMK48GX5M2B5600C40', source: 'geizhals', history: '1Y' }, r.options),
    )
    expect(refused.code).toBe('INVALID_INPUT')
  })

  test('--source all returns the site that answered and, for the one that found no product, a result with the reason', async () => {
    const pages = {
      ...(await idealoPages()),
      [geizhalsSearchUrl('CMK48GX5M2B5600C40')]: { html: await fixture('geizhals-search-fuzzy') },
    }
    const r = rig({ pages })
    const out = await r.offers.call({ product: 'CMK48GX5M2B5600C40', source: 'all' }, r.options)
    expect(out.results.map((x) => x.source)).toEqual(['idealo', 'geizhals'])
    expect(out.results[0]).toMatchObject({ reason: null, product: expect.objectContaining({ source: 'idealo' }) })
    expect(out.results[1]).toMatchObject({ source: 'geizhals', product: null, offers: [], lowestTotalEur: null })
    expect(out.results[1]!.reason).toContain('geizhals has no product with part number CMK48GX5M2B5600C40')
    expect(out.errors).toEqual([])
    expect(out.text).toContain('[geizhals] no product: geizhals has no product with part number CMK48GX5M2B5600C40')
  })

  test('--source all where no source has the product is still NOT_FOUND', async () => {
    const pages = {
      [idealoSearchUrl('ZZQ9NOSUCHMPN77')]: { fail: 'the page answered HTTP 404' },
      [geizhalsSearchUrl('ZZQ9NOSUCHMPN77')]: { html: await fixture('geizhals-search-fuzzy') },
    }
    const r = rig({ pages })
    const error = await failure(r.offers.call({ product: 'ZZQ9NOSUCHMPN77', source: 'all' }, r.options))
    expect(error.code).toBe('NOT_FOUND')
  })

  test('--source all with one source not listing it and the other failing is the failure, not NOT_FOUND', async () => {
    const pages = {
      [idealoSearchUrl('ZZQ9NOSUCHMPN77')]: { fail: 'the page answered HTTP 404' },
      [geizhalsSearchUrl('ZZQ9NOSUCHMPN77')]: { fail: 'the page answered HTTP 500' },
    }
    const r = rig({ pages })
    const error = await failure(r.offers.call({ product: 'ZZQ9NOSUCHMPN77', source: 'all' }, r.options))
    expect(error.code).toBe('UPSTREAM_ERROR')
  })

  test('a source with no product keeps its place under --deliver-by and adds no dropped or unknown offer', async () => {
    const pages = {
      ...(await idealoPages()),
      [geizhalsSearchUrl('CMK48GX5M2B5600C40')]: { html: await fixture('geizhals-search-fuzzy') },
    }
    const r = rig({ pages })
    const out = await r.offers.call(
      { product: 'CMK48GX5M2B5600C40', source: 'all', deliverBy: '2099-01-01' },
      r.options,
    )
    expect(out.results[1]).toMatchObject({ source: 'geizhals', product: null, offers: [] })
    expect(out.deliveryFilter!.dropped).toBe(0)
  })

  test('a wall ends the call as blocked (<reason>); no retry, and the cooldown holds only that host', async () => {
    const pages = {
      ...(await idealoPages()),
      [idealoSearchUrl('CMK48GX5M2B5600C40')]: {
        challenge: true,
        html: '<html>Sorry! Something has gone wrong.</html>',
      },
      [geizhalsSearchUrl('CMK48GX5M2B5600C40')]: { html: await fixture('geizhals-search-cmk') },
      [GEIZHALS_CMK]: { html: await fixture('geizhals-product-cmk') },
    }
    const r = rig({ pages })
    const error = await failure(r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options))
    expect(error.message).toContain('blocked (bot-protection)')
    expect(r.chrome.reads).toHaveLength(1)
    // The next read of idealo is refused without a request; geizhals is another host.
    const again = await failure(r.offers.call({ product: 'CMK48GX5M2B5600C40', fresh: true }, r.options))
    expect(again.message).toContain('blocked (cooldown)')
    expect(r.chrome.reads).toHaveLength(1)
    const other = await r.offers.call({ product: 'CMK48GX5M2B5600C40', source: 'geizhals' }, r.options)
    expect(other.results[0]!.source).toBe('geizhals')
    // `all` with one site walled answers from the other and reports the wall.
    const both = await r.offers.call({ product: 'CMK48GX5M2B5600C40', source: 'all' }, r.options)
    expect(both.results.map((x) => x.source)).toEqual(['geizhals'])
    expect(both.errors[0]!.message).toContain('blocked (cooldown)')
  })

  test('a wall at geizhals ends that call as blocked (<reason>) too', async () => {
    const r = rig({ pages: { [geizhalsSearchUrl('X1')]: { challenge: true } } })
    const error = await failure(r.offers.call({ product: 'X1', source: 'geizhals' }, r.options))
    expect(error.message).toContain('blocked (bot-protection)')
  })

  test('no research Chrome configured: NOT_CONFIGURED, nothing sent', async () => {
    const r = rig({ browser: false })
    const error = await failure(r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options))
    expect(error.code).toBe('NOT_CONFIGURED')
    expect(error.message).toContain('AGW_BROWSER_CDP_URL')
  })

  test('a page repeated inside the hour is served from the cache; --fresh reads it again', async () => {
    const r = rig({ pages: await idealoPages() })
    await r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options)
    await r.offers.call({ product: 'CMK48GX5M2B5600C40' }, r.options)
    expect(r.chrome.reads).toHaveLength(2)
    await r.offers.call({ product: 'CMK48GX5M2B5600C40', fresh: true }, r.options)
    expect(r.chrome.reads).toHaveLength(4)
  })
})

const IDEALO_CPU = 'https://www.idealo.de/preisvergleich/OffersOfProduct/206095266_-ryzen-9-9950x3d-amd.html'
const IDEALO_SN850X =
  'https://www.idealo.de/preisvergleich/OffersOfProduct/202070647_-black-sn850x-2tb-western-digital.html'
const IDEALO_ELEMENTS =
  'https://www.idealo.de/preisvergleich/OffersOfProduct/3929692_-elements-portable-2tb-western-digital.html'

describe('products whose name carries no part number (SSDs, CPUs)', () => {
  test('a product page with a variant list: the name is the model, the offers are listed, the part number is not stated', async () => {
    const { product, offers, titles } = parseIdealoProduct(await fixture('idealo-product-cpu-9950x3d'), IDEALO_CPU)
    expect(product).toMatchObject({
      id: '206095266',
      name: 'AMD Ryzen 9 9950X3D',
      mpn: null,
      memory: null,
      offerCount: 60,
    })
    expect(offers).toHaveLength(3)
    expect(offers[0]).toMatchObject({ shop: 'Amazon', priceEur: 560.99, totalEur: 560.99 })
    expect(titles).toHaveLength(3)
  })

  test("an SSD page: the variant is part of the name, the part number is in the offers' titles", async () => {
    const { product, titles } = parseIdealoProduct(await fixture('idealo-product-ssd-sn850x'), IDEALO_SN850X)
    expect(product).toMatchObject({ id: '202070647', name: 'Western Digital Black SN850X 2TB', mpn: null })
    expect(titles!.filter((t) => t.includes('WDS200T2X0E')).length).toBe(3)
  })

  test('a search list marks the cards that name no part number as worth reading', async () => {
    const page = parseIdealoSearch(await fixture('idealo-search-wds'), IDEALO_CATEGORY)
    if (page.kind !== 'list') throw new Error('expected a list')
    expect(page.candidates.map((c) => [c.name, c.mpn, c.probe === true])).toEqual([
      ['Western Digital Black SN850X 2TB', null, true],
      ['Western Digital Elements Portable 2TB', null, true],
      ['QNAP TS-216G Leergehäuse', null, true],
      ['Western Digital Red SA500 2TB 2.5 (WDS200T2R0A)', 'WDS200T2R0A', false],
    ])
  })

  test("the part number named by the offers' titles, with other separators, by at least two of them", () => {
    const page = (titles: string[], mpn: string | null = null) => ({
      product: { mpn } as never,
      offers: [],
      titles,
    })
    const titles = ['SSD WDS200T2X0E 2TB', 'WD Black - WDS-200T2X0E', 'no number here', 'WDS200T2X0E-00BCA0 retail']
    expect(pageNamesMpn(page(titles), 'wds200t2x0e')).toBe(true)
    // one shop naming it is not enough
    expect(pageNamesMpn(page(['x WDS200T2X0E', 'a', 'b', 'c']), 'WDS200T2X0E')).toBe(false)
    expect(pageNamesMpn(page(['x WDS200T2X0E']), 'WDS200T2X0E')).toBe(true)
    // a longer part number that merely contains it is another product
    expect(pageNamesMpn(page(['A WDS200T2X0EX', 'B WDS200T2X0EX', 'C WDS200T2X0EX']), 'WDS200T2X0E')).toBe(false)
    expect(pageNamesMpn(page([]), 'WDS200T2X0E')).toBe(false)
    expect(pageNamesMpn(page(['AB12 here', 'AB12', 'AB12']), 'AB12')).toBe(false)
    // a page that names its own part number is compared by that alone
    expect(pageNamesMpn(page(titles, 'CMK48GX5M2B5600C40'), 'WDS200T2X0E')).toBe(false)
  })

  test("a part number of an SSD is found: the first card without a part number is read and its offers' titles name it", async () => {
    const r = rig({
      pages: {
        [idealoSearchUrl('WDS200T2X0E')]: { html: await fixture('idealo-search-wds'), finalUrl: IDEALO_CATEGORY },
        [IDEALO_SN850X]: { html: await fixture('idealo-product-ssd-sn850x') },
      },
    })
    const out = await r.offers.call({ product: 'WDS200T2X0E', source: 'idealo' }, r.options)
    expect(r.chrome.reads).toEqual([idealoSearchUrl('WDS200T2X0E'), IDEALO_SN850X])
    expect(out.results[0]!.product).toMatchObject({
      id: '202070647',
      name: 'Western Digital Black SN850X 2TB',
      mpn: 'WDS200T2X0E',
      mpnBasis: 'offer titles',
    })
    expect(out.results[0]!.offers.length).toBeGreaterThan(0)
    expect(out.text).toContain('part number WDS200T2X0E (named in the offer titles)')
  })

  test('a part number the first hits do not name is NOT_FOUND, after at most two product pages, naming what was read', async () => {
    const r = rig({
      pages: {
        [idealoSearchUrl('WDS200T2X0X')]: { html: await fixture('idealo-search-wds'), finalUrl: IDEALO_CATEGORY },
        [IDEALO_SN850X]: { html: await fixture('idealo-product-ssd-sn850x') },
        [IDEALO_ELEMENTS]: { html: await fixture('idealo-product-cpu-9950x3d'), finalUrl: IDEALO_ELEMENTS },
      },
    })
    const error = await failure(r.offers.call({ product: 'WDS200T2X0X', source: 'idealo' }, r.options))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('their offer titles do not name it')
    expect(error.message).toContain('Western Digital Black SN850X 2TB')
    expect(r.chrome.reads).toHaveLength(3)
  })

  test('a product URL of a product with no part number in its name is read, with and without an expected part number', async () => {
    const r = rig({
      pages: {
        [IDEALO_CPU]: { html: await fixture('idealo-product-cpu-9950x3d') },
        [IDEALO_SN850X]: { html: await fixture('idealo-product-ssd-sn850x') },
      },
    })
    const cpu = await r.offers.call({ product: IDEALO_CPU }, r.options)
    expect(cpu.results[0]!.product).toMatchObject({ name: 'AMD Ryzen 9 9950X3D', mpn: null, offerCount: 60 })
    expect(cpu.text).toContain('part number not stated')
    const ssd = await readSource(
      r.fetcher,
      { source: 'idealo', ref: IDEALO_SN850X, expectMpn: 'WDS200T2X0E', fresh: false },
      r.options,
    )
    expect(ssd.product).toMatchObject({ mpn: 'WDS200T2X0E', mpnBasis: 'offer titles' })
    const wrong = await readSource(
      r.fetcher,
      { source: 'idealo', ref: IDEALO_SN850X, expectMpn: 'WDS200T2X0X', fresh: false },
      r.options,
    ).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(wrong).toContain('names part number none, not WDS200T2X0X')
  })
})

const IDEALO_FARPOINT = 'https://www.idealo.de/preisvergleich/OffersOfProduct/209511973_-farpoint-40-2026-osprey.html'

/** The Farpoint page as idealo serves an offer that names no shop: no tracking data, no error-reporting link. */
const withoutShopNames = (html: string) =>
  html.replace(/ data-mtrx-click="[^"]*"/g, '').replace(/ data-error-reporting-overlay-url="[^"]*"/g, '')

const sidsOf = (html: string) => [...new Set([...html.matchAll(/relocate\?[^"]*?sid=(\d+)/g)].map((m) => m[1]!))]

describe('idealo shop names', () => {
  test('puts at the same time all stay kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-names-'))
    const names = createShopNames({ dir, now: () => 1_000 })
    await Promise.all(['1', '2', '3'].map((sid) => names.put(sid, `shop-${sid}.de`)))
    expect(await Promise.all(['1', '2', '3'].map((sid) => names.get(sid)))).toEqual([
      'shop-1.de',
      'shop-2.de',
      'shop-3.de',
    ])
    expect(await createShopNames({ dir, now: () => 1_000 + NAME_TTL_MS }).get('1')).toBeNull()
  })

  test('every offer carries the shop id of its relocator link, and a voucher offer is named by its error-reporting link', async () => {
    const html = await fixture('idealo-product-farpoint')
    const { offers } = parseIdealoProduct(html, IDEALO_FARPOINT)
    expect(offers).toHaveLength(20)
    expect(offers.every((o) => /^\d+$/.test(o.shopId ?? ''))).toBe(true)
    expect(offers.map((o) => o.shop)).not.toContain(null)
    expect(offers.slice(0, 5).map((o) => [o.shop, o.shopId])).toEqual([
      ['outnorth.de', '285450'],
      ['skitreff.de', '316627'],
      ['skitreff.de', '316627'],
      ['sportsonline.de', '327024'],
      ['sportsonline.de', '327024'],
    ])
    expect(offers.at(-1)).toMatchObject({ shop: 'Amazon', shopId: '4640' })
  })

  test('an offer block that names no shop is null with its shop id', async () => {
    const { offers } = parseIdealoProduct(withoutShopNames(await fixture('idealo-product-farpoint')), IDEALO_FARPOINT)
    expect(offers.every((o) => o.shop === null && o.shopId)).toBe(true)
  })

  test('a model year in brackets is no part number', async () => {
    const { product } = parseIdealoProduct(await fixture('idealo-product-farpoint'), IDEALO_FARPOINT)
    expect(product).toMatchObject({ name: 'Osprey Farpoint 40 (2026)', mpn: null })
  })

  test('the shop page names the shop in its one h1', async () => {
    const shopUrl = idealoShopUrl('316627')
    expect(parseIdealoShopName(await fixture('idealo-shop-316627'), shopUrl)).toBe('skitreff.de')
    expect(() => parseIdealoShopName('<html><body>nothing</body></html>', shopUrl)).toThrow('unrecognized')
    expect(() =>
      parseIdealoShopName('<h1>x</h1>', 'https://www.idealo.de/preisvergleich/ProductCategory/4552.html'),
    ).toThrow('not an idealo shop page')
  })

  test('names kept for the shop ids fill every null shop; no Shop page is read', async () => {
    const html = withoutShopNames(await fixture('idealo-product-farpoint'))
    const sids = sidsOf(html)
    const r = rig({ pages: { [IDEALO_FARPOINT]: { html } } })
    await writeFile(
      join(r.dir, 'idealo-shops.json'),
      JSON.stringify(Object.fromEntries(sids.map((sid) => [sid, { name: `shop-${sid}.de`, at: r.time.now() }]))),
    )
    const out = await r.offers.call({ product: IDEALO_FARPOINT }, r.options)
    const offers = out.results[0]!.offers
    expect(offers.every((o) => o.shop === `shop-${o.shopId}.de`)).toBe(true)
    expect(r.chrome.reads).toEqual([IDEALO_FARPOINT])
  })

  test('an unknown shop id costs one Shop page read, kept for the next call', async () => {
    const html = withoutShopNames(await fixture('idealo-product-farpoint'))
    const sids = sidsOf(html)
    const shopPage = await fixture('idealo-shop-316627')
    const pages = {
      [IDEALO_FARPOINT]: { html },
      ...Object.fromEntries(
        sids.map((sid) => [idealoShopUrl(sid), { html: shopPage.replace('>skitreff.de<', `>shop-${sid}.de<`) }]),
      ),
    }
    const first = rig({ pages })
    const out = await first.offers.call({ product: IDEALO_FARPOINT }, first.options)
    expect(out.results[0]!.offers.every((o) => o.shop === `shop-${o.shopId}.de`)).toBe(true)
    // one read of the product page, then one of each shop's page, never two of the same
    expect(first.chrome.reads).toHaveLength(1 + sids.length)
    expect(new Set(first.chrome.reads).size).toBe(first.chrome.reads.length)
    // every one of them counted against the idealo budget
    const counts = JSON.parse(await Bun.file(join(first.dir, 'reads.json')).text()) as Record<
      string,
      Record<string, number>
    >
    expect(Object.values(counts)[0]!['www.idealo.de']).toBe(1 + sids.length)
    // a later call in a new process (same directory): the product page is read again, no Shop page
    const second = rig({ pages, dir: first.dir })
    const again = await second.offers.call({ product: IDEALO_FARPOINT }, second.options)
    expect(again.results[0]!.offers.every((o) => o.shop === `shop-${o.shopId}.de`)).toBe(true)
    expect(second.chrome.reads).toEqual([IDEALO_FARPOINT])
  })

  test('a Shop page that cannot be read leaves the name null; the offer keeps its shop id', async () => {
    const html = withoutShopNames(await fixture('idealo-product-farpoint'))
    const r = rig({
      pages: { [IDEALO_FARPOINT]: { html }, 'https://www.idealo.de/preisvergleich/Shop/': { fail: 'gone' } },
    })
    const out = await r.offers.call({ product: IDEALO_FARPOINT }, r.options)
    expect(out.results[0]!.offers.every((o) => o.shop === null && o.shopId)).toBe(true)
    expect(out.text).toContain('sid 285450')
  })
})

describe('delivery dates', () => {
  test('a day with no year takes the year of the read date, the next when it lies far before it', () => {
    expect(deliveryByDate('Lieferung: bis Mo. 28.12.', '2026-12-17')).toBe('2026-12-28')
    expect(deliveryByDate('Lieferung: bis Mi. 06.01.', '2026-12-17')).toBe('2027-01-06')
    expect(deliveryByDate('Lieferung: bis Sa. 19.12.', '2026-12-17')).toBe('2026-12-19')
    expect(deliveryByDate('bis Di. 29.12.', '2026-12-31')).toBe('2026-12-29')
    expect(deliveryByDate('bis Do. 02.01.', '2026-12-28')).toBe('2027-01-02')
    expect(deliveryByDate('bis Fr. 20.11.', '2026-11-17')).toBe('2026-11-20')
  })

  test('a year in the text wins; the latest day of a span; no read date, no guess', () => {
    expect(deliveryByDate('Lieferung 21.12.2026', '2026-12-17')).toBe('2026-12-21')
    expect(deliveryByDate('Lieferung 21.12. - 23.12.', '2026-12-17')).toBe('2026-12-23')
    expect(deliveryByDate('bis Mo. 28.12.', null)).toBeNull()
    expect(deliveryByDate('bis Mo. 31.02.', '2026-12-17')).toBeNull()
  })

  test('stock text, working days and a geizhals "Stand" time name no day', () => {
    for (const text of ['Auf Lager', 'lagernd', '1-3 Werktage', 'Lieferzeit: 2-4 Tage', null])
      expect(deliveryByDate(text, '2026-12-17')).toBeNull()
    expect(deliveryByDate('Lagernd, Lieferung 2-3 Werktage Stand: 17.11.2026, 16:12', '2026-11-17')).toBeNull()
  })

  test('idealo: the Farpoint page read on 2026-12-17 gives the dates, the stock offer none; the raw text stays', async () => {
    const { offers } = parseIdealoProduct(await fixture('idealo-product-farpoint'), IDEALO_FARPOINT)
    expect(offers.filter((o) => o.deliveryBy === '2026-12-28').map((o) => o.shop)).toEqual([
      'VerticalExtreme.de',
      'VerticalExtreme.de',
    ])
    expect(offers.filter((o) => o.deliveryBy === '2026-12-28')).toHaveLength(2)
    expect(offers.filter((o) => o.deliveryBy === '2026-12-29')[0]).toMatchObject({
      shop: 'outnorth.de',
      delivery: 'Lieferung: bis Di. 29.12.',
    })
    expect(offers.filter((o) => o.deliveryBy === '2026-12-21')).toHaveLength(10)
    const stock = offers.filter((o) => o.deliveryBy === null)
    expect(stock).toHaveLength(1)
  })

  test('idealo: each Farpoint offer carries its title and the colour its title adds beyond the product name', async () => {
    const { offers } = parseIdealoProduct(await fixture('idealo-product-farpoint'), IDEALO_FARPOINT)
    expect(offers).toHaveLength(20)
    expect(offers.every((o) => typeof o.title === 'string' && !o.title.includes('\u00ad'))).toBe(true)
    expect(offers.map((o) => o.variant)).toEqual([
      'Black',
      'cascade blue',
      'antique blue',
      'cascade blue',
      'antique blue',
      'Antique Blue',
      'nachtblau',
      'blaugrün türkis',
      'Antique Blue/Blau',
      'schwarz kohlefarben',
      'schwarz',
      'blau',
      'black',
      'Cascade Blue/Türkis',
      'Schwarz',
      'petrol',
      'Blau',
      'Cascade Blue/Torrent Blue',
      'Blau',
      'Black',
    ])
    const byTitle = (needle: string) => offers.find((o) => o.title?.includes(needle))!
    expect(byTitle('Antique Blue 40 l').variant).toContain('Antique Blue')
    expect(byTitle('black 40 l').variant).toContain('black')
  })

  test('variantOfTitle: words of the product name, sizes and product-kind words are not the variant', () => {
    expect(variantOfTitle("Osprey Men's Farpoint 40 Black One Size", 'Osprey Farpoint 40 (2026)')).toBe('Black')
    expect(variantOfTitle('Osprey Farpoint 40 (2026)', 'Osprey Farpoint 40 (2026)')).toBeNull()
    expect(variantOfTitle(null, 'Osprey Farpoint 40 (2026)')).toBeNull()
    expect(variantOfTitle('Rucksack 40 l', 'Osprey Farpoint 40 (2026)')).toBeNull()
    // A part of marketing text decides: no later short part (a part number) is taken for the variant.
    expect(
      variantOfTitle(
        'Osprey Farpoint 40 Intel Optimierter Desktop Speicher Kit, ABC12345',
        'Osprey Farpoint 40 (2026)',
      ),
    ).toBeNull()
  })

  test('geizhals: working-day texts give no date', async () => {
    const { offers } = parseGeizhalsProduct(await fixture('geizhals-product-cmk'), GEIZHALS_CMK)
    expect(offers.length).toBeGreaterThan(0)
    expect(offers.every((o) => o.deliveryBy === null)).toBe(true)
  })

  const farpoint = async (swap?: (html: string) => string) => {
    const html = await fixture('idealo-product-farpoint')
    return rig({ pages: { [IDEALO_FARPOINT]: { html: swap ? swap(html) : html, finalUrl: IDEALO_FARPOINT } } })
  }

  test('--deliver-by drops the later offers and reports the count; an offer with no date stays, flagged', async () => {
    const r = await farpoint()
    const all = await r.offers.call({ product: IDEALO_FARPOINT }, r.options)
    const cut = await r.offers.call({ product: IDEALO_FARPOINT, deliverBy: '2026-12-23' }, r.options)
    const before = all.results[0]!.offers
    const after = cut.results[0]!.offers
    expect(all.deliveryFilter).toBeNull()
    expect(before.some((o) => o.deliveryBy === '2026-12-28')).toBe(true)
    expect(after.every((o) => o.deliveryBy == null || o.deliveryBy <= '2026-12-23')).toBe(true)
    expect(after.some((o) => o.deliveryBy === '2026-12-28' || o.deliveryBy === '2026-12-29')).toBe(false)
    expect(cut.deliveryFilter).toEqual({ deliverBy: '2026-12-23', dropped: 3, unknown: 1 })
    expect(after).toHaveLength(before.length - 3)
    expect(after.filter((o) => o.deliveryUnknown)).toHaveLength(1)
    expect(after.filter((o) => o.deliveryUnknown)[0]!.deliveryBy).toBeNull()
    expect(cut.results[0]!.lowestTotalEur).toBe(Math.min(...after.map((o) => o.totalEur!)))
    expect(cut.text).toContain('--deliver-by 2026-12-23: 3 offers dropped')
    expect(cut.text).toContain('[delivery date unknown]')
    expect(cut.text).toContain(`(${after.length} kept by --deliver-by)`)
  })

  test('"bis Mi. 06.01." read in December is January of the next year and --deliver-by drops it', async () => {
    const r = await farpoint((html) => html.replace(/bis Di\. 29\.12\./g, 'bis Mi. 06.01.'))
    const out = await r.offers.call({ product: IDEALO_FARPOINT, deliverBy: '2026-12-23' }, r.options)
    const dropped = (await r.offers.call({ product: IDEALO_FARPOINT }, r.options)).results[0]!.offers
    expect(dropped.find((o) => o.delivery === 'Lieferung: bis Mi. 06.01.')!.deliveryBy).toBe('2027-01-06')
    expect(out.deliveryFilter).toMatchObject({ dropped: 3 })
  })

  test('a malformed --deliver-by is refused', async () => {
    const r = await farpoint()
    await expect(r.offers.call({ product: IDEALO_FARPOINT, deliverBy: '23.12.2026' }, r.options)).rejects.toThrow()
  })
})
