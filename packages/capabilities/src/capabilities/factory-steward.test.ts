import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  buildFactoryStewardPrompt,
  factoryStewardAnswer,
  factoryStewardInput,
  STEWARD_WORDING_NAMES,
} from './factory-steward.ts'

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

describe('the factory-steward answer on the result tool', () => {
  test('every field is required, in the order the prompt’s output line shows them', () => {
    // the conversion the runtime hands an agent step's host: the input side, where a default would make a field optional
    const wire = z.toJSONSchema(factoryStewardAnswer, { io: 'input', unrepresentable: 'any' }) as unknown as Wire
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

describe('the candidate wordings of the eval arm', () => {
  test('each one changes the rules, alone and with all the others', () => {
    const base = buildFactoryStewardPrompt(input, 'nonce')
    for (const name of STEWARD_WORDING_NAMES) expect(buildFactoryStewardPrompt(input, 'nonce', name)).not.toBe(base)
    expect(() => buildFactoryStewardPrompt(input, 'nonce', STEWARD_WORDING_NAMES.join(','))).not.toThrow()
  })

  test('an unknown name is refused', () => {
    expect(() => buildFactoryStewardPrompt(input, 'nonce', 'quiet,nope')).toThrow('unknown steward wording "nope"')
    expect(() => buildFactoryStewardPrompt(input, 'nonce', 'constructor')).toThrow('unknown steward wording')
  })
})
