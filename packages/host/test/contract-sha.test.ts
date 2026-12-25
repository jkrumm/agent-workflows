import { describe, expect, test } from 'bun:test'
import { contractSha } from '../src/canonical.ts'

describe('contract sha', () => {
  test('matches a known-answer vector, whatever the document already declares', () => {
    const doc = {
      openapi: '3.1.1',
      info: { title: 'agw vector', version: '1.0.0' },
      paths: {
        '/runs/{runId}': {
          get: {
            operationId: 'runStatus',
            'x-cli': {
              command: ['run', 'status'],
              positional: ['runId'],
              mutating: false,
              defaultFormat: 'json',
              kind: 'run',
            },
          },
        },
      },
      components: { schemas: { Z: { type: 'string' }, A: { enum: [3, 1, 2] } } },
    }
    // Computed independently: python3 json.dumps(doc, sort_keys=True, separators=(',', ':')) | sha256.
    const expected = '52f36fc70a59fc53c8c217785f3fc197143482d84b6b7a87f0cde81bce62d190'
    expect(contractSha(doc)).toBe(expected)
    expect(contractSha({ ...doc, info: { ...doc.info, 'x-contract-sha': 'ignored' } })).toBe(expected)
  })
})
