import { factoryPlanInput, factoryPlanOutput } from '@agent-workflows/capabilities'
import { z } from 'zod'

/** The workflow's input: the request is one property because the CLI reads exactly one property from stdin. */
export const FactoryPlanInput = z.object({
  plan: factoryPlanInput.describe(
    "The project, its checkout, the event, the project's members and the subject's facts and notes, piped on stdin as JSON",
  ),
})

/** The answer: typed plan changes with their ids and proofs, empty for nothing, and what the guard removed. */
export const FactoryPlanOutput = factoryPlanOutput
export type FactoryPlanOutputValue = z.output<typeof FactoryPlanOutput>
