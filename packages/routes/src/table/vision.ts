import type { RouteEntry } from '../schema.ts'
import { FAST, HARD } from './_shared.ts'

const routes = {
  // Image input for `image.read` (and so for `shop find --images`): one question about one picture, a short answer. It
  // spreads the FAST tier like any Claude route (Haiku on the Messages wire, Luna on the chat wire as the
  // provider-balance fallback; both take pictures). The pick and its measured limit: `docs/shop.md` §Vision.
  'vision.describe': { wire: 'anthropic', ...FAST.call },
  // The rendered pages of a PDF (`web.read --ask` on a scan or a diagram): small print tied to a drawing. On the six-port
  // charger sheet (one 1600 px page, 2027-01-01) Haiku, with and without thinking, misread 45 W as 65 W in about half the
  // reads; Sonnet was right four times of four, at under a cent a read.
  'vision.document': { wire: 'anthropic', ...HARD.call },
} satisfies Record<string, RouteEntry>

export default routes
