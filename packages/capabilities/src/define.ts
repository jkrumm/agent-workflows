import type { z } from 'zod'
import type { Attribution, CallArm, Ctx, Usage } from './context.ts'

/**
 * The `x-cli` extension on each operation (concept §9). The Wave 3 generator reads it from the OpenAPI
 * document; flags come from the input schema's properties that are not positional.
 */
export interface CliSpec {
  /** Command path after `agw`, e.g. `['llm', 'summarize']`. Default: the id split on `.`. */
  command?: string[]
  /** Input properties taken as positional arguments, in order. Default: none. */
  positional?: string[]
  /** Input property read from stdin when it is not given as an argument or flag. */
  stdin?: string
  /**
   * Default: false. True: the CLI takes the `stdin` property from stdin only and refuses it as a flag value, for a private
   * text, which argv would show in the process list. HTTP and in-process calls are as for any property.
   */
  stdinOnly?: boolean
  /**
   * A boolean input property: when the CLI gets it as true, it reads the `stdin` property from stdin (`agw vault write
   * <path> --stdin`), as it would for `-`. HTTP and in-process calls are as for any property.
   */
  stdinFlag?: string
  /**
   * Input properties holding a directory of the caller's, each with the environment variable the CLI takes it from when
   * no flag gives it; the CLI sends it as an absolute path (the host's working directory and environment are not the
   * caller's). HTTP and in-process calls are as for any property.
   */
  envPaths?: Record<string, string>
  /** Default: false. */
  mutating?: boolean
  /**
   * A boolean input property of a mutating command that the CLI sets from `--commit`. Such a command is never refused for a
   * missing `--commit`: without it the property is false and the operation is a dry run that changes nothing. Workflows only.
   */
  commitField?: string
  /** Default: `plain`. */
  defaultFormat?: 'plain' | 'json'
  /** Dotted path into the output printed in `plain` format. */
  plainField?: string
  /** What the operation is. Default: `capability`; the host's workflow and run operations set the others. */
  kind?: CliKind
  /** The command that continues a long operation (`agw run wait <runId>`); workflows only. */
  resume?: CliResume
  /** Default: false. True: no CLI command (its answer is not for a terminal, e.g. megabytes of base64); the operation stays on HTTP and in process. The CLI lists it under `hidden` in `agw schema`. Its `command` is still checked for uniqueness: the host's `assertCommands` covers every capability, hidden or not. */
  hidden?: boolean
  /** Input properties the host reads as typed: the CLI does not turn a `--since 3d` among them into an instant. Workflows only. */
  typedFlags?: string[]
  /** Default: false. True: a command only a server calls (the factory's seats), never an agent session. It stays a command; `agw schema --index` leaves it out unless `--all`. */
  serverOnly?: boolean
}

export type CliKind = 'capability' | 'workflow' | 'run'

export interface CliResume {
  command: string[]
  positional: string[]
}

/** The `x-cli` block as emitted: every default filled in. */
export type ResolvedCliSpec = Required<
  Pick<CliSpec, 'command' | 'positional' | 'mutating' | 'defaultFormat' | 'kind'>
> &
  Pick<
    CliSpec,
    | 'stdin'
    | 'stdinOnly'
    | 'stdinFlag'
    | 'commitField'
    | 'plainField'
    | 'resume'
    | 'hidden'
    | 'serverOnly'
    | 'typedFlags'
    | 'envPaths'
  >

export interface RouteSpec {
  /** Default: `POST`. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Default: the id with dots as slashes, e.g. `/llm/summarize`. */
  path?: `/${string}`
}

export interface CapabilityDefinition<I extends z.ZodObject, O extends z.ZodType> {
  /** Dotted, lowercase: `llm.summarize`. Names the HTTP path, the CLI command and the operation. */
  id: string
  summary: string
  input: I
  output: O
  cli?: CliSpec
  route?: RouteSpec
  /**
   * True: the capability is not served. It is out of the HTTP router, the OpenAPI document, the CLI and the host's
   * `cap.<id>` runs; `registry.call` from a workflow step (and the capability's own `call`) still work. For a metered
   * seat whose guards (lint, review, the keep gate) live in the workflow that calls it, so no door caller reaches it bare.
   */
  internal?: true
  /** A plain function; it never sees the HTTP framework. Throw `fail(code, …)` for typed errors. */
  handler: (input: z.output<I>, ctx: Ctx) => Promise<z.input<O>> | z.input<O>
}

/** Structurally a runtime step's scope: a step body can pass its scope as is, and its attribution and arm come along. */
export interface CallOptions {
  signal?: AbortSignal
  addUsage?: (usage: Usage) => void
  /** The calling step, sent to the gateway on every model call the capability makes. */
  attribution?: Attribution
  /** The calling run's arm: the capability resolves its routes with `arm.routes`. */
  arm?: CallArm
}

/** A typed function defined once, exposed as import (`call`), HTTP (the registry's router) and CLI (`x-cli`). */
export interface Capability<
  Id extends string = string,
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodType = z.ZodType,
> extends CapabilityDefinition<I, O> {
  id: Id
  cli: ResolvedCliSpec
  route: Required<RouteSpec>
  /** In-process call through the same validation, typed errors and middleware as HTTP. */
  call: (input: z.input<I>, options?: CallOptions) => Promise<z.output<O>>
}

const ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/

export function resolveDefinition<I extends z.ZodObject, O extends z.ZodType>(
  def: CapabilityDefinition<I, O>,
): Pick<Capability, 'cli' | 'route'> {
  if (!ID_PATTERN.test(def.id))
    throw new Error(`capability id "${def.id}" must be dotted lowercase, e.g. "llm.summarize"`)
  const properties = Object.keys(def.input.shape)
  const named = [
    ...(def.cli?.positional ?? []),
    ...(def.cli?.stdin ? [def.cli.stdin] : []),
    ...(def.cli?.stdinFlag ? [def.cli.stdinFlag] : []),
    ...Object.keys(def.cli?.envPaths ?? {}),
  ]
  for (const name of named) {
    if (!properties.includes(name))
      throw new Error(`capability ${def.id}: cli names "${name}", not a property of its input`)
  }
  if (def.cli?.stdinOnly && (!def.cli.stdin || def.cli.positional?.includes(def.cli.stdin)))
    throw new Error(`capability ${def.id}: stdinOnly needs a stdin property that is not positional`)
  if (def.cli?.stdinFlag && (!def.cli.stdin || def.cli.positional?.includes(def.cli.stdinFlag)))
    throw new Error(`capability ${def.id}: stdinFlag needs a stdin property and must not be positional`)
  return {
    cli: {
      command: def.cli?.command ?? def.id.split('.'),
      positional: def.cli?.positional ?? [],
      mutating: def.cli?.mutating ?? false,
      defaultFormat: def.cli?.defaultFormat ?? 'plain',
      kind: def.cli?.kind ?? 'capability',
      ...(def.cli?.resume ? { resume: def.cli.resume } : {}),
      ...(def.cli?.stdin ? { stdin: def.cli.stdin } : {}),
      ...(def.cli?.stdinOnly ? { stdinOnly: true } : {}),
      ...(def.cli?.stdinFlag ? { stdinFlag: def.cli.stdinFlag } : {}),
      ...(def.cli?.envPaths ? { envPaths: def.cli.envPaths } : {}),
      ...(def.cli?.plainField ? { plainField: def.cli.plainField } : {}),
      ...(def.cli?.hidden ? { hidden: true } : {}),
      ...(def.cli?.serverOnly ? { serverOnly: true } : {}),
    },
    route: {
      method: def.route?.method ?? 'POST',
      path: def.route?.path ?? (`/${def.id.split('.').join('/')}` as const),
    },
  }
}
