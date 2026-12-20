import { nextMonthStart } from '../spend-limit.ts'
import { cycleOf } from './cycle.ts'
import type { RegistryPool } from './registry.ts'

/** USD the gateway itself recorded for a pool since an instant (the server's ledger implements it). */
export interface MeterSource {
  spentSince(pool: string, since: Date): number
}

export type PickReason =
  | 'bound'
  | 'soonest-expiry'
  | 'forced'
  | 'claude-code'
  | 'no-pool'
  | 'drained-retry'
  | 'eval-reserve'
  | 'eval-forced'
  | 'eval-claude-code'

export type Pick =
  /** `cycleStart` (ISO) is handed back to `drained` / `reconcile`, so a result from before a rollover is ignored. */
  | { kind: 'pool'; pool: string; reason: 'bound' | 'soonest-expiry'; cycleStart: string }
  /** The IU passthrough (`iu-api`). */
  | { kind: 'iu'; reason: 'forced' | 'claude-code' | 'no-pool' | 'drained-retry' }
  /** The caller sent `x-agw-fallback: none`: the server answers 402 with the balance marker. */
  | { kind: 'refuse'; reason: 'no-pool' | 'claude-code' | 'drained-retry' }
  /**
   * An `eval` request never reaches IU: no pool above its reserve, `x-agw-upstream: iu`, or a Claude-Code-shaped request
   * (which could only go there). The server answers 403, never a 402; the reason says which.
   */
  | { kind: 'refuse'; reason: 'eval-reserve' | 'eval-forced' | 'eval-claude-code' }

export interface PickInput {
  /** The door-token caller; bindings are namespaced by it. */
  caller: string
  session: string | null
  /** The caller asked for IU: it beats a bound session and `fallbackNone`, whose refusal guards against an IU it did not want. */
  forceIu: boolean
  claudeCodeShaped: boolean
  fallbackNone: boolean
  /**
   * The request is an eval (`x-agw-purpose: eval`, normalised by the proxy). It draws only on credit above a pool's
   * production reserve and is never sent to IU (§Credit pacing). Absent or false: picks as before.
   */
  evalOnly?: boolean
  /** Pools that already refused this request. */
  exclude?: string[]
}

/** A pool's runway and eval reserve at an instant (§Credit pacing); the same figures feed `pick` and `status`. */
export interface Pacing {
  /** Credit still spendable: `max(0, creditUsd − meterUsd − headroomUsd)`; 0 for an unusable pool. */
  creditLeftUsd: number
  /** Fractional days to `cycleEnd`; null on an unknown cycle. */
  daysLeft: number | null
  /** `creditLeftUsd / daysLeft`; null when `daysLeft` is null or 0. */
  runwayUsdPerDay: number | null
  /** What production keeps: the registry's `evalReserveUsd`, else `creditUsd × daysLeft / cycleLengthDays`, else (unknown cycle) `creditUsd`. */
  evalReserveUsd: number
  /** `max(0, creditLeftUsd − evalReserveUsd)`; 0 for a pool that is not `eligible` (unusable, drained, meter error, spent). */
  evalAvailableUsd: number
  /** `eligible` and `evalAvailableUsd > 0`: an `eval` request may use this pool. */
  evalEligible: boolean
}

export interface PoolStatus extends Pacing {
  id: string
  enabled: boolean
  keyResolved: boolean
  disabledReason?: string
  /** ISO instant of the previous credit expiry (00:00 UTC on `cycleDay`); for an unknown expiry, `now − 31 d`. */
  cycleStart: string
  /** ISO instant the current credit expires (the next `cycleDay`); null when the expiry day is unknown. */
  cycleEnd: string | null
  creditUsd: number
  meterUsd: number
  drainedUntil: string | null
  /** ISO instant the organization's monthly spend limit resets (00:00 UTC on the first), while a refusal keeps the pool out; else null. */
  spendLimitedUntil: string | null
  /** Why the pool is out of the pick, the first that applies; null while it is eligible. */
  outReason: 'disabled' | 'meter-error' | 'balance-refused' | 'spend-limit' | 'credit-spent' | null
  eligible: boolean
  /** A refusal took the pool out and it has served no request since: it may be picked again, but is not known to work. */
  unproven: boolean
  /** `charge` calls ignored for a negative or non-finite amount, since start. */
  unpricedCharges: number
  /** The last ledger read failed (message); the pool is ineligible until a read succeeds. */
  meterError?: string
}

export interface Pools {
  pick(input: PickInput): Pick
  /**
   * Records where a request was served; the only writer of bindings. `pool` is a pool id, or null for the IU
   * passthrough (`iu-api`), which clears the session's binding. An unknown pool id is ignored and counted. It also
   * clears the pool's `unproven`, unless a refusal's mark still holds (a request sent before that refusal).
   */
  served(caller: string, session: string | null, pool: string | null): void
  /**
   * Adds a served response's cost to the pool's running meter. `rowAt` is when the server wrote the response's ledger
   * row; a row written before the meter's last ledger read is already counted and is not added again. Never throws: a
   * negative or non-finite amount counts in `unpricedCharges`, an unknown pool in `unknownPoolCalls`; an invalid
   * `rowAt` counts as now; a failing ledger read sets the pool's `meterError` instead of throwing.
   */
  charge(pool: string, usd: number, rowAt: Date): void
  /**
   * A balance refusal on a non-Claude-Code request: the pool is ineligible for 1 h, never past its credit's expiry. A
   * Claude Code request `isClaudeCodeShaped` misses draws the same 400 from a funded org, so the mark must not take such
   * a pool out for a month; a really drained pool costs one refused request an hour, retried elsewhere. Ignored when
   * `cycleStart` (from the `Pick`) is not the pool's current cycle.
   */
  drained(pool: string, cycleStart: string): void
  /**
   * A spend-limit refusal (`isSpendLimitFailure`) on a non-Claude-Code request: the pool is ineligible until 00:00 UTC on
   * the first of the next month, when the organization's limit resets. Unlike `drained` it is not capped at the credit's
   * expiry and not tied to a cycle: the limit outlives the credit's rollover. The mark is held in memory; a restart re-learns it at
   * the cost of one refused request.
   */
  spendLimited(pool: string): void
  /**
   * Sets the reconciled floor of the pool's meter (Wave 4). Ignored when `cycleStart` is not the pool's current cycle.
   * On a known cycle the floor only ever rises: an `usd` not above the current effective floor (floor + charges since)
   * is ignored, since the cost report lags and a dip must never lower the meter. On an unknown (rolling) cycle it
   * replaces the floor, lower allowed. Throws on a negative or non-finite amount (off the request path).
   */
  reconcile(pool: string, usd: number, cycleStart: string): void
  status(): PoolStatus[]
  /** `served` / `charge` / `drained` / `spendLimited` / `reconcile` calls ignored for a pool id not in the registry, since start. */
  unknownPoolCalls(): number
}

/** Where `unproven` outlives the process: a restart must not show a refused pool as working again. */
export interface ProofStore {
  unprovenPools(): readonly string[]
  saveUnproven(pool: string, unproven: boolean): void
}

export interface PoolsOptions {
  registry: RegistryPool[]
  /** Absent: `unproven` is held in memory only. */
  proofs?: ProofStore
  /** Resolved API keys by pool id; `undefined` = the ref did not resolve. */
  keys: ReadonlyMap<string, string | undefined>
  meter: MeterSource
  now?: () => Date
  bindingTtlMs?: number
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const DEFAULT_BINDING_TTL_MS = HOUR_MS
/** How often expired bindings are swept; a lookup checks expiry itself, so the sweep only bounds memory. */
const SWEEP_INTERVAL_MS = MINUTE_MS
/** How often an unknown (rolling) cycle re-reads its meter from the source, since the window moves. */
const ROLLING_RESYNC_MS = MINUTE_MS
/** How long a drain mark holds, on every cycle kind; the credit's expiry ends it sooner. */
const DRAIN_MS = HOUR_MS
/** How often a failed ledger read is retried. */
const LEDGER_RETRY_MS = MINUTE_MS

/**
 * The meter of one pool for the current cycle: `max(base + charges, floor + chargesSinceFloor)`.
 *
 * - `base` is the ledger (`MeterSource`) read at `sourcedAtMs`. A known cycle reads it once at creation and again on
 *   rollover; an unknown cycle (rolling `now − 31 d`) re-reads it at most once a minute, lazily, and `charges` restart
 *   from zero. A charge whose ledger row was written before `sourcedAtMs` is in `base` already and is not added.
 * - `floor` is the last reconciled figure. On a known cycle `reconcile` only raises it; on an unknown cycle it replaces
 *   it. Charges whose row was written at or after `floorAtMs` add to it. A known cycle drops the floor on rollover; an
 *   unknown cycle keeps it until a reconcile replaces it (a stale floor over-counts, the safe side).
 * - A failed ledger read leaves the meter untouched and sets the pool's `meterError` (ineligible); the read is retried
 *   at most once a minute and a success clears it.
 *
 * Server contract for `reconcile`: reconciled = cost report over the complete UTC days of the cycle + the ledger's
 * spend since the start of today, computed and passed to `reconcile` in the same synchronous tick, so no charge falls
 * between the snapshot and the call.
 */
interface Meter {
  cycleStartMs: number
  base: number
  sourcedAtMs: number
  charges: number
  floor: number | null
  floorAtMs: number
  chargesSinceFloor: number
}

interface PoolState {
  pool: RegistryPool
  usable: boolean
  keyResolved: boolean
  meter: Meter
  drainedUntilMs: number | null
  spendLimitedUntilMs: number | null
  unproven: boolean
  unpricedCharges: number
  meterError: string | null
  lastReadAttemptMs: number
}

interface Binding {
  pool: string
  expiresAtMs: number
}

const meterUsd = (meter: Meter): number =>
  Math.max(meter.base + meter.charges, meter.floor === null ? 0 : meter.floor + meter.chargesSinceFloor)

function compareExpiry(a: Date | null, b: Date | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
  return a.getTime() - b.getTime()
}

const bindingKey = (caller: string, session: string): string => JSON.stringify([caller, session])

function disabledReason(state: PoolState): string | undefined {
  if (!state.pool.enabled) return 'disabled in the registry'
  if (!state.keyResolved) return `api key ref did not resolve: ${state.pool.apiKeyRef}`
  return undefined
}

export function createPools(opts: PoolsOptions): Pools {
  const now = opts.now ?? (() => new Date())
  const ttlMs = opts.bindingTtlMs ?? DEFAULT_BINDING_TTL_MS
  const bindings = new Map<string, Binding>()
  let lastSweepMs = Number.NEGATIVE_INFINITY
  let unknownPoolCalls = 0

  const emptyMeter = (startMs: number, base: number, atMs: number): Meter => ({
    cycleStartMs: startMs,
    base,
    sourcedAtMs: atMs,
    charges: 0,
    floor: null,
    floorAtMs: 0,
    chargesSinceFloor: 0,
  })

  /** A ledger read that never throws. */
  const readLedger = (pool: string, since: Date): { usd: number } | { error: string } => {
    try {
      const usd = opts.meter.spentSince(pool, since)
      return Number.isFinite(usd) ? { usd } : { error: 'ledger returned a non-finite amount' }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** The stored refusals; none when the read fails, since a start must not depend on it. */
  const readUnproven = (): ReadonlySet<string> => {
    try {
      return new Set(opts.proofs?.unprovenPools())
    } catch {
      return new Set()
    }
  }

  const setUnproven = (state: PoolState, unproven: boolean): void => {
    // A refusal saves again even when memory has it: the insert is idempotent and an earlier one may have failed.
    if (!unproven && !state.unproven) return
    state.unproven = unproven
    try {
      opts.proofs?.saveUnproven(state.pool.id, unproven)
    } catch {
      // The request path never throws; /health degrades only while ledger writes keep failing. A lost delete leaves the
      // pool unproven after a restart until it serves: the safe side.
    }
  }

  const states = new Map<string, PoolState>()
  const unprovenAtStart = readUnproven()
  const created = now()
  for (const pool of opts.registry) {
    if (states.has(pool.id)) throw new Error(`pools: duplicate pool id "${pool.id}"`)
    const key = opts.keys.get(pool.id)
    const keyResolved = key !== undefined && key !== ''
    const usable = pool.enabled && keyResolved
    const start = cycleOf(pool.cycleDay, created).start
    // Unusable pools are never synced and never read: a zero meter.
    const read = usable ? readLedger(pool.id, start) : { usd: 0 }
    states.set(pool.id, {
      pool,
      usable,
      keyResolved,
      meter: emptyMeter(start.getTime(), 'usd' in read ? read.usd : 0, created.getTime()),
      drainedUntilMs: null,
      spendLimitedUntilMs: null,
      unproven: unprovenAtStart.has(pool.id),
      unpricedCharges: 0,
      meterError: 'error' in read ? read.error : null,
      lastReadAttemptMs: created.getTime(),
    })
  }

  /** The pool's state, or undefined (counted) for an id not in the registry. */
  const lookup = (pool: string): PoolState | undefined => {
    const state = states.get(pool)
    if (state === undefined) unknownPoolCalls++
    return state
  }

  /** Brings a pool's meter and drain mark up to `at`: rollover, rolling re-read, floor and drain expiry. */
  const sync = (state: PoolState, at: Date): { start: Date; end: Date | null } => {
    const cycle = cycleOf(state.pool.cycleDay, at)
    const atMs = at.getTime()
    const meter = state.meter
    const rolledOver = state.pool.cycleDay !== null && cycle.start.getTime() !== meter.cycleStartMs
    const rollingStale = state.pool.cycleDay === null && atMs - meter.sourcedAtMs >= ROLLING_RESYNC_MS
    const retrying = state.meterError !== null
    const due = retrying ? atMs - state.lastReadAttemptMs >= LEDGER_RETRY_MS : rolledOver || rollingStale
    if (due) {
      state.lastReadAttemptMs = atMs
      const read = readLedger(state.pool.id, cycle.start)
      if ('error' in read) {
        state.meterError = read.error
      } else {
        state.meterError = null
        if (rolledOver) {
          state.meter = emptyMeter(cycle.start.getTime(), read.usd, atMs)
        } else {
          meter.cycleStartMs = cycle.start.getTime()
          meter.base = read.usd
          meter.sourcedAtMs = atMs
          meter.charges = 0
        }
      }
    }
    if (state.drainedUntilMs !== null && atMs >= state.drainedUntilMs) state.drainedUntilMs = null
    if (state.spendLimitedUntilMs !== null && atMs >= state.spendLimitedUntilMs) state.spendLimitedUntilMs = null
    return cycle
  }

  /** A known cycle must match the caller's `cycleStart`; an unknown one has no rollover, so any value is current. */
  const isCurrentCycle = (state: PoolState, cycle: { start: Date }, cycleStart: string): boolean =>
    state.pool.cycleDay === null || Date.parse(cycleStart) === cycle.start.getTime()

  const isEligible = (state: PoolState): boolean =>
    state.usable &&
    state.meterError === null &&
    state.drainedUntilMs === null &&
    state.spendLimitedUntilMs === null &&
    meterUsd(state.meter) + state.pool.headroomUsd < state.pool.creditUsd

  const outReason = (state: PoolState): PoolStatus['outReason'] => {
    if (!state.usable) return 'disabled'
    if (state.meterError !== null) return 'meter-error'
    if (state.spendLimitedUntilMs !== null) return 'spend-limit'
    if (state.drainedUntilMs !== null) return 'balance-refused'
    return isEligible(state) ? null : 'credit-spent'
  }

  /** §Credit pacing for one pool: an unusable pool has no credit to spend; a pool requests cannot use has no eval draw. */
  const pacing = (state: PoolState, cycle: { start: Date; end: Date | null }, at: Date): Pacing => {
    const { creditUsd, headroomUsd } = state.pool
    const creditLeftUsd = state.usable ? Math.max(0, creditUsd - meterUsd(state.meter) - headroomUsd) : 0
    const daysLeft = cycle.end === null ? null : Math.max(0, (cycle.end.getTime() - at.getTime()) / DAY_MS)
    const runwayUsdPerDay = daysLeft === null || daysLeft === 0 ? null : creditLeftUsd / daysLeft
    const cycleDays = cycle.end === null ? null : (cycle.end.getTime() - cycle.start.getTime()) / DAY_MS
    const proRata = daysLeft === null || cycleDays === null ? creditUsd : (creditUsd * daysLeft) / cycleDays
    const evalReserveUsd = state.pool.evalReserveUsd ?? proRata
    // An unproven pool (refused for balance or spend, no request served since) has no headroom: its drain mark expiring proves nothing.
    const evalAvailableUsd = isEligible(state) && !state.unproven ? Math.max(0, creditLeftUsd - evalReserveUsd) : 0
    return {
      creditLeftUsd,
      daysLeft,
      runwayUsdPerDay,
      evalReserveUsd,
      evalAvailableUsd,
      evalEligible: evalAvailableUsd > 0,
    }
  }

  const sweep = (atMs: number): void => {
    if (atMs - lastSweepMs < SWEEP_INTERVAL_MS) return
    for (const [k, binding] of bindings) if (binding.expiresAtMs <= atMs) bindings.delete(k)
    lastSweepMs = atMs
  }

  const liveBinding = (key: string, atMs: number): Binding | undefined => {
    const binding = bindings.get(key)
    return binding !== undefined && binding.expiresAtMs > atMs ? binding : undefined
  }

  const fallback = (input: PickInput, reason: 'no-pool' | 'claude-code' | 'drained-retry'): Pick =>
    input.fallbackNone ? { kind: 'refuse', reason } : { kind: 'iu', reason }

  return {
    pick(input) {
      // An eval request is never sent to IU, forced or Claude-Code-shaped included: it beats both.
      const evalOnly = input.evalOnly === true
      if (input.forceIu) return evalOnly ? { kind: 'refuse', reason: 'eval-forced' } : { kind: 'iu', reason: 'forced' }
      if (input.claudeCodeShaped) {
        return evalOnly ? { kind: 'refuse', reason: 'eval-claude-code' } : fallback(input, 'claude-code')
      }

      const at = now()
      sweep(at.getTime())
      const exclude = new Set(input.exclude ?? [])
      const candidates: { id: string; start: Date; end: Date | null; measureUsd: number }[] = []
      for (const state of states.values()) {
        if (!state.usable || exclude.has(state.pool.id)) continue
        const cycle = sync(state, at)
        if (!isEligible(state)) continue
        const pace = pacing(state, cycle, at)
        if (evalOnly && !pace.evalEligible) continue
        candidates.push({
          id: state.pool.id,
          ...cycle,
          measureUsd: evalOnly ? pace.evalAvailableUsd : pace.creditLeftUsd,
        })
      }

      const bound =
        input.session === null ? undefined : liveBinding(bindingKey(input.caller, input.session), at.getTime())
      const boundCandidate = bound === undefined ? undefined : candidates.find(({ id }) => id === bound.pool)
      if (boundCandidate !== undefined) {
        return {
          kind: 'pool',
          pool: boundCandidate.id,
          reason: 'bound',
          cycleStart: boundCandidate.start.toISOString(),
        }
      }

      // Soonest expiry first, unknown expiries last. A tie on expiry goes to the pool with more credit left (for eval,
      // more above its reserve); Array.prototype.sort is stable, so a remaining tie keeps registry order.
      const [first] = candidates.toSorted((a, b) => compareExpiry(a.end, b.end) || b.measureUsd - a.measureUsd)
      if (first !== undefined) {
        return { kind: 'pool', pool: first.id, reason: 'soonest-expiry', cycleStart: first.start.toISOString() }
      }

      if (evalOnly) return { kind: 'refuse', reason: 'eval-reserve' }
      return fallback(input, exclude.size > 0 ? 'drained-retry' : 'no-pool')
    },

    served(caller, session, pool) {
      const state = pool === null ? null : lookup(pool)
      if (state === undefined) return
      const at = now()
      if (state !== null) {
        sync(state, at)
        if (state.drainedUntilMs === null && state.spendLimitedUntilMs === null) setUnproven(state, false)
      }
      if (session === null) return
      const atMs = at.getTime()
      const key = bindingKey(caller, session)
      sweep(atMs)
      // The IU passthrough never pins a session: its next request takes credit as soon as a pool is eligible.
      if (pool === null) {
        bindings.delete(key)
        return
      }
      bindings.set(key, { pool, expiresAtMs: atMs + ttlMs })
    },

    charge(pool, usd, rowAt) {
      const state = lookup(pool)
      if (state === undefined) return
      if (!Number.isFinite(usd) || usd < 0) {
        state.unpricedCharges++
        return
      }
      const at = now()
      sync(state, at)
      const meter = state.meter
      const rawRowMs = rowAt.getTime()
      const rowMs = Number.isFinite(rawRowMs) ? rawRowMs : at.getTime()
      if (rowMs >= meter.sourcedAtMs) meter.charges += usd
      if (meter.floor !== null && rowMs >= meter.floorAtMs) meter.chargesSinceFloor += usd
    },

    drained(pool, cycleStart) {
      const state = lookup(pool)
      if (state === undefined) return
      const at = now()
      const cycle = sync(state, at)
      if (!isCurrentCycle(state, cycle, cycleStart)) return
      const untilMs = at.getTime() + DRAIN_MS
      state.drainedUntilMs = cycle.end === null ? untilMs : Math.min(untilMs, cycle.end.getTime())
      setUnproven(state, true)
    },

    spendLimited(pool) {
      const state = lookup(pool)
      if (state === undefined) return
      const at = now()
      sync(state, at)
      state.spendLimitedUntilMs = nextMonthStart(at).getTime()
      setUnproven(state, true)
    },

    reconcile(pool, usd, cycleStart) {
      if (!Number.isFinite(usd) || usd < 0) throw new RangeError('pools: reconcile needs a finite USD amount ≥ 0')
      const state = lookup(pool)
      if (state === undefined) return
      const at = now()
      const cycle = sync(state, at)
      if (!isCurrentCycle(state, cycle, cycleStart)) return
      const current = state.meter.floor === null ? 0 : state.meter.floor + state.meter.chargesSinceFloor
      if (state.pool.cycleDay !== null && usd <= current) return
      state.meter.floor = usd
      state.meter.floorAtMs = at.getTime()
      state.meter.chargesSinceFloor = 0
    },

    status() {
      const at = now()
      return [...states.values()].map((state) => {
        // Unusable pools are never synced; their cycle is computed for display only.
        const cycle = state.usable ? sync(state, at) : cycleOf(state.pool.cycleDay, at)
        const reason = disabledReason(state)
        return {
          id: state.pool.id,
          enabled: state.pool.enabled,
          keyResolved: state.keyResolved,
          ...(reason === undefined ? {} : { disabledReason: reason }),
          cycleStart: cycle.start.toISOString(),
          cycleEnd: cycle.end?.toISOString() ?? null,
          creditUsd: state.pool.creditUsd,
          meterUsd: state.usable ? meterUsd(state.meter) : 0,
          drainedUntil: state.drainedUntilMs === null ? null : new Date(state.drainedUntilMs).toISOString(),
          spendLimitedUntil:
            state.spendLimitedUntilMs === null ? null : new Date(state.spendLimitedUntilMs).toISOString(),
          outReason: outReason(state),
          eligible: isEligible(state),
          unproven: state.unproven,
          ...pacing(state, cycle, at),
          unpricedCharges: state.unpricedCharges,
          ...(state.meterError === null ? {} : { meterError: state.meterError }),
        }
      })
    },

    unknownPoolCalls: () => unknownPoolCalls,
  }
}
