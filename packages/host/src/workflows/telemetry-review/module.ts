import { defineWorkflowModule } from '../registry.ts'
import { createTelemetryReview } from './index.ts'

export default defineWorkflowModule({
  id: 'telemetry-review',
  create: (deps) => [createTelemetryReview({ registry: deps.registry, toolGate: deps.toolGate })],
})
