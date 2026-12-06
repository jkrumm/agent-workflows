import { clipLine, clipReason } from '@agent-workflows/capabilities'
import { posix } from 'node:path'
import type { Query } from '../otel/schema.ts'
import { DATA_TOOLS } from '../otel/tools.ts'
import type { Bundle } from './gather.ts'
import type { ReviewDraft, TelemetryReviewAnswer, TelemetryReviewRequest } from './schema.ts'

/** `q3` (a read of the gather), `q2.3` (a retried gather's) and `a4` (a query the agent ran). */
const CITED = /\b[qa]\d+(?:\.\d+)?\b/gi

/**
 * The ClickStack tools whose rows ground a finding: the ones that read telemetry, and the alert and saved-search reads (an
 * `alert` or `kpi` finding rests on them). A source listing or a description returns rows and says nothing about the product.
 */
const GROUNDING_TOOLS: ReadonlySet<string> = new Set([
  ...DATA_TOOLS,
  'clickstack_get_alert',
  'clickstack_get_saved_search',
])

/** The ids of this run's queries that read telemetry, worked and returned rows: the gather's, and the agent's `hdx_query` calls. */
export function solidQueries(bundle: Pick<Bundle, 'queries'>, calls: readonly Query[]): Set<string> {
  const ids = new Set<string>()
  for (const q of bundle.queries)
    if (GROUNDING_TOOLS.has(q.tool) && q.ok && (q.rows ?? 0) > 0) ids.add(q.id.toLowerCase())
  for (const q of calls) {
    if (q.tool === 'hdx_query' && q.target && GROUNDING_TOOLS.has(q.target) && q.ok && (q.rows ?? 0) > 0)
      ids.add(q.id.toLowerCase())
  }
  return ids
}

/** A path as one comparable spelling: `.`, `..` and doubled slashes collapsed, no leading or trailing slash, lower case. */
const normal = (path: string) =>
  posix
    .normalize(path.trim())
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase()
/** The checkout's root, or a path that leaves it: either holds every area. */
const isRoot = (path: string) => path === '' || path === '.' || path === '..' || path.startsWith('../')
/** A fix path touches a no-go area when it is the area, lies under it, or is a directory that holds it (the root included). */
const inside = (path: string, area: string) =>
  isRoot(area) || isRoot(path) || path === area || path.startsWith(`${area}/`) || area.startsWith(`${path}/`)

/** The reasons a finding is dropped, in the order they are checked. */
const REASONS = {
  uncited: 'cite no query of this run that returned rows',
  service: 'name a service not in the bundle',
  fix: 'are a fix with no path',
  nogo: 'touch a no-go path',
} as const
type Reason = keyof typeof REASONS

/**
 * The code-side guard, applied by the workflow after the agent step so a replayed result is held to it too. A finding is
 * dropped when its evidence names no query id of this run that returned rows, when its service is not one the bundle read,
 * when it is a fix with no path, or when a path lies under a no-go area. The rest is cut to `max`. It drops and never
 * rewrites a finding's substance: what stays is the agent's finding, without the `service` the wire has no field for.
 * The status and what was read are counted here, never taken from the agent; with no finding left the run is `quiet`
 * and says how many were dropped.
 */
export function guardReview(input: {
  draft: ReviewDraft
  request: Pick<TelemetryReviewRequest, 'max' | 'noGos'>
  bundle: Bundle
  calls: readonly Query[]
}): TelemetryReviewAnswer {
  const { draft, request, bundle, calls } = input
  const solid = solidQueries(bundle, calls)
  const services = new Set(bundle.services.map((s) => s.name))
  // a blank entry names nothing; a root entry (`.`, `./`, `/`) names everything
  const noGos = request.noGos.filter((n) => n.trim() !== '').map(normal)
  const dropped: Record<Reason, number> = { uncited: 0, service: 0, fix: 0, nogo: 0 }
  const kept: TelemetryReviewAnswer['findings'] = []
  for (const { service, ...finding } of draft.findings) {
    const cites = [...finding.evidence.matchAll(CITED)].some((m) => solid.has(m[0].toLowerCase()))
    // a blank path names nothing: a fix with only blank paths has no path
    const paths = finding.paths.filter((p) => p.trim() !== '')
    const reason: Reason | null = !cites
      ? 'uncited'
      : !services.has(service)
        ? 'service'
        : finding.type === 'fix' && paths.length === 0
          ? 'fix'
          : paths.some((p) => noGos.some((n) => inside(normal(p), n)))
            ? 'nogo'
            : null
    if (reason) dropped[reason]++
    else kept.push(finding)
  }
  const findings = kept.slice(0, request.max)
  const lost = Object.values(dropped).reduce((a, b) => a + b, 0) + (kept.length - findings.length)
  const why = (Object.keys(dropped) as Reason[]).filter((r) => dropped[r] > 0).map((r) => `${dropped[r]} ${REASONS[r]}`)
  if (kept.length > findings.length) why.push(`${kept.length - findings.length} over the most of ${request.max}`)
  const read = {
    services: bundle.services.map((s) => s.name).slice(0, 20),
    queries: Math.min(1_000, bundle.queries.length + calls.filter((q) => q.tool === 'hdx_query').length),
  }
  if (findings.length === 0) {
    const reason = lost === 0 ? draft.reason : `${lost} finding(s) dropped by the guard: ${why.join(', ')}`
    return { status: 'quiet', findings: [], read, reason: clipReason(reason) }
  }
  const tail = lost === 0 ? '' : ` (${lost} more dropped by the guard)`
  return {
    status: 'findings',
    findings,
    read,
    reason: clipReason(`${clipLine(draft.reason, 240 - tail.length)}${tail}`),
  }
}
