import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import {
  assertValues,
  BIN,
  coerceStdin,
  helpText,
  type Parsed,
  parseArgs,
  unsafePathField,
  usageLine,
  waitFlag,
} from './args.ts'
import { type Env, waitBudgetS } from './config.ts'
import { AgwError, EXIT, EXIT_MEANING, type ExitKind, usage } from './exit.ts'
import { type Host, MAX_WAIT_S, pause, type Reply, Unreachable } from './host.ts'
import { Platform } from './platform.ts'
import { adviceFor } from './pending.ts'
import { type Command, nextWords, resolveCommand, type Schema, waitPlan } from './spec.ts'

export interface Io {
  env: Env
  stdinIsTTY: boolean
  stdoutIsTTY: boolean
  readStdin: () => Promise<string>
  out: (text: string) => void
  err: (text: string) => void
}

interface RunState {
  runId?: unknown
  status?: unknown
  error?: { kind?: unknown; message?: unknown }
  [key: string]: unknown
}

const SCHEMA_HELP = `usage: ${BIN} schema [command…] [--index [group…] [--all]] [--refresh] [--exit-codes] [--format json|plain]

Offline: reads the cached contract; fetches one only when there is none.
  ${BIN} schema                 every command, the contract sha, skipped operations with their reason, and hidden ones
  ${BIN} schema <command…>      that operation's input schema, output schema and x-cli
  ${BIN} schema --index [group…]
                            one line per command, \`command<TAB>summary\`, sorted; nothing else, so it pastes into a prompt.
                            Group arguments (the first word of a command) keep only those groups; an unknown group exits 2.
                            Commands only a server calls (\`x-cli.serverOnly\`) are left out
  --all                     with --index: every command, server-only ones too
  --format json             with --index: the same rows as an array of {command, summary}
  --refresh                 fetch the host's contract first
  --exit-codes              the exit-code table; needs neither a cache nor a host
`

const TERMINAL = new Set(['done', 'failed', 'cancelled'])

interface Call {
  command: Command
  parsed: Parsed
  values: Record<string, unknown>
}

/** A 412 on the first request of a command: nothing ran, so refresh and retry once is safe. */
class StaleContract extends Error {
  constructor(
    readonly mismatch: AgwError,
    /** The process that answered 412: its contract, and only its, is fetched again. */
    readonly host: Host,
  ) {
    super(mismatch.message)
  }
}

/** A usage error a stale cache explains, when the refresh that would have settled it failed: the reason is in the message. */
const unrefreshed = (error: AgwError, refresh: string) =>
  new AgwError('usage', `${error.message} (the cached contract could not be refreshed: ${refresh})`, {
    hint: error.hint,
    details: { ...error.details, refresh },
  })

/** `-h` or `--help` among the arguments (not after `--`): the same rule `parseArgs` applies. */
const wantsHelp = (argv: string[]) => {
  const end = argv.indexOf('--')
  return (end < 0 ? argv : argv.slice(0, end)).some((word) => word === '-h' || word === '--help')
}

/** A 5xx answer (the boot-time 503 "runtime not open" included): the host failed, not the request. */
const serverFailure = (error: AgwError) => typeof error.details.status === 'number' && error.details.status >= 500

/** First wait after a failed poll; it doubles per consecutive failure up to {@link MAX_BACKOFF_MS}. */
const BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 10_000

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)

function dig(value: unknown, path: string): unknown {
  let node = value
  for (const key of path.split('.')) {
    node = node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined
  }
  return node
}

/**
 * `--format plain` prints `x-cli.plainField`, a dotted path. A capability answers its output directly, so the path starts
 * at the response. A workflow answers a run envelope (`runId`, `status`, `output`, ...) and its path starts at `.output`,
 * but only once the run is done: a pending, failed or cancelled answer has no output to print, and keeps the whole state.
 */
function render(body: unknown, format: 'json' | 'plain', command: Command): string {
  if (format === 'json') return JSON.stringify(body)
  const done = (body as { status?: unknown } | null)?.status === 'done'
  const root = command.x.kind === 'workflow' && done ? (body as { output?: unknown }).output : body
  const field = command.x.plainField ? dig(root, command.x.plainField) : undefined
  if (typeof field === 'string') return field
  return JSON.stringify(field ?? body, null, 2)
}

/**
 * Plain output of a text command that was cut: one line on stderr (stdout stays the text, so it can be redirected into a
 * file) saying so, at what size, and how to read more. Empty when nothing was cut or the command has no `--max-chars`.
 */
function cutNote(command: Command, body: unknown, values: Record<string, unknown>): string | undefined {
  const cap = command.fields.find((f) => f.flag === 'max-chars')
  const answer = command.x.kind === 'workflow' ? (body as { output?: unknown } | null)?.output : body
  if (!cap || (answer as { truncated?: unknown } | null)?.truncated !== true) return undefined
  const used = values[cap.name] ?? cap.schema.default
  const max = typeof cap.schema.maximum === 'number' ? ` (max ${cap.schema.maximum})` : ''
  return `${BIN}: output cut${used === undefined ? '' : ` at ${String(used)} characters`}; --max-chars <n> reads more${max}, no head or tail needed`
}

class Runner {
  readonly platform: Platform
  #stdin: Promise<string> | undefined
  #key: string | undefined
  /** When the wait of this call ends (epoch ms), set by its first request. */
  #deadline: number | undefined

  constructor(readonly io: Io) {
    this.platform = new Platform(io.env, (text) => io.err(text))
  }

  private get host(): Host {
    return this.platform.host
  }

  private stdin(): Promise<string> {
    this.#stdin ??= this.io.readStdin()
    return this.#stdin
  }

  async dispatch(argv: string[]): Promise<number> {
    const [first, ...rest] = argv
    if (first === 'schema') return this.schema(rest)
    if (first === undefined || first === '--help' || first === '-h') return this.topHelp()

    await this.platform.load()
    // Help is printed from the contract and sends no request, so no `x-agw-contract` check can tell that the cache is
    // stale (a command added, a flag added or dropped since it was written): ask every process first, keep a cache if
    // its process cannot answer. Every other command carries the sha, and a stale one is a 412 that refreshes and retries.
    if (wantsHelp(argv)) await this.freshen()
    if (this.groupHelp(argv)) return EXIT.ok
    let call: Call
    try {
      call = await this.unconflicted(argv, await this.prepareFresh(argv))
    } catch (error) {
      // A group the cache did not know yet: prepareFresh refreshed it.
      if (error instanceof AgwError && this.groupHelp(argv)) return EXIT.ok
      throw error
    }
    const conflict = this.platform.conflictError(call.command)
    if (call.parsed.globals.help) {
      this.io.out(helpText(call.command, this.platform.commands))
      const note = conflict ? `${conflict.message}; it does not run (${conflict.hint})` : this.unavailable(call.command)
      if (note) this.io.out(`\n(${note})\n`)
      return EXIT.ok
    }
    if (conflict) throw conflict
    try {
      return await this.execute(call)
    } catch (error) {
      if (!(error instanceof StaleContract)) throw error
      return this.retryAfterMismatch(argv, error)
    }
  }

  /**
   * `agw <group>` and `agw <group> --help`, a group being the first words of commands that are not a command
   * themselves: one `command<TAB>summary` line per command below it, exit 0. Not a group: nothing printed.
   */
  private groupHelp(argv: string[]): boolean {
    const words = argv.filter((w) => w !== '-h' && w !== '--help')
    if (!words.length || words.some((w) => w.startsWith('-'))) return false
    if (resolveCommand(this.platform.commands, words)) return false
    const below = this.platform.commands
      .filter(
        (c) => c.x.serverOnly !== true && c.words.length > words.length && words.every((w, i) => c.words[i] === w),
      )
      .sort((a, b) => (a.words.join(' ') < b.words.join(' ') ? -1 : 1))
    if (!below.length) return false
    const width = Math.max(...below.map((c) => c.words.join(' ').length))
    this.io.out(
      [
        `usage: ${BIN} ${words.join(' ')} <command> [args] [--help]`,
        '',
        ...below.map((c) => `  ${c.words.join(' ').padEnd(width)}  ${c.summary}`),
        '',
        `${BIN} ${words.join(' ')} <command> --help shows its flags`,
        '',
      ].join('\n'),
    )
    return true
  }

  /** Fetches each contract once per call; a process that cannot answer (down, no secret) leaves its cached one in use. */
  private async freshen(): Promise<void> {
    await this.platform.freshen()
  }

  /** Why the process that declares this command could not be asked for its contract, when it is not the host. */
  private unavailable(command: Command): string | undefined {
    const owners = this.platform.owners(command).filter((d) => d.host !== this.host)
    const down = owners.filter((d) => this.platform.failure(d.host) !== undefined)
    if (!down.length || down.length < this.platform.owners(command).length) return undefined
    return down.map((d) => `unavailable: ${this.platform.failure(d.host)}`).join('; ')
  }

  /** argv → command and input values. Every check here runs before anything is sent. */
  private async prepare(argv: string[]): Promise<Call> {
    const hit = resolveCommand(this.platform.commands, argv)
    if (!hit) throw this.unknownCommand(argv)
    const { command } = hit
    const parsed = parseArgs(command, hit.rest)
    const values = { ...parsed.values }
    if (parsed.globals.help) return { command, parsed, values }
    // Only a required field is read implicitly: an inherited open pipe must not hang an optional one.
    // An optional one is read when given as `-`, the Unix marker for "from stdin", or when x-cli.stdinFlag is set.
    const stdinField = command.fields.find((f) => f.name === command.x.stdin)
    if (stdinField) {
      const given = values[stdinField.name]
      if (command.x.stdinOnly && given !== undefined && given !== '-') {
        // The value is not echoed: it is the private text.
        throw usage(
          `--${stdinField.flag} is read from stdin only: pipe it, a value on the command line shows in the process list`,
          `usage: ${usageLine(command)}`,
        )
      }
      const flagged = command.x.stdinFlag !== undefined && values[command.x.stdinFlag] === true
      const explicit = values[stdinField.name] === '-' || (flagged && values[stdinField.name] === undefined)
      const implicit = stdinField.required && values[stdinField.name] === undefined && !this.io.stdinIsTTY
      if (explicit || implicit) {
        const text = await this.stdin()
        if (text !== '') values[stdinField.name] = coerceStdin(command, text)
        else if (explicit) delete values[stdinField.name]
      }
    }
    for (const [name, variable] of Object.entries(command.x.envPaths ?? {})) {
      const given = values[name] ?? this.io.env[variable]?.trim()
      if (typeof given === 'string' && given !== '') values[name] = resolve(given)
    }
    assertValues(command, values)
    return { command, parsed, values }
  }

  /**
   * A stale cache explains any usage error (a new command, a new flag, a newly required field), so
   * the first one refreshes the document once and parses again.
   */
  private async prepareFresh(argv: string[]): Promise<Call> {
    try {
      return await this.prepare(argv)
    } catch (error) {
      if (!(error instanceof AgwError) || !error.stale) throw error
      // Already fetched this call (a help call, or no cache to start with): nothing more to try, unless that failed.
      if (this.platform.allRefreshed) {
        const why = this.platform.failuresFor(argv)
        throw why ? unrefreshed(error, why) : error
      }
      try {
        await this.platform.refreshAll()
      } catch (refreshError) {
        throw unrefreshed(error, refreshError instanceof Error ? refreshError.message : String(refreshError))
      }
      try {
        return await this.prepare(argv)
      } catch (again) {
        const why = this.platform.failuresFor(argv)
        if (!(again instanceof AgwError) || !again.stale || !why) throw again
        throw unrefreshed(again, why)
      }
    }
  }

  /**
   * A conflict may only be two caches of different releases, and a command that fails on it sends nothing that could
   * answer 412: fetch every contract once and parse again, so only a conflict that still stands is one.
   */
  private async unconflicted(argv: string[], call: Call): Promise<Call> {
    if (!this.platform.conflict(call.command)) return call
    await this.freshen()
    return this.prepare(argv)
  }

  /**
   * One refresh per process: a deploy changes every contract, so a shared run command can meet a second stale one after
   * the first is refreshed. Only a process that answered 412 is fetched, and the same one stale twice is the error.
   */
  private async retryAfterMismatch(
    argv: string[],
    stale: StaleContract,
    refreshed: ReadonlySet<Host> = new Set(),
  ): Promise<number> {
    const { mismatch } = stale
    await this.platform.refreshProcess(stale.host)
    let call: Call
    try {
      call = await this.unconflicted(argv, await this.prepare(argv))
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      throw new AgwError('contract_mismatch', `${mismatch.message}; on the host's contract: ${why}`, {
        code: mismatch.code,
        hint: `${BIN} schema lists the host's commands`,
        details: mismatch.details,
      })
    }
    const conflict = this.platform.conflictError(call.command)
    if (conflict) throw conflict
    try {
      return await this.execute(call)
    } catch (error) {
      if (!(error instanceof StaleContract)) throw error
      const seen = new Set(refreshed).add(stale.host)
      if (seen.has(error.host)) throw error.mismatch
      return this.retryAfterMismatch(argv, error, seen)
    }
  }

  private unknownCommand(argv: string[]): AgwError {
    const { prefix, options } = nextWords(this.platform.commands, argv)
    const words = argv.filter((w) => !w.startsWith('-'))
    const message =
      prefix.length === words.length
        ? `incomplete command '${words.join(' ')}'`
        : `unknown command '${words.join(' ')}'`
    const hint = options.length
      ? `${[BIN, ...prefix].join(' ')} ${options.join('|')}`
      : `${BIN} schema lists the commands`
    return new AgwError('usage', message, { hint, stale: true })
  }

  private async execute({ command, parsed, values }: Call): Promise<number> {
    const { io } = this
    const { commitField } = command.x
    if (command.x.mutating && !commitField && !parsed.globals.commit && !io.stdinIsTTY) {
      throw new AgwError('confirmation_required', `${command.words.join(' ')} changes state; nothing was sent`, {
        hint: `re-run with --commit: ${usageLine(command)}`,
      })
    }
    // A start or a mutation may land even when its answer is lost: it always carries a key, so a retry is safe.
    const startsWork = command.x.kind === 'workflow' || command.x.mutating
    if (startsWork) this.#key ??= parsed.globals.idempotencyKey ?? randomUUID()
    const format = parsed.globals.format ?? (io.stdoutIsTTY ? command.x.defaultFormat : 'json')
    const emit = (body: unknown) => {
      io.out(`${render(body, format, command)}\n`)
      const cut = format === 'plain' ? cutNote(command, body, values) : undefined
      if (cut) io.err(`${cut}\n`)
    }
    const plan = waitPlan(this.platform.commands, command)
    const budgetS = parsed.globals.waitS ?? waitBudgetS(io.env)
    // From the first request of this call: a restart, another process and a 412 repeat all spend the same budget.
    const deadline = (this.#deadline ??= Date.now() + budgetS * 1000)

    let reply: Reply
    // The process that answered the start: the wait loop stays on it, so a run is followed where it was started.
    let owner: Host
    try {
      const input = commitField ? { ...values, [commitField]: parsed.globals.commit } : values
      ;({ reply, host: owner } = await this.platform.call(command, input, {
        ...(startsWork ? { idempotencyKey: this.#key } : {}),
        ...(plan ? { waitS: Math.floor(budgetS), waitUntil: deadline } : {}),
      }))
    } catch (error) {
      if (!(error instanceof AgwError)) throw error
      if (error.kind === 'contract_mismatch') throw new StaleContract(error, this.platform.sentTo(error) ?? this.host)
      // The host already retried a refused connection, a lost answer and a 502/503/504 with this key for the restart
      // bound. What is left may have landed: the host can insert the run and then answer 500, or lose the answer.
      // A refused connection proves nothing was sent, so it carries no such hint.
      if (startsWork && !(error instanceof Unreachable) && (error.kind === 'network' || serverFailure(error))) {
        throw new AgwError(error.kind, error.message, {
          code: error.code,
          hint: `the run may have started; retry with --idempotency-key ${this.#key}`,
          details: { ...error.details, idempotencyKey: this.#key },
        })
      }
      throw error
    }
    if (!plan) {
      emit(reply.body)
      return EXIT.ok
    }

    let state = (reply.body ?? {}) as RunState
    const resume = plan.resume
    const resumeCommand = resume && owner.commands.find((c) => c.words.join(' ') === resume.command.join(' '))
    const resumeValues = Object.fromEntries((resume?.positional ?? []).map((name) => [name, state[name]]))
    const usable = (v: unknown) => (typeof v === 'string' && v !== '') || typeof v === 'number'
    if (
      reply.status === 202 &&
      (!resumeCommand || !resume?.positional.length || !Object.values(resumeValues).every(usable))
    ) {
      emit(state)
      throw new AgwError(
        'general',
        resumeCommand ? 'host returned no run id' : `host declared no resume command for ${command.words.join(' ')}`,
        {
          details: { status: reply.status },
        },
      )
    }
    // The resume values come from the host's reply: they get the same path check as argv, before any request.
    const unsafe = reply.status === 202 && resumeCommand ? unsafePathField(resumeCommand, resumeValues) : undefined
    if (unsafe) {
      emit(state)
      throw new AgwError('general', `host returned an unsafe ${unsafe.name}: ${String(resumeValues[unsafe.name])}`, {
        details: { status: reply.status, [unsafe.name]: resumeValues[unsafe.name] },
      })
    }
    const resumeWords = [
      BIN,
      ...(resume?.command ?? []),
      ...Object.values(resumeValues).map((v) => shellWord(String(v))),
    ]
    let interrupted: string | undefined
    let lastError: AgwError | undefined
    if (resumeCommand) {
      // After the first 202 the run lives on the host: a signal ends the wait, not the run, and still leaves its state.
      const stop = new AbortController()
      const handlers = (['SIGINT', 'SIGTERM'] as const).map((name) => {
        const handler = () => {
          interrupted ??= name
          stop.abort()
        }
        process.on(name, handler)
        return [name, handler] as const
      })
      try {
        ;({ reply, state, lastError } = await this.poll({
          owner,
          reply,
          state,
          resumeCommand,
          resumeValues,
          deadline,
          stop: stop.signal,
        }))
      } finally {
        for (const [name, handler] of handlers) process.off(name, handler)
      }
    }

    emit(state)
    const status = String(state.status)
    if (reply.status === 202 || !TERMINAL.has(status)) {
      const typicalWallS = typeof state.typicalWallS === 'number' ? state.typicalWallS : undefined
      const advice = adviceFor({ typicalWallS, waitedS: budgetS, interrupted })
      const budgeted = resumeCommand && waitFlag(resumeCommand) === 'budget'
      const resumeLine = (budgeted ? [...resumeWords, '--budget', String(advice.budgetS)] : resumeWords).join(' ')
      throw new AgwError('pending', `run ${String(state.runId)} ${advice.message}`, {
        hint: resumeLine,
        details: {
          runId: state.runId,
          status,
          budgetS,
          ...(typicalWallS === undefined ? {} : { typicalWallS }),
          ...(advice.needsS === undefined ? {} : { needsS: advice.needsS, runInBackground: true }),
          ...(interrupted ? { signal: interrupted } : {}),
          ...(lastError ? { lastError: lastError.message } : {}),
        },
      })
    }
    if (status === 'done') return EXIT.ok
    const reason = typeof state.error?.message === 'string' ? `: ${state.error.message}` : ''
    throw new AgwError('general', `run ${String(state.runId)} ${status}${reason}`, {
      details: { runId: state.runId, status, ...(state.error?.kind ? { errorKind: state.error.kind } : {}) },
    })
  }

  /**
   * Loops the resume command while the host answers 202, until the run ends, the deadline passes or `stop` aborts.
   * The run keeps going server-side, so a host that is down, booting (503), failing (5xx), rate limiting (429) or on
   * another contract (412: refreshed) is waited out with a backoff; only the deadline ends it, in a pending answer.
   * A 4xx (auth, not found) is final and thrown.
   */
  private async poll(loop: {
    owner: Host
    reply: Reply
    state: RunState
    resumeCommand: Command
    resumeValues: Record<string, unknown>
    deadline: number
    stop: AbortSignal
  }): Promise<{ reply: Reply; state: RunState; lastError?: AgwError }> {
    let { reply, state, resumeCommand } = loop
    let lastError: AgwError | undefined
    let failures = 0
    while (reply.status === 202 && !loop.stop.aborted) {
      const leftS = Math.floor((loop.deadline - Date.now()) / 1000)
      if (leftS < 1) break
      const started = Date.now()
      try {
        reply = await loop.owner.call(resumeCommand, loop.resumeValues, {
          waitS: Math.min(leftS, MAX_WAIT_S),
          signal: loop.stop,
          rideRestart: false, // this loop backs off against the run's own deadline
        })
      } catch (error) {
        if (loop.stop.aborted) break
        if (!(error instanceof AgwError) || !(await this.transient(error, loop.owner))) throw error
        lastError = error
        // The contract may have changed the resume command too: take it from the fresh document.
        resumeCommand =
          loop.owner.commands.find((c) => c.words.join(' ') === resumeCommand.words.join(' ')) ?? resumeCommand
        const backoff = Math.min(BACKOFF_MS * 2 ** failures++, MAX_BACKOFF_MS)
        const retryAfter = typeof error.details.retryAfterS === 'number' ? error.details.retryAfterS * 1000 : 0
        await pause(Math.min(Math.max(backoff, retryAfter), Math.max(0, loop.deadline - Date.now())), loop.stop)
        continue
      }
      failures = 0
      lastError = undefined
      state = (reply.body ?? {}) as RunState
      // A host that answers 202 at once must not be hammered.
      if (reply.status === 202) await pause(Math.max(0, 1000 - (Date.now() - started)), loop.stop)
    }
    return { reply, state, lastError }
  }

  /** A failure the wait outlasts: nothing about it says the run is gone. A 412 refreshes the owner's contract first. */
  private async transient(error: AgwError, owner: Host): Promise<boolean> {
    if (error.kind === 'contract_mismatch') {
      await owner.refresh().catch(() => undefined)
      return true
    }
    return error.kind === 'network' || error.kind === 'rate_limited' || serverFailure(error)
  }

  private async topHelp(): Promise<number> {
    for (const p of this.platform.processes) p.loadCache()
    await this.freshen()
    const commands = this.platform.commands
    const lines = [
      `${BIN} <command> [args] [--help]    ${BIN} schema [command…] [--refresh] [--exit-codes]`,
      '',
      ...commands.map((c) => `  ${usageLine(c)}${this.marker(c)}`),
    ]
    if (!commands.length) lines.push(`  (no cached contract; ${BIN} schema --refresh fetches it)`)
    for (const p of this.platform.secondaries) {
      const why = this.platform.failure(p)
      if (why !== undefined) lines.push(`  (process ${p.name} unavailable: ${why})`)
    }
    this.io.out(`${lines.join('\n')}\n`)
    return EXIT.ok
  }

  /** In the command list: a command no reachable process can serve, or one two processes claim. */
  private marker(command: Command): string {
    const conflict = this.platform.conflict(command)
    if (conflict) return `    [conflict: ${conflict.join(', ')}]`
    const owners = this.platform.owners(command)
    if (owners.some((d) => d.host === this.host)) return ''
    if (owners.every((d) => this.platform.failure(d.host) !== undefined))
      return `    [unavailable: ${owners.map((d) => d.host.name).join(', ')}]`
    return ''
  }

  private async schema(tokens: string[]): Promise<number> {
    const words: string[] = []
    let refresh = false
    let exitCodes = false
    let index = false
    let all = false
    let format: 'json' | 'plain' | undefined
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] as string
      if (token === '--help' || token === '-h') {
        this.io.out(SCHEMA_HELP)
        return EXIT.ok
      } else if (token === '--refresh') refresh = true
      else if (token === '--index') index = true
      else if (token === '--all') all = true
      else if (token === '--exit-codes') exitCodes = true
      else if (token === '--format' || token.startsWith('--format=')) {
        const value = token.includes('=') ? token.slice(9) : tokens[++i]
        if (value !== 'json' && value !== 'plain') throw usage(`--format must be json or plain, got: ${value}`)
        format = value
      } else if (token.startsWith('-'))
        throw usage(`unknown flag ${token}`, 'valid flags: --index --all --refresh --exit-codes --format --help')
      else words.push(token)
    }
    if (all && !index) throw usage('--all goes with --index', `${BIN} schema --index --all`)
    const print = (value: unknown) =>
      this.io.out(`${format === 'plain' ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`)

    if (exitCodes) {
      const table = (Object.keys(EXIT) as ExitKind[]).map((kind) => ({
        code: EXIT[kind],
        kind,
        meaning: EXIT_MEANING[kind],
      }))
      if (format === 'plain') this.io.out(`${table.map((r) => `${r.code}\t${r.kind}\t${r.meaning}`).join('\n')}\n`)
      else print({ exitCodes: table })
      return EXIT.ok
    }
    if (refresh) await this.platform.refreshAll()
    else await this.platform.load({ fetchMissing: true })

    if (index) return this.schemaIndex({ groups: words, all, format })

    const { multi } = this.platform
    // With one process the output is what it always was; with more, every entry names its process.
    const named = (host: Host) => (multi ? { process: host.name } : {})
    const declarations = this.platform.declarations()
    if (!words.length) {
      const skipped = this.platform.processes.flatMap((p) => p.skipped.map((s) => ({ ...named(p), ...s })))
      const hidden = this.platform.processes.flatMap((p) => p.hidden.map((h) => ({ ...named(p), ...h })))
      const conflicts = this.platform.commands.flatMap((c) => {
        const processes = this.platform.conflict(c)
        return processes ? [{ command: c.words.join(' '), processes }] : []
      })
      print({
        contractSha: this.host.sha,
        ...(multi
          ? {
              processes: this.platform.processes.map((p) => ({
                process: p.name,
                url: p.url,
                contractSha: p.sha,
                ...(this.platform.failure(p) === undefined ? {} : { unavailable: this.platform.failure(p) }),
              })),
            }
          : {}),
        ...(skipped.length ? { skipped } : {}),
        ...(hidden.length ? { hidden } : {}),
        ...(conflicts.length ? { conflicts } : {}),
        commands: declarations.map(({ host, command: c }) => ({
          ...named(host),
          command: c.words.join(' '),
          kind: c.x.kind,
          mutating: c.x.mutating,
          summary: c.summary,
          usage: usageLine(c),
        })),
      })
      return EXIT.ok
    }
    const exact = declarations.filter((d) => d.command.words.join(' ') === words.join(' '))
    if (exact.length === 1 && exact[0]) {
      print(this.describe(exact[0].command, exact[0].host))
      return EXIT.ok
    }
    // The same command from more than one process: every declaration, each naming its process.
    if (exact.length) {
      print(exact.map((d) => this.describe(d.command, d.host)))
      return EXIT.ok
    }
    const below = declarations.filter((d) => words.every((w, i) => d.command.words[i] === w))
    if (!below.length) {
      const { prefix, options } = nextWords(this.platform.commands, words)
      throw usage(
        `unknown command '${words.join(' ')}'`,
        options.length ? `${[BIN, 'schema', ...prefix].join(' ')} ${options.join('|')}` : `${BIN} schema`,
      )
    }
    print(below.map((d) => this.describe(d.command, d.host)))
    return EXIT.ok
  }

  /**
   * `agw schema --index [group…]`: one `command<TAB>summary` line per command and nothing else (no header, no JSON), or
   * the same rows as JSON. `x-cli.serverOnly` commands are left out unless `all`; hidden operations are no commands.
   */
  private schemaIndex({ groups, all, format }: { groups: string[]; all: boolean; format?: 'json' | 'plain' }): number {
    const commands = this.platform.commands
    const known = [...new Set(commands.map((c) => c.words[0] as string))].sort()
    const unknown = groups.filter((g) => !known.includes(g))
    if (unknown.length)
      throw usage(`unknown group ${unknown.map((g) => `'${g}'`).join(', ')}`, `groups: ${known.join(' ')}`)
    const rows = commands
      .filter((c) => (all || c.x.serverOnly !== true) && (!groups.length || groups.includes(c.words[0] as string)))
      .map((c) => ({ command: c.words.join(' '), summary: c.summary }))
      .sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0))
    if (!all && groups.length && !rows.length)
      throw usage(
        `${groups.join(', ')} only holds commands a server calls`,
        `${BIN} schema --index --all ${groups.join(' ')}`,
      )
    this.io.out(
      format === 'json' ? `${JSON.stringify(rows)}\n` : rows.map((r) => `${r.command}\t${r.summary}\n`).join(''),
    )
    return EXIT.ok
  }

  private describe(command: Command, host: Host) {
    const properties: Record<string, Schema> = {}
    for (const f of command.fields) {
      const at = command.x.positional.indexOf(f.name)
      properties[f.name] = { ...f.schema, ...(at >= 0 ? { 'x-positional': at } : { 'x-flag': `--${f.flag}` }) }
    }
    return {
      ...(this.platform.multi ? { process: host.name } : {}),
      command: command.words.join(' '),
      kind: command.x.kind,
      summary: command.summary,
      usage: usageLine(command),
      contractSha: host.sha,
      input: { type: 'object', properties, required: command.fields.filter((f) => f.required).map((f) => f.name) },
      output: command.output,
      'x-cli': command.x,
    }
  }
}

/** Runs one `agw` invocation; every failure becomes one JSON line on stderr and its exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await new Runner(io).dispatch(argv)
  } catch (error) {
    const failure =
      error instanceof AgwError
        ? error
        : new AgwError('general', error instanceof Error ? error.message : String(error))
    io.err(`${failure.toErrorLine()}\n`)
    return failure.exitCode
  }
}
