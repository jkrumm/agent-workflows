import type { HostDeps } from '../../../../host/src/workflows/index.ts'
import { defineWorkflowModule } from '../../../../host/src/workflows/registry.ts'
import type { AudioDeps } from '../../scope.ts'
import { createVoiceLibrary } from '../../voices/library.ts'
import { createMeetingWorkflow, type RecordCall } from './index.ts'

/** What the audio process adds to `HostDeps` for this module: the lanes' deps and the state dir the voice library lives in. */
type MeetingModuleDeps = HostDeps & { audio?: Omit<AudioDeps, 'usage'>; stateDir?: string }

export default defineWorkflowModule({
  id: 'meeting',
  create(deps) {
    const { audio, stateDir } = deps as MeetingModuleDeps
    if (!audio) throw new Error("meeting module: the process must pass `audio` (the lanes' deps) in its deps")
    if (!stateDir) throw new Error('meeting module: the process must pass `stateDir` in its deps')
    const record = deps.registry.capabilities.find((c) => c.id === 'meeting.record') as unknown as
      | RecordCall
      | undefined
    if (!record) deps.logger?.warn('meeting module: no meeting.record capability, meetings get no record')
    return [
      createMeetingWorkflow({
        audio,
        library: createVoiceLibrary(stateDir),
        ...(record ? { record } : {}),
        ...(deps.logger ? { logger: deps.logger } : {}),
      }),
    ]
  },
})
