import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shippedMigrations, usageTrackerCheckout, VENDORED_MIGRATIONS } from '../src/usage-migrations.ts'

// Run by `make usage`: it needs the sibling checkout, which only the mini has, and skips without it (CI).
const checkout = usageTrackerCheckout()

describe.skipIf(!checkout)('vendored usage migrations', () => {
  test('match usage-tracker origin/master (else: bun packages/testing/src/usage-migrations.ts)', () => {
    const vendored = Object.fromEntries(
      readdirSync(VENDORED_MIGRATIONS).map((name) => [name, readFileSync(join(VENDORED_MIGRATIONS, name), 'utf8')]),
    )
    const shipped = shippedMigrations(checkout!)
    expect(Object.keys(vendored).sort()).toEqual(Object.keys(shipped).sort())
    for (const [name, sql] of Object.entries(shipped)) expect([name, vendored[name] === sql]).toEqual([name, true])
  })
})
