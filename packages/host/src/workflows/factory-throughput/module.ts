import { defineWorkflowModule } from '../registry.ts'
import { createFactoryThroughput } from './index.ts'

/** No eval suite until a month of answers exists; the guard's tests are packages/host/test/factory-throughput.test.ts. */
export default defineWorkflowModule({
  id: 'factory-throughput',
  create: (deps) => [createFactoryThroughput({ toolGate: deps.toolGate })],
})
