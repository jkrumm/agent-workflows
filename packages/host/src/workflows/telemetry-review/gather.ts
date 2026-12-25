import { median } from '@agent-workflows/eval'
import type { TelemetryReviewRequest } from './schema.ts'
import { UNTRUSTED } from './schema.ts'

// The code half of telemetry-review: reads what a week or a ship produced, no model. Every threshold below is this plan's
// (software-factory plan row ag-tr-agw-gather, from the quality dry run of 5 December).

const DAY_MS = 86_400_000
/** A service under this many requests a day is not worth a session. */
const MIN_REQUESTS_PER_DAY = 500
/** The most services found in the logs alone that one run reads, the ones with the most rows first. */
const MAX_LOG_SERVICES = 20
/** The log rows a service with spans is read by, and the ones a service that sends logs only is read by. */
const ERROR_ROWS = 'SeverityText:error'
const ERROR_AND_WARNING_ROWS = '(SeverityText:error OR SeverityText:warn)'
/** At most this many lines of `git log`, a commit line and one line per path. */
const MAX_GIT_LINES = 200
/** The anonymous-row share of error logs at or over which a weekly run is not quiet. */
const ANONYMOUS_SHARE_LIMIT = 0.1
/** A pattern or span "stands above" its baseline at this multiple of the baseline's daily mean ... */
const ABOVE_FACTOR = 2
/** ... and this many rows a day at least (a pattern) */
const ABOVE_MIN_ROWS = 5
/** A span's p95 stands above at 1.5 times its baseline and 50 ms over it: the thresholds of service_health's latency_up. */
const P95_FACTOR = 1.5
const P95_MIN_DELTA_MS = 50
/** A span-day with fewer spans than this says nothing about its p95. */
const P95_MIN_SPANS = 20
/** A route is faulty when its time rose to this multiple of the comparison window's ... */
const ROUTE_TIME_FACTOR = 3
/** ... and it holds this share of the service's span time ... */
const ROUTE_TIME_SHARE = 0.1
/** ... over at least this many calls (a new operation, with no time before it, counts). */
const ROUTE_MIN_CALLS = P95_MIN_SPANS
/** The span names a service's p95 read keeps for the agent. */
const MAX_SPAN_ROWS = 20
/** The routes a service's route-time read keeps, the largest by time. */
const MAX_ROUTE_ROWS = 10
/**
 * What every span read leaves out: headless Chrome (the owner's monitors and screenshot jobs), any health probe (a span
 * whose name holds /health) and a streamed response's server span (basalt-server's basalt.http.stream mark, whose duration
 * is the stream's lifetime). A span with none of them passes. Fixed text: it never holds a request value.
 */
export const EXCLUDED_SPANS_FILTER =
  "SpanAttributes['user_agent.name'] != 'HeadlessChrome' AND SpanName NOT LIKE '%/health%' " +
  "AND SpanAttributes['basalt.http.stream'] != 'true'"
/** The spans that stand for a service with no server spans to count: entry points of their own trace, never a client call. */
const ROOT_SPANS_FILTER = "ParentSpanId = '' AND SpanKind IN ('Server', 'Internal')"
/** The routes past the plan's bound one service's read records. */
const MAX_BREACHED_ROUTES = 10
/** The bound needs this many solid days before its last reads: fewer and no claim is made. */
const BOUND_MIN_BASELINE_DAYS = 3
/** The days one span read covers: ClickStack trims an answer over 50,000 characters, and about 200 route-days fill 32,000. */
const SPAN_CHUNK_DAYS = 7
/** A last, partial day under this share of a day is left out of the daily count reads (a p95 read leaves out any part day). */
const MIN_DAY_COVERAGE = 0.25
/** The attribute of a browser span that names its session; a server span has none. */
const SESSION = "SpanAttributes['session.id']"
/** A latency claim is read again without this many sessions: the ones holding the slowest spans of the claim's days. */
const SLOW_SESSIONS = 2
/** The routes of one service whose claim is read again without its slow sessions; any further one keeps the claim as read. */
const MAX_SESSION_CHECKS = 10
const MAX_PATTERNS = 10
const MAX_ALERTS_PER_SERVICE = 20
/** An alert that went into ALERT this many times within its recorded history is flapping: noise, not a fault. */
const FLAPPING_FIRES = 3
/** The service_health flags that mean something moved: the others (traffic_spike, low_volume) are context. */
const FAULT_FLAGS = new Set([
  'error_rate_up',
  'high_error_rate',
  'latency_up',
  'traffic_drop',
  'missing_service',
  'new_errors',
  'new_service',
])
/** A name that may stand inside a quoted Lucene or SQL string without escaping. */
const SAFE_NAME = /^[A-Za-z0-9._:@/-]{1,200}$/

// ---- ports -------------------------------------------------------------------------------------------------------------

export type HdxAnswer = { isError: boolean; text: string; truncated: boolean }
/** One read-only ClickStack tool (`hdx.query` on prod): the only way the gather reads telemetry. */
export type HdxPort = (tool: string, args: Record<string, unknown>) => Promise<HdxAnswer>
/** `git log` of the checkout: the raw output of the format `GIT_LOG_FORMAT`, or an error text. */
export type GitPort = (request: {
  cwd: string
  ref: string
  since: string
  until: string
}) => Promise<{ ok: true; output: string } | { ok: false; error: string }>
export const GIT_LOG_FORMAT = '%x1e%h%x1f%cI%x1f%s'

// ---- the bundle --------------------------------------------------------------------------------------------------------

export interface QueryRecord {
  id: string
  tool: string
  args: Record<string, unknown>
  ok: boolean
  rows?: number
  error?: string
}

export interface Health {
  flags: string[]
  current: Metrics
  comparison: Metrics
  p95Ratio: number | null
  topErrors: {
    operation: string
    count: number
    firstSeen: string | null
    lastSeen: string | null
    ongoing: boolean | null
  }[]
  q: string
}
export interface Metrics {
  requests: number | null
  errors: number | null
  errorRate: number | null
  p95Ms: number | null
}

export interface Daily {
  day: string
  count: number
}
export interface PatternRead {
  pattern: string
  thisWindow: number
  previousWindow: number
  daily: Daily[]
  /** the first day the pattern rose above its own earlier days, or null */
  onsetDay: string | null
  /** the last two daily reads both stand above the seven days before them */
  standsAbove: boolean
  /** commits of the onset day: filled when the git log is read */
  commits: CommitRef[]
  q: string
}
export interface Emerging {
  pattern: string
  status: string
  currentShare: number
  baselineShare: number
  currentCount: number
  baselineCount: number
}
export interface SessionCheck {
  /** the sessions left out: the ones holding the route's slowest spans on the claim's days */
  without: number
  /** the route's solid daily p95 with those sessions left out */
  daily: { day: string; p95Ms: number; spans: number }[]
  /** every claim made about the route (stands above, past the bound) still holds without them */
  held: boolean
}
export interface SpanRead {
  span: string
  daily: { day: string; p95Ms: number; spans: number }[]
  /** over complete days only, and already read again without the slowest sessions (`sessionCheck`) */
  standsAbove: boolean
  /** set for a route that stands above or is past the bound: 'unread' when the re-read failed, the claim then stands as read */
  sessionCheck?: SessionCheck | 'unread'
}
export type Bound = NonNullable<TelemetryReviewRequest['bound']>
export interface BreachedRoute {
  span: string
  /** the median p95 in ms of the days before the last reads */
  median: number
  /** the p95 in ms of the last reads */
  last: number[]
}
export interface AlertRead {
  id: string
  name: string
  state: string
  /** evaluations in the recorded history that were ALERT */
  fires: number
  evaluations: number
  flapping: boolean
  q: string
}
export interface CommitRef {
  sha: string
  at: string
  subject: string
  paths: string[]
}

export interface RouteTimeRead {
  route: string
  thisMs: number
  beforeMs: number
  calls: number
  /** this window's time of the route over the service's span time */
  share: number
  /** thisMs over beforeMs, null when the route had no time before (a new operation) */
  factor: number | null
  faulty: boolean
}

type SpanSource = 'server spans' | 'root spans'
/**
 * Which spans a service's traffic, health and span reads are over. `logs`: it sends none, so it has no span reads and its
 * patterns are over error and warning rows (an upkeep-plan product only).
 */
export type TrafficFrom = SpanSource | 'logs'

export interface ServiceRead {
  name: string
  trafficFrom: TrafficFrom
  requestsPerDay: number
  health: Health
  emerging: { emerging: Emerging[]; disappeared: Emerging[]; q: string } | null
  patterns: { rows: PatternRead[]; q: string } | null
  anonymous: { errorRows: number; withoutEvent: number; share: number; q: string } | null
  /** `filter`: the SQL every p95 of `rows` was read over, per `SpanName`, complete UTC days only */
  spans: { rows: SpanRead[]; q: string; filter: string } | null
  /** weekly only: the 10 routes with the most span time (of `trafficFrom`); null when the read failed (or the trigger is probe) */
  routeTime: { rows: RouteTimeRead[]; q: string } | null
  /** the routes past the plan's bound; null when the request states no bound or the read failed */
  bound?: { breached: BreachedRoute[]; q: string } | null
  alerts: AlertRead[]
  /** covering alerts whose history was not read (the read failed, or past the cap): the run cannot be quiet over them */
  alertsUnread: number
  savedSearches: { id: string; name: string }[]
}

export interface Bundle {
  untrusted: string
  product: string
  trigger: 'weekly' | 'probe'
  /** the product has an upkeep plan: no request floor, and services that send logs only are read too */
  upkeep: boolean
  window: { from: string; to: string }
  bound?: Bound | null
  services: ServiceRead[]
  dropped: { service: string; reason: string }[]
  /** whether the registry's read tools list alerts; the agent is told when they do not */
  alerts: { listed: boolean; count: number; note: string | null }
  git: { available: boolean; error: string | null; lines: number; truncated: boolean; commits: CommitRef[] }
  queries: QueryRecord[]
  /** why the gather could not read telemetry at all, else null */
  unavailable: string | null
}

// ---- small readers -----------------------------------------------------------------------------------------------------

type Rec = Record<string, unknown>
const rec = (value: unknown): Rec => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const num = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const startOfDay = (ms: number) => ms - (ms % DAY_MS)
const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length)
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

/**
 * ClickStack trims an answer over 50,000 characters and says so only inside it (`truncated` of the port stays false). No
 * read can tell what was cut, so a trimmed answer of any tool is a failed read.
 */
const isTrimmed = (data: unknown) => rec(data).trimNotes !== undefined || rec(rec(data).result).__hdx_trimmed === true

/** The standard `{ result: { data } }`, a bare array or a `{ <key>: [...] }` answer, as rows. */
function rowsOf(data: unknown, keys: string[]): unknown[] {
  if (Array.isArray(data)) return data
  const top = rec(data)
  for (const holder of [rec(top.result), top]) {
    for (const key of keys) if (Array.isArray(holder[key])) return holder[key] as unknown[]
  }
  return []
}

// ---- the reader: every call numbered and recorded -------------------------------------------------------------------------

/**
 * The calls of one gather. A call gets `q<n>` when it starts (a retried or resumed `gather` step prefixes its attempt,
 * `q2.<n>`, so an id never means two calls), the way the otel workflow numbers its queries.
 */
export function createReader(port: HdxPort, attempt: number, onCall?: () => void) {
  const records: QueryRecord[] = []
  let n = 0
  async function read(
    tool: string,
    args: Record<string, unknown>,
    keys: string[] = ['data', 'rows', 'results', 'services', 'patterns'],
  ): Promise<{ id: string; ok: boolean; data: unknown }> {
    const id = `q${attempt > 1 ? `${attempt}.` : ''}${++n}`
    onCall?.()
    const record: QueryRecord = { id, tool, args, ok: false }
    records.push(record)
    let answer: HdxAnswer
    try {
      answer = await port(tool, args)
    } catch (error) {
      record.error = (error instanceof Error ? error.message : String(error)).slice(0, 200)
      return { id, ok: false, data: null }
    }
    if (answer.isError) {
      record.error = answer.text.slice(0, 200)
      return { id, ok: false, data: null }
    }
    if (answer.truncated) {
      record.error = 'the answer was cut at the size limit'
      return { id, ok: false, data: null }
    }
    let data: unknown
    try {
      data = JSON.parse(answer.text)
    } catch {
      record.error = 'the answer is not JSON'
      return { id, ok: false, data: null }
    }
    if (isTrimmed(data)) {
      record.error = 'ClickStack trimmed the answer'
      return { id, ok: false, data: null }
    }
    record.ok = true
    const rows = rowsOf(data, keys)
    if (Array.isArray(data) || rows.length > 0) record.rows = rows.length
    return { id, ok: true, data }
  }
  return { read, records: () => records }
}
export type Reader = ReturnType<typeof createReader>

// ---- pure analysis -------------------------------------------------------------------------------------------------------

/** The flags of a service that mean something moved. */
const faultFlags = (flags: readonly string[]) => flags.filter((flag) => FAULT_FLAGS.has(flag))

function metrics(value: unknown): Metrics {
  const m = rec(value)
  return { requests: num(m.requests), errors: num(m.errors), errorRate: num(m.errorRate), p95Ms: num(m.p95Ms) }
}

/** The services of a `clickstack_service_health` answer. */
function parseHealth(data: unknown, q: string): { name: string; health: Health }[] {
  return list(rec(data).services).flatMap((entry) => {
    const s = rec(entry)
    const name = str(s.service)
    if (!name) return []
    return [
      {
        name,
        health: {
          flags: list(s.flags).map(str).filter(Boolean),
          current: metrics(s.current),
          comparison: metrics(s.comparison),
          p95Ratio: num(rec(s.deltas).p95Ratio),
          topErrors: list(s.topErrors)
            .slice(0, 5)
            .map((e) => {
              const err = rec(e)
              const group = rec(err.group)
              return {
                operation: str(group.SpanName) || Object.values(group).map(str).join(' ').trim(),
                count: num(err.count) ?? 0,
                firstSeen: str(err.firstSeen) || null,
                lastSeen: str(err.lastSeen) || null,
                ongoing: typeof err.ongoing === 'boolean' ? err.ongoing : null,
              }
            }),
          q,
        },
      },
    ]
  })
}

/** The health of a service with no spans: nothing measured, cited by the read that found it. */
const noHealth = (q: string): Health => ({
  flags: [],
  current: metrics(null),
  comparison: metrics(null),
  p95Ratio: null,
  topErrors: [],
  q,
})

function emergingList(value: unknown): Emerging[] {
  return list(value)
    .slice(0, 5)
    .map((entry) => {
      const e = rec(entry)
      return {
        pattern: str(e.pattern).slice(0, 300),
        status: str(e.status),
        currentShare: num(e.currentShare) ?? 0,
        baselineShare: num(e.baselineShare) ?? 0,
        currentCount: num(e.currentEstimatedCount) ?? 0,
        baselineCount: num(e.baselineEstimatedCount) ?? 0,
      }
    })
}

function parseEmerging(data: unknown, q: string): NonNullable<ServiceRead['emerging']> {
  const d = rec(data)
  return { emerging: emergingList(d.emerging), disappeared: emergingList(d.disappeared), q }
}

/** A daily series, the last bucket scaled to a whole day when the window ends part-way through it. */
export interface DayPoint {
  day: string
  ts: number
  value: number
}

/**
 * Daily buckets as reads: a last bucket the window cuts short is scaled up to a day (counts only), and left out when it
 * covers less than a quarter of one, so a probe taken just after midnight reads the two days before it.
 */
export function dailyReads(points: readonly DayPoint[], toMs: number, scale: boolean): DayPoint[] {
  const out: DayPoint[] = []
  for (const point of [...points].sort((a, b) => a.ts - b.ts)) {
    const covered = Math.min(1, (toMs - point.ts) / DAY_MS)
    if (covered <= 0) continue
    if (covered < MIN_DAY_COVERAGE) continue
    out.push(covered < 1 && scale ? { ...point, value: point.value / covered } : point)
  }
  return out
}

/** The last two reads both over twice the mean of the (up to seven) reads before them, and over a floor of rows a day. */
export function countStandsAbove(reads: readonly DayPoint[]): boolean {
  if (reads.length < 2) return false
  const last = reads.slice(-2)
  const baseline = mean(reads.slice(-9, -2).map((r) => r.value))
  return last.every((r) => r.value >= ABOVE_MIN_ROWS && r.value > ABOVE_FACTOR * baseline)
}

/** The first read that stands above the (up to seven) reads before it, at or after `fromMs`: the day a pattern rose. */
function onsetOf(reads: readonly DayPoint[], fromMs: number): string | null {
  for (let i = 1; i < reads.length; i++) {
    const read = reads[i]!
    if (read.ts < startOfDay(fromMs)) continue
    const baseline = mean(reads.slice(Math.max(0, i - 7), i).map((r) => r.value))
    if (read.value >= ABOVE_MIN_ROWS && read.value > ABOVE_FACTOR * baseline) return read.day
  }
  return null
}

/** A span's p95 stands above when both of its last two days are 1.5 times and 50 ms over the mean of the days before them. */
export function p95StandsAbove(reads: readonly { value: number; spans: number }[]): boolean {
  const solid = reads.filter((r) => r.spans >= P95_MIN_SPANS)
  if (
    solid.length < 2 ||
    reads.length < 2 ||
    reads.at(-1)!.spans < P95_MIN_SPANS ||
    reads.at(-2)!.spans < P95_MIN_SPANS
  )
    return false
  const baseline = mean(solid.slice(-9, -2).map((r) => r.value))
  return solid.slice(-2).every((r) => r.value > P95_FACTOR * baseline && r.value - baseline >= P95_MIN_DELTA_MS)
}

type DailyP95 = { value: number; spans: number }

/**
 * The figures of a route past the bound, or null: its last `reads` days are all solid and each above `factor` times the
 * median of the up to `medianDays` solid days before them. Under `reads` + 3 solid days there is no claim.
 */
function boundFigures(reads: readonly DailyP95[], bound: Bound): { median: number; last: number[] } | null {
  const solid = reads.filter((r) => r.spans >= P95_MIN_SPANS)
  if (solid.length < bound.reads + BOUND_MIN_BASELINE_DAYS) return null
  if (reads.slice(-bound.reads).some((r) => r.spans < P95_MIN_SPANS)) return null
  const earlier = solid.slice(0, -bound.reads).slice(-bound.medianDays)
  // the guard above leaves at least three earlier solid days, so there is a median
  const before = median(earlier.map((r) => r.value))!
  const last = solid.slice(-bound.reads).map((r) => r.value)
  return last.every((value) => value > bound.factor * before) ? { median: before, last } : null
}

export const boundBreached = (reads: readonly DailyP95[], bound: Bound) => boundFigures(reads, bound) !== null

/** The complete UTC days of a read range, by their start: a percentile cannot be scaled, so a day the range ends part-way through is left out. */
function completeDays(range: { fromMs: number; toMs: number }): number[] {
  const days: number[] = []
  for (let ts = startOfDay(range.fromMs); ts + DAY_MS <= range.toMs; ts += DAY_MS) days.push(ts)
  return days
}

/** A route's solid days as one read per day of `days`: a day with no row (under 20 spans, or none) stands as zero spans. */
const seriesOf = (daily: SpanRead['daily'], days: readonly string[]): DailyP95[] => {
  const byDay = new Map(daily.map((d) => [d.day, d]))
  return days.map((d) => ({ value: byDay.get(d)?.p95Ms ?? 0, spans: byDay.get(d)?.spans ?? 0 }))
}

/** What a route's daily series claims: it stands above its baseline, and its figures past the bound (null without a claim). */
const judgeRoute = (series: readonly DailyP95[], bound: Bound | null) => ({
  standsAbove: p95StandsAbove(series),
  figures: bound ? boundFigures(series, bound) : null,
})

/**
 * The solid route-days of the span reads, as each route's daily series and the routes past the bound (none without one).
 * Only complete days count (see `completeDays`), and a day with no row stands as zero spans, so the last reads are the
 * range's last complete days, never older ones.
 */
function parseRouteDays(
  rows: readonly unknown[],
  range: { fromMs: number; toMs: number },
  bound: Bound | null,
): { spans: SpanRead[]; breached: BreachedRoute[] } {
  const days = completeDays(range).map(day)
  const byRoute = new Map(parseSpans(rows, '', range.toMs, Number.POSITIVE_INFINITY).map((r) => [r.span, r.daily]))
  const routes = [...byRoute].map(([span, daily]) => {
    const { standsAbove, figures } = judgeRoute(seriesOf(daily, days), bound)
    const read: SpanRead = { span, daily, standsAbove }
    return { read, figures }
  })
  const breached = routes
    .flatMap(({ read, figures }) => (figures ? [{ span: read.span, ...figures }] : []))
    .sort(byOvershoot)
    .slice(0, MAX_BREACHED_ROUTES)
  const spans = routes.map((r) => r.read).sort((a, b) => Number(b.standsAbove) - Number(a.standsAbove))
  return { spans: spans.slice(0, MAX_SPAN_ROWS), breached }
}

/** The routes furthest past the bound first. */
const byOvershoot = (a: BreachedRoute, b: BreachedRoute) =>
  Math.max(...b.last) / b.median - Math.max(...a.last) / a.median

/** The patterns of an `clickstack_event_patterns` answer with daily trends, as reads against the window. */
function parsePatterns(data: unknown, q: string, window: { fromMs: number; toMs: number }): PatternRead[] | string {
  const d = rec(data)
  const interval = str(rec(rec(d.summary).trend).bucketInterval)
  if (interval && interval !== '1 day') return `the pattern trend is not daily (${interval})`
  const windowStart = startOfDay(window.fromMs)
  const windowDays = Math.max(1, Math.ceil((window.toMs - window.fromMs) / DAY_MS))
  return list(d.patterns)
    .slice(0, MAX_PATTERNS)
    .map((entry) => {
      const p = rec(entry)
      const points = list(p.trend).flatMap((t): DayPoint[] => {
        const ts = Date.parse(str(rec(t).ts))
        const count = num(rec(t).count)
        return Number.isNaN(ts) || count === null ? [] : [{ day: day(ts), ts, value: count }]
      })
      const reads = dailyReads(points, window.toMs, true)
      const inWindow = reads.filter((r) => r.ts >= windowStart)
      const before = reads.filter((r) => r.ts < windowStart && r.ts >= windowStart - windowDays * DAY_MS)
      return {
        pattern: str(p.pattern).slice(0, 300),
        thisWindow: Math.round(inWindow.reduce((sum, r) => sum + r.value, 0)),
        previousWindow: Math.round(before.reduce((sum, r) => sum + r.value, 0)),
        daily: reads.map((r) => ({ day: r.day, count: Math.round(r.value) })),
        onsetDay: onsetOf(reads, window.fromMs),
        standsAbove: countStandsAbove(reads),
        commits: [],
        q,
      }
    })
}

/** The per-span, per-day p95 of the span reads' rows (a `quantile` and a `count` per span and day), complete days only. */
function parseSpans(data: unknown, q: string, toMs: number, keep = MAX_SPAN_ROWS): SpanRead[] {
  const bySpan = new Map<string, { ts: number; p95: number; spans: number }[]>()
  for (const row of rowsOf(data, ['data'])) {
    const r = rec(row)
    const ts = Date.parse(str(r.__hdx_time_bucket))
    const span = str(r.SpanName)
    const p95Key = Object.keys(r).find((k) => k.startsWith('quantile'))
    const countKey = Object.keys(r).find((k) => k.startsWith('count'))
    const p95 = p95Key ? num(r[p95Key]) : null
    if (Number.isNaN(ts) || !span || p95 === null) continue
    // a p95 of a day the range ends part-way through says nothing of a day: it is left out, never scaled
    if (toMs - ts < DAY_MS) continue
    const points = bySpan.get(span) ?? []
    points.push({ ts, p95, spans: countKey ? (num(r[countKey]) ?? 0) : P95_MIN_SPANS })
    bySpan.set(span, points)
  }
  return [...bySpan.entries()]
    .map(([span, points]) => {
      const sorted = points.sort((a, b) => a.ts - b.ts)
      return {
        span: span.slice(0, 200),
        daily: sorted.map((p) => ({ day: day(p.ts), p95Ms: round(p.p95), spans: p.spans })),
        standsAbove: p95StandsAbove(sorted.map((p) => ({ value: p.p95, spans: p.spans }))),
      }
    })
    .sort((a, b) => Number(b.standsAbove) - Number(a.standsAbove))
    .slice(0, keep)
}

/**
 * The `clickstack_table` answer of the route-time read: per route, the time of the assessed window, of the comparison
 * window and the calls. A route is faulty at ROUTE_MIN_CALLS calls, ROUTE_TIME_FACTOR times its earlier time (none before
 * counts) and ROUTE_TIME_SHARE of the service's time. null when a row has no readable time: the read says nothing.
 */
export function parseRouteTimes(data: unknown, q: string): NonNullable<ServiceRead['routeTime']> | null {
  const parsed: { route: string; thisMs: number; beforeMs: number; calls: number }[] = []
  for (const row of rowsOf(data, ['data'])) {
    const r = rec(row)
    const route = str(r.SpanName)
    const thisMs = num(r.thisMs)
    const beforeMs = num(r.beforeMs)
    const calls = num(r.calls)
    if (!route || thisMs === null || beforeMs === null || calls === null) return null
    parsed.push({ route: route.slice(0, 200), thisMs, beforeMs, calls })
  }
  const total = parsed.reduce((sum, r) => sum + r.thisMs, 0)
  const rows = parsed
    .map((r): RouteTimeRead => {
      const share = total > 0 ? r.thisMs / total : 0
      const factor = r.beforeMs > 0 ? r.thisMs / r.beforeMs : null
      return {
        ...r,
        thisMs: round(r.thisMs),
        beforeMs: round(r.beforeMs),
        share: round(share, 4),
        factor: factor === null ? null : round(factor),
        faulty: r.calls >= ROUTE_MIN_CALLS && r.thisMs >= ROUTE_TIME_FACTOR * r.beforeMs && share >= ROUTE_TIME_SHARE,
      }
    })
    .sort((a, b) => b.thisMs - a.thisMs)
    .slice(0, MAX_ROUTE_ROWS)
  return { rows, q }
}

/** `git log` output of `GIT_LOG_FORMAT --name-only`, within `MAX_GIT_LINES` lines (a commit line and a line per path). */
export function parseGitLog(output: string): { lines: number; truncated: boolean; commits: CommitRef[] } {
  const commits: CommitRef[] = []
  let lines = 0
  let truncated = false
  for (const record of output.split('\x1e')) {
    if (!record.trim()) continue
    const [head = '', ...rest] = record.split('\n')
    const [sha = '', at = '', subject = ''] = head.split('\x1f')
    if (!sha) continue
    if (lines >= MAX_GIT_LINES) {
      truncated = true
      break
    }
    const paths = rest.map((p) => p.trim()).filter(Boolean)
    const room = MAX_GIT_LINES - lines - 1
    if (paths.length > room) truncated = true
    commits.push({ sha, at, subject: subject.slice(0, 200), paths: paths.slice(0, room) })
    lines += 1 + Math.min(paths.length, room)
  }
  return { lines, truncated, commits }
}

/** Whether a name may stand inside a quoted filter. */
const isSafeName = (name: string) => SAFE_NAME.test(name)

/** A span name read from telemetry as a quoted SQL string: backslash and quote escaped. */
const sqlString = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
/** Whether a text holds no control character, so it may stand in a one-line filter. */
const isPlainText = (text: string) => [...text].every((c) => c.charCodeAt(0) >= 32)

const matchesService = (alert: Rec, service: string) => {
  const needle = service.toLowerCase()
  return [alert.name, alert.displayName, alert.message, alert.note, ...list(alert.tags)].some((field) =>
    str(field).toLowerCase().includes(needle),
  )
}

function alertRead(detail: unknown, q: string): AlertRead {
  const a = rec(detail)
  const history = list(a.history).map((h) => str(rec(h).state))
  // Entries into ALERT, not evaluations in it: a long outage is one fire.
  let fires = 0
  history.forEach((state, i) => {
    if (state === 'ALERT' && history[i + 1] !== 'ALERT') fires++
  })
  return {
    id: str(a.id),
    name: str(a.name).slice(0, 200),
    state: str(a.state),
    fires,
    evaluations: history.length,
    flapping: fires >= FLAPPING_FIRES,
    q,
  }
}

// ---- the gather ----------------------------------------------------------------------------------------------------------

export interface GatherDeps {
  hdx: HdxPort
  git: GitPort
  /** The checkout holds an upkeep plan for the product (default: none). */
  upkeep?: boolean
  /** The step's attempt (1-based): a later one numbers its queries apart from the earlier. */
  attempt?: number
  /** Called before every read: resets the step's idle timer. */
  onCall?: () => void
}

/** The SQL filter of the spans a service's traffic is from: the name is isSafeName-checked before it gets here. */
const serviceSpans = (service: string, from: SpanSource | TrafficFrom) =>
  `ServiceName = '${service}' AND ${from === 'root spans' ? ROOT_SPANS_FILTER : "SpanKind = 'Server'"}`

const lucene = (service: string, extra = '') => `ServiceName:"${service}"${extra}`

/**
 * Reads one product's telemetry for the request's window, and its code's history, into one bundle. Never throws on a
 * failed read: it is recorded (`queries`, `ok: false`) and the decision treats what it could not read as not quiet.
 * What it cannot start without (the sources, the service list) ends the bundle with `unavailable`.
 */
export async function gather(request: TelemetryReviewRequest, deps: GatherDeps): Promise<Bundle> {
  const reader = createReader(deps.hdx, deps.attempt ?? 1, deps.onCall)
  const fromMs = Date.parse(request.window.from)
  const toMs = Date.parse(request.window.to)
  const lenMs = toMs - fromMs
  const bundle: Bundle = {
    untrusted: UNTRUSTED,
    product: request.product,
    trigger: request.trigger,
    upkeep: deps.upkeep ?? false,
    window: { from: request.window.from, to: request.window.to },
    bound: request.bound ?? null,
    services: [],
    dropped: [],
    alerts: { listed: false, count: 0, note: null },
    git: { available: false, error: null, lines: 0, truncated: false, commits: [] },
    queries: [],
    unavailable: null,
  }
  const finish = (): Bundle => ({ ...bundle, queries: reader.records() })
  if (!(lenMs > 0)) {
    bundle.unavailable = 'the window ends before it starts'
    return finish()
  }

  // sources
  const sources = await reader.read('clickstack_list_sources', {}, ['sources'])
  const sourceList = list(rec(sources.data).sources).map(rec)
  const trace = str(sourceList.find((s) => s.kind === 'trace')?.id)
  const logs = str(sourceList.find((s) => s.kind === 'log')?.id)
  if (!sources.ok || !trace || !logs) {
    bundle.unavailable = 'the trace and log sources of ClickStack could not be read'
    return finish()
  }

  // services, with their health against last week (or the period before, for a window over a week)
  const windowDays = lenMs / DAY_MS
  const comparison = lenMs <= 7 * DAY_MS ? 'last_week' : 'previous_period'
  const wanted = request.services.filter(isSafeName)
  for (const name of request.services)
    if (!isSafeName(name)) bundle.dropped.push({ service: name.slice(0, 100), reason: 'unsafe name' })
  const namespace = isSafeName(request.product)
  const healthArgs: Record<string, unknown> = {
    sourceId: trace,
    startTime: request.window.from,
    endTime: request.window.to,
    comparison,
    topN: 40,
    topErrorsPerService: 5,
    where:
      wanted.length > 0
        ? EXCLUDED_SPANS_FILTER
        : `ResourceAttributes['service.namespace'] = '${request.product}' AND ${EXCLUDED_SPANS_FILTER}`,
    whereLanguage: 'sql',
    ...(wanted.length > 0 ? { services: wanted } : {}),
  }
  if (wanted.length === 0 && !namespace) {
    bundle.unavailable = 'the product name cannot be used as a service namespace'
    return finish()
  }
  const health = await reader.read('clickstack_service_health', healthArgs, ['services'])
  if (!health.ok) {
    bundle.unavailable = 'the service health of ClickStack could not be read'
    return finish()
  }
  // service_health counts server spans only: a service whose traffic is root spans (a worker, a socket server) is in none
  const rootHealth = await reader.read(
    'clickstack_service_health',
    { ...healthArgs, spanKind: 'all', where: `${ROOT_SPANS_FILTER} AND ${String(healthArgs.where)}` },
    ['services'],
  )
  if (!rootHealth.ok) {
    bundle.unavailable = 'the root spans of ClickStack could not be counted'
    return finish()
  }
  type Found = { name: string; health: Health; perDay: number; trafficFrom: TrafficFrom }
  const counted: Record<SpanSource, Map<string, number>> = { 'server spans': new Map(), 'root spans': new Map() }
  const found = new Map<string, Found>()
  const count = (data: unknown, q: string, trafficFrom: SpanSource) => {
    for (const service of parseHealth(data, q)) {
      const perDay = (service.health.current.requests ?? 0) / windowDays
      counted[trafficFrom].set(service.name, perDay)
      const prior = found.get(service.name)
      // the server count stands unless it is under the floor and the root spans are more
      if (!prior || (prior.perDay < MIN_REQUESTS_PER_DAY && perDay > prior.perDay))
        found.set(service.name, { ...service, perDay, trafficFrom })
    }
  }
  count(health.data, health.id, 'server spans')
  count(rootHealth.data, rootHealth.id, 'root spans')
  const kept: Found[] = []
  for (const service of found.values()) {
    const { perDay } = service
    const perDayBy = (from: SpanSource) => Math.round(counted[from].get(service.name) ?? 0)
    if (!isSafeName(service.name)) bundle.dropped.push({ service: service.name.slice(0, 100), reason: 'unsafe name' })
    else if (!bundle.upkeep && perDay < MIN_REQUESTS_PER_DAY)
      bundle.dropped.push({
        service: service.name,
        reason: `under ${MIN_REQUESTS_PER_DAY} requests a day (${perDayBy('server spans')}, root spans ${perDayBy('root spans')})`,
      })
    else kept.push(service)
  }

  // a service that sends logs only (a browser app) is in no span read: an upkeep product's are found through its logs
  if (bundle.upkeep) {
    const inLogs = await reader.read(
      'clickstack_table',
      {
        sourceId: logs,
        select: [{ aggFn: 'count', alias: 'count' }],
        where:
          wanted.length > 0
            ? `ServiceName IN (${wanted.map(sqlString).join(', ')})`
            : `ResourceAttributes['service.namespace'] = '${request.product}'`,
        whereLanguage: 'sql',
        groupBy: 'ServiceName',
        orderBy: 'count DESC',
        limit: 200,
        startTime: request.window.from,
        endTime: request.window.to,
      },
      ['data'],
    )
    if (!inLogs.ok) {
      bundle.unavailable = 'the services in the logs of ClickStack could not be read'
      return finish()
    }
    const only = rowsOf(inLogs.data, ['data'])
      .map((r) => str(rec(r).ServiceName))
      .filter((name) => name && !found.has(name))
    only.forEach((name, i) => {
      if (!isSafeName(name)) bundle.dropped.push({ service: name.slice(0, 100), reason: 'unsafe name' })
      else if (i >= MAX_LOG_SERVICES)
        bundle.dropped.push({ service: name, reason: `past the ${MAX_LOG_SERVICES} services read from the logs` })
      else kept.push({ name, health: noHealth(inLogs.id), perDay: 0, trafficFrom: 'logs' })
    })
  }

  // the alerts and saved searches the registry's read tools list, once
  const alertList = kept.length > 0 ? await reader.read('clickstack_get_alert', {}, ['alerts']) : null
  const alerts = alertList?.ok
    ? (Array.isArray(alertList.data) ? alertList.data : list(rec(alertList.data).alerts)).map(rec)
    : []
  bundle.alerts = alertList
    ? alertList.ok
      ? { listed: true, count: alerts.length, note: null }
      : { listed: false, count: 0, note: 'the alert list could not be read; no alert coverage is known' }
    : bundle.alerts
  const searchList =
    kept.length > 0 ? await reader.read('clickstack_get_saved_search', {}, ['searches', 'savedSearches']) : null
  const searches = searchList?.ok
    ? (Array.isArray(searchList.data) ? searchList.data : list(rec(searchList.data).savedSearches)).map(rec)
    : []

  // per service: patterns, emerging signals, anonymous rows, spans, alerts
  const lookbackDays = Math.min(30, Math.max(8, Math.ceil(2 * windowDays)))
  const lookbackStart = new Date(startOfDay(toMs - lookbackDays * DAY_MS)).toISOString()
  const rowsAt = (service: string, severity: string) => lucene(service, ` AND ${severity}`)
  /**
   * The per-route, per-day p95 of a service, for a probe and for the plan's bound: only solid route-days, under short column
   * names, a week a call, so ClickStack does not trim it. A failed or trimmed week leaves the service's `spans` and `bound`
   * null.
   */
  async function readRouteDays(read: ServiceRead, bound: Bound | null) {
    const days = bound ? Math.max(lookbackDays, bound.medianDays + bound.reads + 2) : lookbackDays
    const firstMs = startOfDay(toMs - days * DAY_MS)
    const rows: unknown[] = []
    const ids: string[] = []
    for (let from = firstMs; from < toMs; from += SPAN_CHUNK_DAYS * DAY_MS) {
      const next = from + SPAN_CHUNK_DAYS * DAY_MS
      const answer = await reader.read(
        'clickstack_table',
        {
          sourceId: trace,
          select: [
            { aggFn: 'quantile', level: '0.95', valueExpression: 'round(Duration / 1e6, 2)', alias: 'quantile' },
            { aggFn: 'count', alias: 'count' },
          ],
          where: `${serviceSpans(read.name, read.trafficFrom)} AND ${EXCLUDED_SPANS_FILTER}`,
          whereLanguage: 'sql',
          groupBy: 'SpanName, toDate(Timestamp) AS __hdx_time_bucket',
          having: `count >= ${P95_MIN_SPANS}`,
          limit: 10_000,
          startTime: new Date(from).toISOString(),
          endTime: next < toMs ? new Date(next - 1).toISOString() : request.window.to,
        },
        ['data'],
      )
      if (!answer.ok) return
      rows.push(...rowsOf(answer.data, ['data']))
      ids.push(answer.id)
    }
    const parsed = parseRouteDays(rows, { fromMs: firstMs, toMs }, bound)
    const { spans, breached } = await withoutSlowSessions(read, parsed, bound, firstMs, ids)
    const q = ids.join(', ')
    read.spans = { rows: spans, q, filter: routeSpans(read) }
    if (bound) read.bound = { breached, q }
  }
  const routeSpans = (read: ServiceRead) => `${serviceSpans(read.name, read.trafficFrom)} AND ${EXCLUDED_SPANS_FILTER}`
  /** The ids of the sessions holding a route's slowest spans between two instants, or null when they cannot be read or named safely. */
  async function slowestSessions(base: string, span: string, range: { fromMs: number; toMs: number }, ids: string[]) {
    const answer = await reader.read(
      'clickstack_table',
      {
        sourceId: trace,
        select: [{ aggFn: 'max', valueExpression: 'round(Duration / 1e6, 2)', alias: 'slowest' }],
        where: `${base} AND SpanName = ${sqlString(span)} AND ${SESSION} != ''`,
        whereLanguage: 'sql',
        groupBy: `${SESSION} AS session`,
        orderBy: 'slowest DESC',
        limit: SLOW_SESSIONS,
        startTime: new Date(range.fromMs).toISOString(),
        endTime: new Date(range.toMs - 1).toISOString(),
      },
      ['data'],
    )
    if (!answer.ok) return null
    ids.push(answer.id)
    const sessions = rowsOf(answer.data, ['data']).map((r) => str(rec(r).session))
    return sessions.every((s) => s.length > 0 && s.length <= 200 && isPlainText(s)) ? sessions : null
  }
  /**
   * A latency claim (a route that stands above its baseline, or is past the bound) must survive taking out the two sessions
   * that hold the route's slowest spans on the claim's days: a p95 two sessions moved is those sessions, not the route.
   * Each flagged route is read again without them; a claim that falls is dropped (the route keeps its `sessionCheck`, so the
   * agent sees what was removed). A route with no named session (server spans carry none), or a re-read that fails, keeps
   * its claim as read.
   */
  async function withoutSlowSessions(
    read: ServiceRead,
    parsed: ReturnType<typeof parseRouteDays>,
    bound: Bound | null,
    firstMs: number,
    ids: string[],
  ) {
    const starts = completeDays({ fromMs: firstMs, toMs })
    const names = starts.map(day)
    const claimFrom = starts.at(-Math.max(2, bound?.reads ?? 0))
    const flagged = [
      ...new Set([
        ...parsed.breached.map((b) => b.span),
        ...parsed.spans.filter((s) => s.standsAbove).map((s) => s.span),
      ]),
    ].slice(0, MAX_SESSION_CHECKS)
    if (claimFrom === undefined || flagged.length === 0) return parsed
    const base = routeSpans(read)
    const checks = new Map<string, SessionCheck | 'unread'>()
    const verdicts = new Map<string, ReturnType<typeof judgeRoute>>()
    for (const span of flagged) {
      const slow = isPlainText(span)
        ? await slowestSessions(base, span, { fromMs: claimFrom, toMs: starts.at(-1)! + DAY_MS }, ids)
        : null
      if (!slow) {
        checks.set(span, 'unread')
        continue
      }
      if (slow.length === 0) continue
      const answer = await reader.read(
        'clickstack_table',
        {
          sourceId: trace,
          select: [
            { aggFn: 'quantile', level: '0.95', valueExpression: 'round(Duration / 1e6, 2)', alias: 'quantile' },
            { aggFn: 'count', alias: 'count' },
          ],
          where: `${base} AND SpanName = ${sqlString(span)} AND ${SESSION} NOT IN (${slow.map(sqlString).join(', ')})`,
          whereLanguage: 'sql',
          groupBy: 'SpanName, toDate(Timestamp) AS __hdx_time_bucket',
          having: `count >= ${P95_MIN_SPANS}`,
          limit: 10_000,
          startTime: new Date(firstMs).toISOString(),
          endTime: new Date(starts.at(-1)! + DAY_MS - 1).toISOString(),
        },
        ['data'],
      )
      if (!answer.ok) {
        checks.set(span, 'unread')
        continue
      }
      ids.push(answer.id)
      const daily = parseSpans(rowsOf(answer.data, ['data']), '', toMs, Number.POSITIVE_INFINITY).find(
        (r) => r.span === span,
      )?.daily
      const verdict = judgeRoute(seriesOf(daily ?? [], names), bound)
      verdicts.set(span, verdict)
      const was = parsed.spans.find((s) => s.span === span)
      const held =
        (!was?.standsAbove || verdict.standsAbove) &&
        (!parsed.breached.some((b) => b.span === span) || verdict.figures !== null)
      checks.set(span, { without: slow.length, daily: daily ?? [], held })
    }
    const spans = parsed.spans
      .map((s): SpanRead => {
        const sessionCheck = checks.get(s.span)
        if (!sessionCheck) return s
        return { ...s, standsAbove: s.standsAbove && (verdicts.get(s.span)?.standsAbove ?? true), sessionCheck }
      })
      .sort((a, b) => Number(b.standsAbove) - Number(a.standsAbove))
    const breached = parsed.breached
      .flatMap((b) => {
        const verdict = verdicts.get(b.span)
        if (!verdict) return [b]
        return verdict.figures ? [{ span: b.span, ...verdict.figures }] : []
      })
      .sort(byOvershoot)
    return { spans, breached }
  }
  for (const { name, health: h, perDay, trafficFrom } of kept) {
    const read: ServiceRead = {
      name,
      trafficFrom,
      requestsPerDay: Math.round(perDay),
      health: h,
      emerging: null,
      patterns: null,
      anonymous: null,
      spans: null,
      routeTime: null,
      bound: null,
      alerts: [],
      alertsUnread: 0,
      savedSearches: [],
    }
    const patternRows = rowsAt(name, trafficFrom === 'logs' ? ERROR_AND_WARNING_ROWS : ERROR_ROWS)
    const emerging = await reader.read(
      'clickstack_emerging_signals',
      {
        sourceId: logs,
        where: patternRows,
        whereLanguage: 'lucene',
        currentStartTime: request.window.from,
        currentEndTime: request.window.to,
        baselineStartTime: new Date(fromMs - 7 * DAY_MS).toISOString(),
        baselineEndTime: request.window.from,
        topN: 5,
        sampleSize: 1000,
      },
      ['emerging'],
    )
    if (emerging.ok) read.emerging = parseEmerging(emerging.data, emerging.id)

    const patterns = await reader.read(
      'clickstack_event_patterns',
      {
        sourceId: logs,
        where: patternRows,
        whereLanguage: 'lucene',
        startTime: lookbackStart,
        endTime: request.window.to,
        topN: MAX_PATTERNS,
        sampleSize: 2000,
        trendBuckets: lookbackDays + 1,
      },
      ['patterns'],
    )
    if (patterns.ok) {
      const rows = parsePatterns(patterns.data, patterns.id, { fromMs, toMs })
      if (typeof rows === 'string') reader.records().find((r) => r.id === patterns.id)!.error = rows
      else read.patterns = { rows, q: patterns.id }
    }

    const anonymous = await reader.read(
      'clickstack_table',
      {
        sourceId: logs,
        select: [{ aggFn: 'count' }, { aggFn: 'sum', valueExpression: "if(LogAttributes['event.name'] = '', 1, 0)" }],
        where: rowsAt(name, ERROR_ROWS),
        whereLanguage: 'lucene',
        startTime: request.window.from,
        endTime: request.window.to,
      },
      ['data'],
    )
    if (anonymous.ok) {
      const row = rec(rowsOf(anonymous.data, ['data'])[0])
      const values = Object.values(row)
      const errorRows = num(values[0])
      const withoutEvent = num(values[1])
      if (errorRows !== null && withoutEvent !== null)
        read.anonymous = {
          errorRows,
          withoutEvent,
          share: errorRows === 0 ? 0 : round(withoutEvent / errorRows, 4),
          q: anonymous.id,
        }
    }

    if (request.trigger === 'weekly' && trafficFrom !== 'logs') {
      const inWindow = (from: number, to: number) =>
        `Timestamp >= parseDateTime64BestEffort('${new Date(from).toISOString()}') AND Timestamp < parseDateTime64BestEffort('${new Date(to).toISOString()}')`
      const before = comparison === 'last_week' ? [fromMs - 7 * DAY_MS, toMs - 7 * DAY_MS] : [fromMs - lenMs, fromMs]
      const routes = await reader.read(
        'clickstack_table',
        {
          sourceId: trace,
          select: [
            {
              aggFn: 'sum',
              valueExpression: 'Duration / 1e6',
              alias: 'thisMs',
              where: inWindow(fromMs, toMs),
              whereLanguage: 'sql',
            },
            {
              aggFn: 'sum',
              valueExpression: 'Duration / 1e6',
              alias: 'beforeMs',
              where: inWindow(before[0]!, before[1]!),
              whereLanguage: 'sql',
            },
            { aggFn: 'count', alias: 'calls', where: inWindow(fromMs, toMs), whereLanguage: 'sql' },
          ],
          where: `${serviceSpans(name, trafficFrom)} AND ${EXCLUDED_SPANS_FILTER}`,
          whereLanguage: 'sql',
          groupBy: 'SpanName',
          orderBy: 'thisMs DESC',
          limit: 200,
          startTime: new Date(before[0]!).toISOString(),
          endTime: request.window.to,
        },
        ['data'],
      )
      if (routes.ok) read.routeTime = parseRouteTimes(routes.data, routes.id)
    }

    if (trafficFrom !== 'logs' && (request.trigger === 'probe' || request.bound))
      await readRouteDays(read, request.bound ?? null)

    // the alerts whose texts name the service: their history is the fires and the noise
    if (alertList?.ok) {
      const covering = alerts.filter((a) => matchesService(a, name))
      read.alertsUnread = Math.max(0, covering.length - MAX_ALERTS_PER_SERVICE)
      for (const alert of covering.slice(0, MAX_ALERTS_PER_SERVICE)) {
        const detail = await reader.read('clickstack_get_alert', { id: str(alert.id) }, ['history'])
        // An answer with no history array is no read of the history.
        if (detail.ok && Array.isArray(rec(detail.data).history)) read.alerts.push(alertRead(detail.data, detail.id))
        else read.alertsUnread++
      }
    }
    read.savedSearches = searches
      .filter((s) => matchesService(s, name))
      .slice(0, 10)
      .map((s) => ({ id: str(s.id), name: str(s.name).slice(0, 200) }))
    bundle.services.push(read)
  }

  // the code: what changed since the window began
  const git = await deps.git({
    cwd: request.cwd,
    ref: request.ref,
    since: request.window.from,
    until: request.window.to,
  })
  if (git.ok) bundle.git = { available: true, error: null, ...parseGitLog(git.output) }
  else bundle.git = { available: false, error: git.error.slice(0, 200), lines: 0, truncated: false, commits: [] }
  for (const service of bundle.services) {
    for (const pattern of service.patterns?.rows ?? []) {
      if (pattern.onsetDay)
        pattern.commits = bundle.git.commits.filter((c) => day(Date.parse(c.at)) === pattern.onsetDay)
    }
  }
  return finish()
}

// ---- the quiet exit ------------------------------------------------------------------------------------------------------

export type Decision = { quiet: true; reason: string } | { quiet: false; reason: string }

/** A service under the request floor, or with no spans at all: only an upkeep product keeps one. */
const isSmall = (service: ServiceRead) => service.requestsPerDay < MIN_REQUESTS_PER_DAY

/** A log pattern with rows in the window and none on any day of the lookback before it. */
const isNewPattern = (pattern: PatternRead, windowFrom: string) => {
  const first = windowFrom.slice(0, 10)
  return pattern.thisWindow > 0 && pattern.daily.every((d) => d.day >= first || d.count === 0)
}

/**
 * Whether anything is worth a session, from the bundle alone. Quiet only when it can be shown: a read that failed leaves
 * the run not quiet. A probe is quiet when no service has an error pattern or a span whose last two daily reads both stand
 * above the seven days before, and no service's span read came back empty; a route
 * past the request's bound is not quiet for either trigger, nor is a bound read that failed; a weekly run when no service has a fault flag,
 * no covering alert fired within its recorded history (ClickStack keeps about the last 20 evaluations) or is unread, and no
 * service's error rows are anonymous at 10 % or more, every service has a route-time read, and no route is faulty (see
 * `parseRouteTimes`).
 */
export function decide(bundle: Bundle): Decision {
  if (bundle.unavailable) return { quiet: false, reason: bundle.unavailable }
  if (bundle.services.length === 0) return { quiet: true, reason: 'no traffic' }
  const names = bundle.services.map((s) => s.name)
  if (bundle.bound) {
    const { factor, medianDays, reads } = bundle.bound
    for (const service of bundle.services) {
      const route = service.bound?.breached[0]
      if (route)
        return {
          quiet: false,
          reason: `${service.name} route ${route.span} above ${factor} times its ${medianDays}-day median for ${reads} daily reads`,
        }
    }
    const unbounded = bundle.services.filter((s) => s.trafficFrom !== 'logs' && !s.bound).map((s) => s.name)
    if (unbounded.length > 0)
      return { quiet: false, reason: `the bound reads of ${unbounded.join(', ')} could not be read` }
  }
  // A few users make no rate, flag or two days of rows: on a small service one new error or warning is the signal.
  const small = bundle.services.filter(isSmall)
  const blindSmall = small.filter((s) => !s.patterns).map((s) => s.name)
  if (blindSmall.length > 0)
    return { quiet: false, reason: `the log patterns of ${blindSmall.join(', ')} could not be read` }
  const fresh = small.filter((s) => s.patterns!.rows.some((p) => isNewPattern(p, bundle.window.from)))
  if (fresh.length > 0)
    return { quiet: false, reason: `${fresh.map((s) => s.name).join(', ')} log a new error or warning pattern` }
  if (bundle.trigger === 'probe') {
    // A service over the traffic floor has spans of its `trafficFrom`: no route-day of 20 or more read back means the read
    // is wrong, or its traffic is spread too thin to judge. Neither shows the service is flat.
    const unread = bundle.services
      .filter(
        (s) => !s.patterns || (s.trafficFrom !== 'logs' && (!s.spans || (!isSmall(s) && s.spans.rows.length === 0))),
      )
      .map((s) => s.name)
    if (unread.length > 0) return { quiet: false, reason: `the probe reads of ${unread.join(', ')} are incomplete` }
    const above = bundle.services.filter(
      (s) => s.patterns!.rows.some((p) => p.standsAbove) || (s.spans?.rows.some((p) => p.standsAbove) ?? false),
    )
    if (above.length > 0)
      return { quiet: false, reason: `${above.map((s) => s.name).join(', ')} stand above the baseline` }
    return {
      quiet: true,
      reason: `no error pattern or span p95 of ${names.join(', ')} stands above its baseline on both of the last two days`,
    }
  }
  if (!bundle.alerts.listed) return { quiet: false, reason: 'the alerts could not be read' }
  const flagged = bundle.services.filter((s) => faultFlags(s.health.flags).length > 0)
  if (flagged.length > 0)
    return { quiet: false, reason: `${flagged.map((s) => s.name).join(', ')} carry a health flag` }
  const blind = bundle.services.filter((s) => s.alertsUnread > 0).map((s) => s.name)
  if (blind.length > 0) return { quiet: false, reason: `covering alerts of ${blind.join(', ')} could not be read` }
  const fired = bundle.services.filter((s) => s.alerts.some((a) => a.fires > 0 || a.state === 'ALERT'))
  if (fired.length > 0) return { quiet: false, reason: `an alert of ${fired.map((s) => s.name).join(', ')} fired` }
  const unread = bundle.services.filter((s) => !s.anonymous).map((s) => s.name)
  if (unread.length > 0) return { quiet: false, reason: `the error rows of ${unread.join(', ')} could not be counted` }
  const anonymous = bundle.services.filter((s) => s.anonymous!.share >= ANONYMOUS_SHARE_LIMIT)
  if (anonymous.length > 0)
    return { quiet: false, reason: `${anonymous.map((s) => s.name).join(', ')} have anonymous error rows` }
  const traced = bundle.services.filter((s) => s.trafficFrom !== 'logs')
  const noRouteTime = traced.filter((s) => !s.routeTime).map((s) => s.name)
  if (noRouteTime.length > 0)
    return { quiet: false, reason: `the route time reads of ${noRouteTime.join(', ')} could not be read` }
  const slow = traced.flatMap((s) =>
    s
      .routeTime!.rows.filter((r) => r.faulty)
      .map((r) => {
        const rose = r.factor === null ? 'is new' : `took ${r.factor}x its time`
        return `${s.name} ${r.route} ${rose} and holds ${round(r.share * 100, 1)}% of the service's time`
      }),
  )
  if (slow.length > 0) return { quiet: false, reason: slow.join('; ') }
  return { quiet: true, reason: `no flag, alert fire, anonymous error rows or route time fault in ${names.join(', ')}` }
}
