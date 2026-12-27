export { BEARER_CHALLENGE } from './auth.ts'
export { errorKindOfStatus } from './door-status.ts'
export { type HostWorkflow } from './operations.ts'
// The platform process boot (concept §8): every process (the host, audio) boots through `bootProcess`.
export {
  type BootOptions,
  bootProcess,
  type ProcessDefinition,
  processLogger,
  processTracing,
  type ProcessTracing,
  type RunningHost,
} from './boot.ts'
export { RUN_ID_HEADER } from './capability-runs.ts'
export { assertNoProblems, type Env, type ProcessConfig, readDoorTokensFile, readProcessConfig } from './config.ts'
export { installLifecycle } from './lifecycle.ts'
export { type ProcessServer, UPGRADED, type Upgraded } from './upgrade.ts'
export { startRun } from './operations.ts'
export {
  createWorkflows,
  type DiscoveredModule,
  defineWorkflowModule,
  discoverWorkflowModules,
  type HostDeps,
} from './workflows/index.ts'
