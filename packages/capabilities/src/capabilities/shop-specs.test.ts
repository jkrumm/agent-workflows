import { describe, expect, test } from 'bun:test'
import { parseIdealoProduct } from './shop-offers-parse.ts'
import { parseIdealoSpecs, parseSpecChip } from './shop-specs-parse.ts'
import { failure, fixture, rig } from './shop-rig.test.ts'

const IDEALO_FARPOINT = 'https://www.idealo.de/preisvergleich/OffersOfProduct/209511973_-farpoint-40-2026-osprey.html'

const chips = (...items: string[]) =>
  `<div class="oopStage-productInfoTopItems"><b>Produktübersicht:</b>${items
    .map((item) => `<span class="oopStage-productInfoTopItem">\n${item.replaceAll(' ', '&nbsp;')} </span>`)
    .join('')}</div>`

describe('specs of an idealo product page', () => {
  test('the Farpoint 40 page read on 2026-12-17: size, weight, volume and the raw chips', async () => {
    const { specs } = parseIdealoProduct(await fixture('idealo-product-farpoint'), IDEALO_FARPOINT)
    expect(specs).toEqual({
      heightCm: 55,
      widthCm: 35,
      depthCm: 23,
      weightKg: 1.48,
      volumeL: 40,
      pairs: [
        { key: 'Volumen', value: '40 Liter' },
        { key: 'Höhe', value: '55 cm' },
        { key: 'Breite', value: '35 cm' },
        { key: 'Tiefe', value: '23 cm' },
        { key: null, value: '1,48 kg' },
        { key: null, value: 'belüfteter Netzrücken' },
        { key: null, value: 'Brustgurt' },
        { key: null, value: 'Hüftgurt' },
        { key: null, value: 'Herren' },
        { key: null, value: 'Damen' },
      ],
    })
  })

  test('units convert: mm, m, g and ml; a size in an unknown unit stays a pair only', () => {
    const specs = parseIdealoSpecs(
      chips('Höhe 550 mm', 'Breite 0,35 m', 'Tiefe 23 Zoll', '1.480 g', 'Fassungsvermögen 500 ml'),
    )
    expect(specs).toMatchObject({ heightCm: 55, widthCm: 35, depthCm: null, weightKg: 1.48, volumeL: 0.5 })
    expect(specs.pairs).toContainEqual({ key: 'Tiefe', value: '23 Zoll' })
  })

  test('a labelled weight and a value-first chip; a chip that is no number is a feature', () => {
    expect(parseSpecChip('Gewicht 1,2 kg')).toEqual({ key: 'Gewicht', value: '1,2 kg' })
    expect(parseSpecChip('40 Liter Volumen')).toEqual({ key: 'Volumen', value: '40 Liter' })
    expect(parseSpecChip('Brustgurt')).toEqual({ key: null, value: 'Brustgurt' })
    expect(parseIdealoSpecs(chips('Gewicht 1,2 kg'))).toMatchObject({ weightKg: 1.2, volumeL: null })
  })

  test('a page with no product overview states nothing: nulls and no pairs', () => {
    expect(parseIdealoSpecs('')).toEqual({
      heightCm: null,
      widthCm: null,
      depthCm: null,
      weightKg: null,
      volumeL: null,
      pairs: [],
    })
  })
})

describe('shop.specs', () => {
  test('a product page URL: the Farpoint specs, one read, the page cached for the hour', async () => {
    const r = rig({ pages: { [IDEALO_FARPOINT]: { html: await fixture('idealo-product-farpoint') } } })
    const out = await r.specs.call({ product: IDEALO_FARPOINT }, r.options)
    expect(out).toMatchObject({
      source: 'idealo',
      product: { id: '209511973', name: 'Osprey Farpoint 40 (2026)', url: IDEALO_FARPOINT },
      specs: { heightCm: 55, widthCm: 35, depthCm: 23, weightKg: 1.48, volumeL: 40 },
      cached: false,
    })
    expect(out.specs.pairs).toHaveLength(10)
    expect(out.text).toContain('height 55 cm, width 35 cm, depth 23 cm, weight 1.48 kg, volume 40 L')
    expect(out.text).toContain('Höhe: 55 cm')
    // No offer's shop is looked up: the page is the only read.
    expect(r.chrome.reads).toEqual([IDEALO_FARPOINT])
    const again = await r.specs.call({ product: IDEALO_FARPOINT }, r.options)
    expect(again.cached).toBe(true)
    expect(r.chrome.reads).toHaveLength(1)
  })

  test('anything but an idealo product page URL is refused before a read', async () => {
    const r = rig()
    for (const product of ['https://geizhals.de/corsair-a2900586.html', 'https://www.wardow.com/p/x'])
      expect((await failure(r.specs.call({ product }, r.options))).code).toBe('INVALID_INPUT')
    expect(r.chrome.reads).toEqual([])
  })
})
