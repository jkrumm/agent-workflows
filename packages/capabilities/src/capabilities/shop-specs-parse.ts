import { z } from 'zod'
import { textOf } from './shop-parse.ts'

// The facts an idealo product page states about the product itself (size, weight, capacity), read in code from the chips of
// its "Produktübersicht" line. Pure functions; a number the page does not state is null, never a guess.

export const specPairSchema = z.object({
  key: z
    .string()
    .nullable()
    .describe(
      'The label as printed ("Höhe", "Volumen"); null for a chip that states no label ("1,48 kg", "Brustgurt")',
    ),
  value: z.string().describe('The chip text without its label: "55 cm", "40 Liter", "Brustgurt"'),
})

export const specsSchema = z.object({
  heightCm: z.number().nullable(),
  widthCm: z.number().nullable(),
  depthCm: z.number().nullable(),
  weightKg: z.number().nullable(),
  volumeL: z.number().nullable().describe('Litres, from a "Volumen" chip'),
  pairs: z.array(specPairSchema).describe("Every chip of the page's product overview, in page order"),
})
export type Specs = z.infer<typeof specsSchema>
export type SpecPair = z.infer<typeof specPairSchema>

/** "1,48" → 1.48, "1.480" → 1480 (a lone dot before exactly three digits is a thousands separator), "55" → 55. */
function germanNumber(text: string): number | null {
  const normalized = text.includes(',')
    ? text.replace(/\./g, '').replace(',', '.')
    : /^\d{1,3}(\.\d{3})+$/.test(text)
      ? text.replace(/\./g, '')
      : text
  const n = Number(normalized)
  return Number.isFinite(n) ? n : null
}

/** "55 cm" → { amount: 55, unit: "cm" }; null when the text is not one number and one unit. */
function measure(text: string): { amount: number; unit: string } | null {
  const match = /^(\d[\d.,]*)\s*([a-zA-Z]+)$/.exec(text.trim())
  const amount = match ? germanNumber(match[1]!) : null
  return match && amount !== null ? { amount, unit: match[2]!.toLowerCase() } : null
}

const round = (n: number) => Math.round(n * 1e6) / 1e6

/** The text as a number of the wanted unit; `factors` maps each accepted unit to its factor. */
const inUnit =
  (factors: Record<string, number>) =>
  (text: string): number | null => {
    const m = measure(text)
    const factor = m ? factors[m.unit] : undefined
    return m && factor !== undefined ? round(m.amount * factor) : null
  }

const lengthCm = inUnit({ mm: 0.1, cm: 1, m: 100 })
const weightKg = inUnit({ g: 0.001, kg: 1 })
const volumeL = inUnit({ ml: 0.001, l: 1, liter: 1 })

const LABELLED = /^(\D*?[^\d\s])\s+(\d.*)$/u
const VALUE_FIRST = /^(\d[\d.,]*\s*[a-zA-Z]{1,8})\s+(\p{L}.*)$/u

/** One chip: "Höhe 55 cm" (label first), "40 Liter Volumen" (value first), "1,48 kg" (no label) or "Brustgurt" (a feature). */
export function parseSpecChip(chip: string): SpecPair {
  const labelled = LABELLED.exec(chip)
  if (labelled) return { key: labelled[1]!, value: labelled[2]! }
  const valueFirst = VALUE_FIRST.exec(chip)
  if (valueFirst && measure(valueFirst[1]!)) return { key: valueFirst[2]!, value: valueFirst[1]! }
  return { key: null, value: chip }
}

/** The first pair the key test accepts whose value reads as a number of the wanted unit. */
function pick(pairs: SpecPair[], keyTest: (key: string | null) => boolean, read: (value: string) => number | null) {
  for (const pair of pairs) {
    if (!keyTest(pair.key)) continue
    const n = read(pair.value)
    if (n !== null) return n
  }
  return null
}

const keyIs = (pattern: RegExp) => (key: string | null) => key !== null && pattern.test(key)

/**
 * The product overview of an idealo product page: the chips of `oopStage-productInfoTopItems` (the line under the title:
 * "40 Liter Volumen", "Höhe 55 cm", "Breite 35 cm", "Tiefe 23 cm", "1,48 kg", "Brustgurt"), as raw pairs and as normalised size,
 * weight and volume. A weight chip carries no label, so a chip with no label whose value is a weight counts as the weight.
 * mm, m, g and ml convert; a size in any other unit stays only in `pairs`.
 */
export function parseIdealoSpecs(overviewHtml: string): Specs {
  const pairs = [...overviewHtml.matchAll(/<span\b[^>]*\boopStage-productInfoTopItem\b[^>]*>([\s\S]*?)<\/span>/g)]
    .map((m) => textOf(m[1]!))
    .filter((chip) => chip !== '')
    .map(parseSpecChip)
  return {
    heightCm: pick(pairs, keyIs(/^höhe$/i), lengthCm),
    widthCm: pick(pairs, keyIs(/^breite$/i), lengthCm),
    depthCm: pick(pairs, keyIs(/^tiefe$/i), lengthCm),
    weightKg: pick(pairs, (key) => key === null || /^gewicht$/i.test(key), weightKg),
    volumeL: pick(pairs, keyIs(/^(volumen|fassungsvermögen|inhalt)$/i), volumeL),
    pairs,
  }
}
