import { join } from 'node:path'
import { PlainCase, readCases } from '@agent-workflows/eval'
import type { Json } from '@agent-workflows/runtime'
import { defineWorkflowModule } from '../registry.ts'
import type { EvalCase, Suite } from '../suite.ts'
import { createTelemetryReview } from './index.ts'

/** The eval set and the checkout it runs on are committed beside the module: public placeholder material (example-app). */
export const CASES_PATH = join(import.meta.dir, 'eval', 'cases.jsonl')
export const FIXTURE_DIR = join(import.meta.dir, 'eval', 'fixture')
/** The `ref` of every case: the fixture is not a git checkout, so this is a placeholder sha. */
export const FIXTURE_REF = '3f9c2ab41d7e'

/** `PlainCase` lines whose `request.cwd` and `ref` are filled at run time: `cwd` is the absolute path of this release. */
export const telemetrySuite: Suite = {
  read: (path): EvalCase[] =>
    readCases(path, PlainCase).map((c) => ({
      id: c.id,
      tree: null,
      setup: false,
      input: (_dir, args) => {
        const { request, fixture } = c.input as { request: Record<string, Json>; fixture: Json }
        return { request: { ...request, cwd: FIXTURE_DIR, ref: FIXTURE_REF }, fixture, ...args }
      },
      reference: c.reference,
    })),
}

/** `suite`: the six cases of `eval/cases.jsonl` over `eval/fixture`, each with the ClickStack answers and commits it recorded. */
export default defineWorkflowModule({
  id: 'telemetry-review',
  create: (deps) => [createTelemetryReview({ registry: deps.registry, toolGate: deps.toolGate })],
  suite: { read: () => telemetrySuite.read(CASES_PATH) },
})
