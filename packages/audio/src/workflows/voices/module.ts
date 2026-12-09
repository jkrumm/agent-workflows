import { defineWorkflowModule, type HostDeps } from '@agent-workflows/host'
import { createVoiceLibrary } from '../../voices/library.ts'
import { createVoiceWorkflows } from './index.ts'

/** What the audio process adds to `HostDeps` for this module: the state dir the library lives under. */
type VoicesModuleDeps = HostDeps & { stateDir?: string }

export default defineWorkflowModule({
  id: 'voices',
  create(deps) {
    const { stateDir } = deps as VoicesModuleDeps
    if (!stateDir) throw new Error('voices module: the process must pass `stateDir` in its deps')
    return createVoiceWorkflows(createVoiceLibrary(stateDir))
  },
})
