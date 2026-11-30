import { defineWorkflowModule } from '../registry.ts'
import { createFactoryPlan } from './index.ts'

/** No eval suite in the first version: the tests run on a fixture checkout (packages/host/test/factory-plan.test.ts). */
export default defineWorkflowModule({
  id: 'factory-plan',
  create: () => [createFactoryPlan()],
})
