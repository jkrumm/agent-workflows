import { describe, expect, test } from 'bun:test'
import { toJsonSchema } from '../transports/json-schema.ts'
import { buildFactoryStewardPrompt, factoryStewardInput, factoryStewardOutput } from './factory-steward.ts'

type Wire = { properties: Record<string, Wire>; required: string[]; anyOf: Wire[] }

const input = factoryStewardInput.parse({
  issue: 'issue_1',
  repo: 'example-app',
  title: 't',
  kind: 'bug',
  cause: 'blocked',
  detail: 'd',
  stalledMinutes: 5,
  attempt: 1,
  restarts: 0,
  regressions: 0,
  stewardWakes: 0,
  notes: [],
  history: [],
})

describe('factory.steward on the structured-output wire', () => {
  test('every field is required, in the order the prompt’s output line shows them', () => {
    const wire = toJsonSchema(factoryStewardOutput) as unknown as Wire
    const line =
      buildFactoryStewardPrompt(input, 'nonce')
        .split('\n')
        .find((row) => row.startsWith('{"action":')) ?? ''
    for (const object of [wire, wire.properties.errand?.anyOf[0] as Wire]) {
      const keys = Object.keys(object.properties)
      expect(object.required).toEqual(keys)
      const at = keys.map((key) => line.indexOf(`"${key}":`))
      expect(at).not.toContain(-1)
      expect(at).toEqual([...at].sort((a, b) => a - b))
    }
  })
})
