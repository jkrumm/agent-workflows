import { type BrainDeps, createBrainCapabilities } from '../brain/index.ts'
import { createHdxCapabilities, type HdxDeps } from '../hdx/index.ts'
import { createImageCapabilities, type ImageDeps } from '../image/index.ts'
import { throttleBalanceWarn } from '../llm/fallback-warn.ts'
import type { LlmDeps } from '../llm/model-call.ts'
import { gatewayTransports } from '../transports/index.ts'
import { createWebCapabilities, type WebDeps } from '../web/index.ts'
import { createEvalJudge } from './eval-judge.ts'
import { createEvalLabel } from './eval-label.ts'
import { createLlmCapabilities } from './llm.ts'
import { createShopCapabilities, type ShopDeps } from './shop-capabilities.ts'
import { createVaultCluster, createVaultPatch } from './vault-steward.ts'
import { createVideoSummary } from './video-summary.ts'
import { createWebRead } from './web-read.ts'

/**
 * The model-backed capabilities, the research tools, the HyperDX API, the vault tools, the image tools and the amazon.de shop doors with `image.read`: one line per group, each
 * group in its own file. `deps`, `web`, `hdx`, `brain`, `image` and `shop` default to production on `process.env`. Not discovered from
 * a directory: the returned tuple is what types `Registry<ReturnType<typeof createCapabilities>>` (every caller's
 * `registry.call(id, input)` is checked against it), and a runtime scan has no static type to give it.
 */
export function createCapabilities(
  deps: LlmDeps = { transports: gatewayTransports() },
  web: WebDeps = {},
  hdx: HdxDeps = {},
  brain: BrainDeps = {},
  image: ImageDeps = {},
  shop: ShopDeps = {},
) {
  const webCapabilities = createWebCapabilities(web)
  // One throttle per call, shared by every model-backed capability built here.
  deps = { ...deps, warn: throttleBalanceWarn(deps.warn ?? ((message, meta) => console.warn(message, meta))) }
  return [
    ...createLlmCapabilities(deps),
    createEvalLabel(deps),
    createEvalJudge(deps),
    createVaultCluster(deps),
    createVaultPatch(deps),
    ...webCapabilities,
    // The page extraction shares the fetch capability, and so its read cache, with `web.fetch`.
    createWebRead(deps, webCapabilities[1]),
    createVideoSummary(deps, webCapabilities[4]),
    ...createHdxCapabilities(hdx),
    ...createBrainCapabilities(brain),
    ...createImageCapabilities(image, deps),
    ...createShopCapabilities(deps, web, shop),
  ] as const
}
