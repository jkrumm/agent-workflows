import { join } from 'node:path'
import {
  type BootOptions,
  bootProcess,
  createWorkflows,
  type DiscoveredModule,
  discoverWorkflowModules,
  type HostDeps,
  type ProcessDefinition,
  type RunningHost,
} from '@agent-workflows/host'
import { doorCallerAuth } from '@agent-workflows/host/door-tokens'
import type { Runtime } from '@agent-workflows/runtime'
import type { Pool } from 'pg'
import { installTracing } from '../run/index.ts'
import type { AudioDeps } from '../scope.ts'
import type { AudioProcessConfig } from './config.ts'
import { createDoor, type Door, type DoorHandlers, type Fetch, type LiveOptions } from './door.ts'

export { type CallerAuth, readDoorTokens } from '@agent-workflows/host/door-tokens'
export { type AudioProcessConfig, loadAudioProcessConfig } from './config.ts'
export {
  type Door,
  DOOR_WORKFLOW_IDS,
  type DoorEnd,
  type DoorEndpoint,
  type DoorEvent,
  type DoorHandler,
  type DoorHandlerDeps,
  type DoorHandlers,
  type Fetch,
  type LiveOptions,
} from './door.ts'

/** `src/workflows/<id>/module.ts`: the audio process's own tree, discovered like the host's. */
const AUDIO_MODULES_DIR = join(import.meta.dir, '..', 'workflows')

/**
 * What the audio process's workflow modules are built from: `HostDeps` plus the journal (its read pool and schema),
 * which the podcast room reads for the show's history and an episode's recorded cost.
 */
export type AudioWorkflowDeps = HostDeps & {
  journal: { db: Pick<Pool, 'query'>; schema: string }
  /** The lanes' config, media port and env, shared with the door: the podcast's production synthesizes on them. */
  audio: Omit<AudioDeps, 'usage'>
  /** The process's state dir: the voice library lives below it. */
  stateDir: string
}

export interface AudioProcessOptions {
  config: AudioProcessConfig
  /** The door's handlers (`src/door/`), bound to their config. */
  handlers: DoorHandlers
  /** The caller tokens (`readDoorTokens`): read before boot, so a bad file refuses the start. */
  tokens: ReadonlyMap<string, string>
  /** What the door's upstream calls go through (bound per request to its signal). Default: the global `fetch`. */
  fetch?: Fetch
  /** How long a finished door run waits for a `request` summary not yet recorded (tests). Default: 2 s. */
  summaryGraceMs?: number
  /** The lanes' deps the workflows synthesize on (`podcast.produce`); the same config the door handlers are bound to. */
  audio: Omit<AudioDeps, 'usage'>
  /** Replaces the discovered modules (tests). */
  modules?: readonly DiscoveredModule[]
  /** The live-session routes (`src/live/`); without it the door serves none. */
  live?: LiveOptions
}

/**
 * The audio process (concept §8): its workflow tree and the OpenAI-compatible door, on the shared process core. It
 * serves no capability over HTTP (the host does; the CLI would refuse a command two processes declare) and needs no
 * agent: the OpenCode host stays unbuilt until a workflow's first agent step.
 */
function audioProcess(options: AudioProcessOptions): ProcessDefinition {
  const { config } = options
  let runtime: Runtime | undefined
  let open = () => false
  let door: Door | undefined
  return {
    name: 'audio',
    serviceName: 'agw-audio',
    stateDir: config.stateDir,
    serveCapabilities: false,
    async workflows({ config: base, registry, toolGate, logger, readPool }) {
      const modules = options.modules ?? (await discoverWorkflowModules(AUDIO_MODULES_DIR))
      door = createDoor({
        handlers: options.handlers,
        auth: doorCallerAuth({ tokens: options.tokens, secret: config.secret }),
        runtime: () => {
          if (!runtime) throw new Error('the audio runtime is not built yet')
          return runtime
        },
        isOpen: () => open(),
        logger,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.summaryGraceMs === undefined ? {} : { summaryGraceMs: options.summaryGraceMs }),
        ...(options.live ? { live: options.live } : {}),
      })
      const deps: AudioWorkflowDeps = {
        registry,
        toolGate,
        logger,
        journal: { db: readPool, schema: base.schema },
        audio: options.audio,
        stateDir: config.stateDir,
      }
      return [...(await createWorkflows(deps, modules)), ...door.workflows]
    },
    routes(process) {
      // The audio step runner's spans, on the process's own tracer provider; before `runtime.open` resumes any run.
      const uninstall = installTracing(process.tracing)
      const mounted = door
      process.onClose(async () => {
        await mounted?.close()
        uninstall()
      })
      runtime = process.runtime
      open = process.isOpen
      return mounted ? [(request, url, server) => mounted.route(request, url, server)] : []
    },
    // The sockets the live routes upgrade; the door exists once `workflows` ran, before the server binds.
    websocket: {
      open: (ws) => door?.websocket.open?.(ws),
      message: (ws, message) => door?.websocket.message?.(ws, message),
      close: (ws, code, reason) => door?.websocket.close?.(ws, code, reason),
    },
  }
}

export function bootAudio(options: AudioProcessOptions, boot: BootOptions = {}): Promise<RunningHost> {
  return bootProcess(audioProcess(options), options.config, boot)
}
