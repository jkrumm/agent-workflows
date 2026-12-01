import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { createCapabilities } from './capabilities/index.ts'
import { createRegistry } from './registry.ts'
import { fakeTransports } from '@agent-workflows/testing/transports'
import { judgement } from './capabilities/shop-find.ts'
import { isStrictCompatible, type JsonSchema } from './transports/index.ts'
import { toJsonSchema } from './transports/json-schema.ts'

// Every production schema passed to `completeJson`, driven through its capability so the test sees the schema the
// capability really builds (several are built per call). A schema change that makes `toJsonSchema` return null would
// silently turn structured output off for that capability; this fails instead. So does an optional property: the
// structured-output grammar writes the fields in schema order, and one the model passes over and writes later ends up
// inside the string before it (factory-steward, 2026-12-01). Say "none" with `null` or a default, never `optional`.
// This also keeps every schema fit for strict `json_schema` on a GPT route.

/** One capability per file that calls `completeJson`, with an input for each schema it can send. */
const CASES: { file: string; capability: string; inputs: Record<string, unknown>[] }[] = [
  { file: 'capabilities/triage.ts', capability: 'triage', inputs: [{ destination: 'd', transcript: 't' }] },
  {
    file: 'capabilities/overview-classify.ts',
    capability: 'overview.classify',
    inputs: [{ facts: 'f', agentIds: ['a1'] }],
  },
  {
    file: 'capabilities/narrative-compose.ts',
    capability: 'narrative.compose',
    inputs: [
      {
        project: 'p',
        cwd: '/c',
        since: null,
        sinceUsed: 's',
        previousPage: null,
        commitsText: 'c',
        commitCount: 1,
        sessionsText: 's',
        sessionCount: 1,
      },
    ],
  },
  { file: 'image/enhance.ts', capability: 'image.enhance', inputs: [{ brief: 'a red circle on white' }] },
  {
    file: 'capabilities/prose-review.ts',
    capability: 'prose.critique',
    inputs: [true, false].map((verdictFirst) => ({
      text: 'We ship.',
      medium: 'article',
      register: 'peer-technical',
      language: 'en',
      draftFormat: 'markdown',
      verdictFirst,
    })),
  },
  {
    file: 'capabilities/digest.ts',
    capability: 'digest.items',
    inputs: [{ items: [{ id: 'a', kind: 'heading', text: 't' }] }],
  },
  {
    file: 'capabilities/factory-triage.ts',
    capability: 'factory.triage',
    inputs: [
      {
        request: {
          mode: 'amend',
          repo: 'example-app',
          candidates: [],
          signal: { title: 't', text: 't', source: 's', kind: 'request', origin: 'factory' },
        },
      },
    ],
  },
  {
    file: 'capabilities/factory-screen.ts',
    capability: 'factory.screen',
    inputs: [false, true].map((final) => ({
      request: {
        signal: {
          id: 'signal_1',
          source: 's',
          kind: 'request',
          origin: 'factory',
          repo: null,
          title: 't',
          text: 't',
          link: null,
          receivedAt: '2026-01-01T00:00:00Z',
        },
        openIssues: [],
        projects: [],
        final,
      },
    })),
  },
  {
    file: 'capabilities/factory-queue.ts',
    capability: 'factory.queue',
    inputs: [
      {
        repo: 'example-app',
        issues: [
          {
            id: 'issue_1',
            title: 't',
            kind: 'bug',
            state: 'queued',
            prio: 0,
            ageMinutes: 1,
            size: null,
            summary: '',
            after: [],
          },
        ],
      },
    ],
  },
  {
    file: 'capabilities/factory-errand.ts',
    capability: 'factory.errand',
    inputs: [
      {
        request: {
          errand: { id: 'errand_1', summary: 's', detail: null },
          issue: { id: 'issue_1', repo: 'example-app', title: 't', kind: 'bug' },
        },
      },
    ],
  },
  {
    file: 'capabilities/factory-errand-needed.ts',
    capability: 'factory.errandneeded',
    inputs: [
      {
        request: {
          errand: {
            id: 'errand_1',
            source: 's',
            summary: 's',
            detail: null,
            command: null,
            host: 'any',
            raisedAt: '2026-01-01T00:00:00Z',
            ageHours: 1,
          },
          evidence: '',
        },
      },
    ],
  },
  {
    file: 'capabilities/factory-steward.ts',
    capability: 'factory.steward',
    inputs: [
      {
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
      },
    ],
  },
  {
    file: 'capabilities/eval-label.ts',
    capability: 'eval.label',
    inputs: ['a', 'b'].map((seat) => ({
      seat,
      candidateId: 'c',
      introSubject: 's',
      introBody: '',
      introDiff: '',
      fixSubject: 's',
      fixBody: '',
      fixDiff: '',
      blamed: [{ file: 'a.ts', line: 1 }],
    })),
  },
  {
    file: 'capabilities/eval-judge.ts',
    capability: 'eval.judge',
    inputs: [null, { location: { file: 'a.ts', startLine: 1, endLine: 1 }, description: 'd' }].map((bug) => ({
      caseId: 'c',
      bug,
      findings: [{ id: '0', tag: 'nit', file: 'a.ts', message: 'm' }],
      preselected: [],
      diff: '',
    })),
  },
]

/** Schemas a test cannot reach through one call: held to the same rule as they are. */
const DIRECT: { file: string; schema: z.ZodType }[] = [{ file: 'capabilities/shop-find.ts', schema: judgement }]

/** Files whose wire schema may hold an optional property, each with the reason. */
const EXCEPTIONS: Record<string, string> = {
  'capabilities/read.ts':
    'llm.read sends the caller’s own JSON Schema: which properties are required is the caller’s contract, not ours',
}

async function sentSchema(capability: string, input: Record<string, unknown>) {
  const transports = fakeTransports({ anthropic: [{ text: '{}' }], openai: [{ text: '{}' }] })
  const registry = createRegistry(createCapabilities({ transports, env: { AGW_VOICE_PATH: '/nonexistent' } }))
  // `{}` fits no schema: the call ends in INVALID_OUTPUT, after the request this test reads.
  const failed = await registry.call(capability as never, input as never, { addUsage() {} }).catch((e: unknown) => e)
  const schema = transports.chatCalls[0]?.request.jsonSchema
  expect(schema, `${capability} sent no wire schema: ${String(failed)}`).toBeDefined()
  return schema ?? {}
}

function expectAllRequired(name: string, schema: JsonSchema) {
  expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
  expect(isStrictCompatible(schema), `${name} sends an optional property: ${JSON.stringify(schema)}`).toBe(true)
}

describe('every completeJson schema is all-required on the wire', () => {
  for (const { capability, inputs } of CASES) {
    test(capability, async () => {
      for (const input of inputs) expectAllRequired(capability, await sentSchema(capability, input))
    })
  }

  for (const { file, schema } of DIRECT) {
    test(file, () => expectAllRequired(file, toJsonSchema(schema) ?? {}))
  }

  test('every file that calls completeJson is held to the rule or is a recorded exception', async () => {
    const callers: string[] = []
    // All packages, so a caller outside this one is not missed.
    const packages = new URL('../../', import.meta.url).pathname
    for await (const path of new Bun.Glob('*/src/**/*.ts').scan(packages)) {
      if (path.endsWith('.test.ts') || path === 'capabilities/src/llm/model-call.ts') continue
      const source = await Bun.file(packages + path).text()
      if (/\bcompleteJson(<[^>]*>)?\(/.test(source)) callers.push(path.replace(/^capabilities\/src\//, ''))
    }
    const held = [...CASES, ...DIRECT].map((c) => c.file)
    expect(callers.sort()).toEqual([...held, ...Object.keys(EXCEPTIONS)].sort())
  })
})
