import { z } from 'zod'
import { fail } from '../errors.ts'
import { defineCapability } from '../procedure.ts'
import type { ShopFetch } from './shop-fetch.ts'
import { readProductPage } from './shop-offers.ts'
import { idealoProductId } from './shop-offers-parse.ts'
import { type Specs, specsSchema } from './shop-specs-parse.ts'

const specsInput = z.object({
  product: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      'A manufacturer part number, or an idealo.de product page URL (https://www.idealo.de/preisvergleich/OffersOfProduct/<id>_-<slug>.html)',
    ),
  fresh: z.boolean().default(false).describe('Read the page again even if this process read it within the hour'),
})

const specsOutput = z.object({
  query: z.string(),
  source: z.literal('idealo'),
  product: z.object({
    id: z.string(),
    url: z.string().describe('The product page'),
    name: z.string(),
    mpn: z.string().nullable(),
  }),
  specs: specsSchema,
  cached: z.boolean(),
  fetchedAt: z.string(),
  text: z.string().describe('The specs as plain text, for `--format plain`'),
})

const num = (n: number | null, unit: string) => (n === null ? '-' : `${n} ${unit}`)

function render(product: { name: string; url: string }, specs: Specs): string {
  const head = [
    product.name,
    product.url,
    `height ${num(specs.heightCm, 'cm')}, width ${num(specs.widthCm, 'cm')}, depth ${num(specs.depthCm, 'cm')}, weight ${num(specs.weightKg, 'kg')}, volume ${num(specs.volumeL, 'L')}`,
  ]
  if (specs.pairs.length === 0) return [...head, 'the page states no specs'].join('\n')
  return [...head, '', ...specs.pairs.map((p) => (p.key === null ? p.value : `${p.key}: ${p.value}`))].join('\n')
}

/**
 * `shop.specs`: what an idealo.de product page states about the product itself, parsed in code, no model: height, width and
 * depth in cm, weight in kg, volume in litres (null where the page states none) and every chip of the page's product overview
 * as a pair. Shop product pages render their specs client-side; the idealo page carries them in its HTML. One product page per
 * call (a part number first costs the search), under the shop conduct and counted against idealo's daily budget.
 */
export const createShopSpecs = (shop: ShopFetch) =>
  defineCapability({
    id: 'shop.specs',
    summary:
      "Read what an idealo.de product page states about the product itself, by part number or product page URL: height, width and depth in cm, weight in kg, volume in litres (null where the page states none) and the page's raw spec chips as key/value pairs (a travel backpack's size, weight and litres, a product with no part number); parsed in code, no model, idealo only, counted against a daily cap",
    input: specsInput,
    output: specsOutput,
    cli: { positional: ['product'], defaultFormat: 'plain', plainField: 'text' },
    async handler({ product: ref, fresh }, ctx) {
      if (/^https?:\/\//i.test(ref) && !idealoProductId(ref))
        throw fail('INVALID_INPUT', `shop.specs: not an idealo product page URL: ${ref.slice(0, 120)}`)
      const { page, cached, fetchedAt } = await readProductPage(shop, { source: 'idealo', ref, fresh }, ctx)
      const specs = page.specs ?? {
        heightCm: null,
        widthCm: null,
        depthCm: null,
        weightKg: null,
        volumeL: null,
        pairs: [],
      }
      const { id, url, name, mpn } = page.product
      const found = { id, url, name, mpn }
      return {
        query: ref,
        source: 'idealo' as const,
        product: found,
        specs,
        cached,
        fetchedAt,
        text: render(found, specs),
      }
    },
  })
