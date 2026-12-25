import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Ledger } from '../src/ledger.ts'
import { Outbox, type UsageSink } from '../src/outbox.ts'
import { pickRow, recordRow, silentLogger, tempDir } from './support.ts'

const DAY = 86_400_000
const none = () => ({ records: new Map<number, string>(), picks: new Map<number, string>() })

let dir: ReturnType<typeof tempDir>
let ledger: Ledger
let clock = Date.parse('2026-11-01T12:00:00Z')

beforeEach(() => {
  dir = tempDir()
  clock = Date.parse('2026-11-01T12:00:00Z')
  ledger = new Ledger(join(dir.path, 'ledger.sqlite'), { now: () => clock })
})

afterEach(() => {
  ledger.close()
  dir.remove()
})

describe('ledger', () => {
  test('spentSince sums a pool from an instant, synced or not, and survives a reopen', () => {
    ledger.writeRecord(recordRow('a', { cost_reported_usd: 1.5 }))
    clock += DAY
    ledger.writeRecord(recordRow('b', { cost_reported_usd: 2.5 }))
    ledger.writeRecord(recordRow('c', { cost_reported_usd: null }))
    ledger.writeRecord(
      recordRow('d', {
        cost_reported_usd: 9,
        billing: 'api_key',
        account: null,
        api_key: 'personal',
        lane_detail: { pool: 'iu-api' },
      }),
    )
    const batch = ledger.pending(1)
    ledger.settle(batch, none())
    const midpoint = new Date(clock - DAY / 2)
    expect(ledger.spentSince('iu', new Date(0))).toBe(4)
    expect(ledger.spentSince('iu', midpoint)).toBe(2.5)
    expect(ledger.spentSince('me', new Date(0))).toBe(0)
    ledger.close()
    ledger = new Ledger(join(dir.path, 'ledger.sqlite'), { now: () => clock })
    expect(ledger.spentSince('iu', new Date(0))).toBe(4)
  })

  test('the attribution travels in the row, and a row an older build wrote simply lacks it', () => {
    ledger.writeRecord(recordRow('new', { repo: 'r', project_raw: 'r', workspace: 'private' }))
    const { repo: _repo, project_raw: _project, workspace: _workspace, ...oldRow } = recordRow('old')
    ledger.writeRecord(oldRow)
    const rows = ledger.pending(10).records.map(({ row }) => row)
    expect(rows[0]).toMatchObject({ repo: 'r', project_raw: 'r', workspace: 'private' })
    expect('repo' in (rows[1] ?? {})).toBe(false)
  })

  test('WAL with synchronous NORMAL: durable across a process crash', () => {
    const db = new Database(join(dir.path, 'ledger.sqlite'), { readonly: true })
    expect(db.query('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' })
    db.close()
    const probe = new Ledger(join(dir.path, 'probe.sqlite'))
    expect(probe.pragma('synchronous')).toBe(1)
    probe.close()
  })

  test('the meter counts the charge, which an estimate may set without the row carrying it', () => {
    ledger.writeRecord(recordRow('estimated', { cost_reported_usd: null }), 1.25)
    expect(ledger.spentSince('iu', new Date(0))).toBe(1.25)
    expect(ledger.pending(1).records[0]?.row.cost_reported_usd).toBeNull()
  })

  test('writeRecord returns the instant the meter charges with', () => {
    expect(ledger.writeRecord(recordRow('a')).getTime()).toBe(clock)
  })

  test('picks are keyed by (request_id, picked): a repeat is ignored, a re-pick is a row', () => {
    ledger.writePick(pickRow('r', 'iu'))
    ledger.writePick(pickRow('r', 'iu'))
    ledger.writePick(pickRow('r', 'iu-api', { reason: 'drained-retry' }))
    expect(ledger.pending(10).picks.map(({ row }) => row.picked)).toEqual(['iu', 'iu-api'])
  })

  test('stats: backlog, its age, quarantine', () => {
    expect(ledger.stats()).toEqual({ unsynced: 0, quarantined: 0, oldestUnsyncedAt: null })
    ledger.writeRecord(recordRow('a'))
    ledger.writePick(pickRow('a'))
    const oldest = new Date(clock).toISOString()
    clock += 1000
    ledger.writeRecord(recordRow('b'))
    expect(ledger.stats()).toEqual({ unsynced: 3, quarantined: 0, oldestUnsyncedAt: oldest })
    const batch = ledger.pending(10)
    ledger.settle(batch, { records: new Map([[batch.records[0]?.id ?? 0, 'refused']]), picks: new Map() })
    expect(ledger.stats()).toEqual({ unsynced: 0, quarantined: 1, oldestUnsyncedAt: null })
    expect(ledger.pending(10)).toEqual({ records: [], picks: [] })
  })

  test('a quarantined row goes back once per requeue; what still fails waits for the next one', () => {
    ledger.writeRecord(recordRow('a'))
    ledger.writePick(pickRow('a'))
    const batch = ledger.pending(10)
    ledger.settle(batch, {
      records: new Map([[batch.records[0]?.id ?? 0, '23514 check']]),
      picks: new Map([[batch.picks[0]?.id ?? 0, '22007 time']]),
    })
    expect(ledger.requeueQuarantined()).toBe(2)
    expect(ledger.stats()).toMatchObject({ unsynced: 2, quarantined: 0 })
    expect(ledger.requeueQuarantined()).toBe(0)
  })

  test('requeue leaves synced rows alone', () => {
    ledger.writeRecord(recordRow('a'))
    ledger.settle(ledger.pending(10), none())
    expect(ledger.requeueQuarantined()).toBe(0)
    expect(ledger.stats()).toMatchObject({ unsynced: 0, quarantined: 0 })
  })

  test('stats and prune search an index, never the whole table', () => {
    const sql: string[] = []
    const original = Database.prototype.query
    const spy = spyOn(Database.prototype, 'query').mockImplementation(function (this: Database, text: string) {
      sql.push(text)
      return original.call(this, text)
    } as typeof original)
    try {
      ledger.stats()
      ledger.prune()
    } finally {
      spy.mockRestore()
    }
    // records and picks: owed and quarantined for stats, one delete each for prune.
    expect(sql).toHaveLength(6)
    const db = new Database(join(dir.path, 'ledger.sqlite'))
    for (const text of sql) {
      const params = text.includes('$before') ? { $before: 0 } : {}
      const plan = db.query<{ detail: string }, [Record<string, number>]>(`explain query plan ${text}`).all(params)
      expect(plan.map((step) => step.detail).join()).toMatch(
        /USING (COVERING )?INDEX (records|picks)_(outbox|quarantined|synced)/,
      )
    }
    db.close()
  })

  test('prune drops synced rows past 62 days, never unsynced or quarantined ones', () => {
    ledger.writeRecord(recordRow('synced-old'))
    ledger.writePick(pickRow('synced-old'))
    ledger.writeRecord(recordRow('quarantined-old'))
    ledger.writeRecord(recordRow('unsynced-old'))
    const batch = ledger.pending(2)
    ledger.settle(batch, { records: new Map([[batch.records[1]?.id ?? 0, 'bad']]), picks: new Map() })
    clock += 61 * DAY
    ledger.writeRecord(recordRow('synced-recent'))
    ledger.settle({ records: ledger.pending(10).records.slice(-1), picks: [] }, none())
    expect(ledger.prune()).toBe(0)
    clock += 2 * DAY
    expect(ledger.prune()).toBe(2)
    expect(ledger.stats()).toMatchObject({ unsynced: 1, quarantined: 1 })
    expect(ledger.spentSince('iu', new Date(0))).toBe(3)
  })

  test('a failed write throws and degrades; the next good write clears it', () => {
    ledger.writeRecord(recordRow('dup'))
    expect(ledger.degraded()).toBeNull()
    expect(() => ledger.writeRecord(recordRow('dup'))).toThrow()
    // The probe write succeeds, so a passing failure clears itself on the next /health.
    expect(ledger.degraded()).toBeNull()
  })

  test('a ledger the disk refuses stays degraded', () => {
    const folder = join(dir.path, 'readonly')
    mkdirSync(folder)
    const file = join(folder, 'ledger.sqlite')
    new Ledger(file).close()
    // Linux deletes -wal and -shm with the last connection, macOS keeps them. Held open, they exist on both, and a
    // read-only open of a WAL database needs them.
    const holder = new Database(file)
    holder.run('select count(*) from records')
    const walFiles = [`${file}-wal`, `${file}-shm`].filter((path) => existsSync(path))
    try {
      chmodSync(file, 0o400)
      for (const path of walFiles) chmodSync(path, 0o400)
      chmodSync(folder, 0o500)
      const readonly = new Ledger(file)
      expect(() => readonly.writeRecord(recordRow('a'))).toThrow()
      expect(readonly.degraded()).not.toBeNull()
      readonly.close()
    } finally {
      chmodSync(folder, 0o700)
      chmodSync(file, 0o600)
      for (const path of walFiles) chmodSync(path, 0o600)
      holder.close()
    }
  })
})

describe('outbox loop', () => {
  const fakeSink = () => {
    const sink: UsageSink & { batches: number[]; failing: boolean; closed: boolean } = {
      batches: [],
      failing: false,
      closed: false,
      async write(batch) {
        await Bun.sleep(0)
        if (sink.failing) throw new Error('connect ECONNREFUSED')
        sink.batches.push(batch.records.length + batch.picks.length)
        return none()
      },
      close() {
        sink.closed = true
        return Promise.resolve()
      },
    }
    return sink
  }

  test('a batch that fails stays unsynced, the next flush delivers it, and the error clears', async () => {
    const sink = fakeSink()
    const outbox = new Outbox({ ledger, sink, logger: silentLogger() })
    ledger.writeRecord(recordRow('a'))
    sink.failing = true
    await outbox.flush()
    expect(outbox.lastError()).toContain('ECONNREFUSED')
    expect(ledger.stats().unsynced).toBe(1)
    sink.failing = false
    await outbox.flush()
    expect(outbox.lastError()).toBeNull()
    expect(ledger.stats().unsynced).toBe(0)
    expect(sink.batches).toEqual([1])
  })

  test('a long backlog drains in batches', async () => {
    const sink = fakeSink()
    const outbox = new Outbox({ ledger, sink, logger: silentLogger(), batchRows: 2 })
    for (const id of ['a', 'b', 'c', 'd', 'e']) ledger.writeRecord(recordRow(id))
    await outbox.flush()
    expect(sink.batches).toEqual([2, 2, 1])
    expect(ledger.stats().unsynced).toBe(0)
  })

  test('start flushes what a previous life left; poke is debounced; a failure silences poke', async () => {
    ledger.writeRecord(recordRow('left-behind'))
    const sink = fakeSink()
    const outbox = new Outbox({ ledger, sink, logger: silentLogger(), debounceMs: 5, intervalMs: 60_000 })
    outbox.start()
    await outbox.flush()
    expect(ledger.stats().unsynced).toBe(0)
    ledger.writeRecord(recordRow('b'))
    ledger.writeRecord(recordRow('c'))
    outbox.poke()
    outbox.poke()
    await Bun.sleep(30)
    expect(sink.batches).toEqual([1, 2])
    sink.failing = true
    ledger.writeRecord(recordRow('d'))
    outbox.poke()
    await Bun.sleep(30)
    ledger.writeRecord(recordRow('e'))
    let attempts = 0
    sink.write = () => {
      attempts++
      return Promise.reject(new Error('down'))
    }
    outbox.poke()
    await Bun.sleep(30)
    expect(attempts).toBe(0)
    await outbox.close()
    expect(sink.closed).toBe(true)
  })

  test('a flush joined mid-flight is followed by one more, so a late row goes out', async () => {
    const sink = fakeSink()
    const outbox = new Outbox({ ledger, sink, logger: silentLogger() })
    ledger.writeRecord(recordRow('a'))
    const first = outbox.flush()
    ledger.writeRecord(recordRow('late'))
    await outbox.flush()
    await first
    expect(ledger.stats().unsynced).toBe(0)
  })
})
