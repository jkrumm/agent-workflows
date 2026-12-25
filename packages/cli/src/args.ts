import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { usage } from './exit.ts'
import type { Command, Field, Schema } from './spec.ts'
import { isWhenFlag, parseWhen } from './when.ts'

export const BIN = 'agw'

export interface Globals {
  format?: 'json' | 'plain'
  commit: boolean
  idempotencyKey?: string
  /** `--wait` / `--budget`: seconds this call waits on a run, over `AGW_WAIT_BUDGET_S`. */
  waitS?: number
  help: boolean
}

export interface Parsed {
  values: Record<string, unknown>
  globals: Globals
}

/** `scalar` is a union of scalars: the string passes through and the host validates it. */
type FieldType = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'scalar' | 'json' | 'any'

const SCALARS = ['string', 'number', 'integer', 'boolean']
const notNull = (s: Schema) => s.type !== 'null'

function unionType(types: FieldType[]): FieldType {
  if (types.every((t) => t === 'enum')) return 'enum'
  if (types.includes('json')) return 'json'
  return types.includes('any') ? 'any' : 'scalar'
}

function fieldType(schema: Schema): FieldType {
  if (Array.isArray(schema.enum) || schema.const !== undefined) return 'enum'
  const variants = (schema.anyOf ?? schema.oneOf)?.filter(notNull)
  if (variants) {
    const [only] = variants
    if (variants.length === 1 && only) return fieldType(only)
    return variants.length ? unionType(variants.map(fieldType)) : 'any'
  }
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(
    (t): t is string => typeof t === 'string' && t !== 'null',
  )
  const [type] = types
  if (type === undefined) return 'any'
  if (types.length > 1) return types.every((t) => SCALARS.includes(t)) ? 'scalar' : 'json'
  return SCALARS.includes(type) ? (type as FieldType) : 'json'
}

function enumValues(schema: Schema): unknown[] {
  if (Array.isArray(schema.enum)) return schema.enum
  if (schema.const !== undefined) return [schema.const]
  return (schema.anyOf ?? schema.oneOf)?.filter(notNull).flatMap(enumValues) ?? []
}

/** A positional that is an array of strings takes every argument from its place on: `agw image-sheet a.png b.svg`. */
const isStringList = (schema: Schema): boolean =>
  schema.type === 'array' && (schema.items as Schema | undefined)?.type === 'string'

function typeLabel(field: Field): string {
  if (isStringList(field.schema)) return 'string list'
  const type = fieldType(field.schema)
  if (type === 'enum') return enumValues(field.schema).map(String).join('|')
  return type === 'any' || type === 'scalar' ? 'value' : type
}

const isBoolean = (field: Field) => fieldType(field.schema) === 'boolean'

function parseBoolean(label: string, raw: string): boolean {
  if (raw !== 'true' && raw !== 'false') throw usage(`${label} must be true or false, got: ${raw}`)
  return raw === 'true'
}

/** The host is another process: a `cwd` it receives must not depend on the caller's working directory. */
const pathAware = (field: Field, raw: string) => (field.name === 'cwd' && raw !== '' ? resolve(raw) : raw)

/**
 * A string list takes a JSON array, `@file` (its JSON), or a plain value split on commas: `--context-runs a,b`. The flag
 * may be repeated (`--images a --images b`).
 */
function stringList(raw: string, label: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
  } catch {
    // not JSON: a plain value, split below
  }
  const refuse = () =>
    usage(
      `${label} must be a JSON array, comma-separated values, or @file, got: ${raw}`,
      `${BIN} schema <command…> prints the input schema`,
    )
  if (raw.startsWith('@')) {
    const file = jsonFile(label, raw.slice(1))
    if (!file.found) throw refuse()
    return file.value
  }
  if (/^\s*[[{]/.test(raw)) throw refuse()
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (items.length === 0) throw refuse()
  return items
}

export function coerce(field: Field, raw: string, label = `--${field.flag}`): unknown {
  if (isStringList(field.schema)) return stringList(raw, label)
  const bad = (why: string) => usage(`${label} ${why}, got: ${raw}`, `${BIN} schema <command…> prints the input schema`)
  switch (fieldType(field.schema)) {
    case 'string':
      return isWhenFlag(field.name) && !field.typed ? parseWhen(raw) : pathAware(field, raw)
    case 'scalar':
      return raw
    case 'number':
    case 'integer': {
      const n = Number(raw)
      const integer = fieldType(field.schema) === 'integer'
      if (raw.trim() === '' || !Number.isFinite(n) || (integer && !Number.isInteger(n)))
        throw bad(integer ? 'must be an integer' : 'must be a number')
      return n
    }
    case 'boolean':
      return parseBoolean(label, raw)
    case 'enum': {
      const match = enumValues(field.schema).find((v) => String(v) === raw)
      if (match === undefined) throw bad(`must be one of ${typeLabel(field)}`)
      return match
    }
    case 'json': {
      try {
        return JSON.parse(raw)
      } catch {
        const file = jsonFile(label, raw.startsWith('@') ? raw.slice(1) : raw)
        if (file.found) return file.value
        throw bad('must be JSON or a JSON file')
      }
    }
    case 'any':
      try {
        return JSON.parse(raw)
      } catch {
        return raw
      }
  }
}

/**
 * A JSON flag's value that is not JSON but names a file: the file's JSON (`agw eval run review --arm arm.json` sends the
 * arm, never the path); a leading `@` is the curl form of the same (`--input @fixture.json`). Not found when no such file
 * exists; a file that is not JSON is a usage error naming the flag.
 */
function jsonFile(label: string, path: string): { found: true; value: unknown } | { found: false } {
  let text: string
  try {
    if (!statSync(path).isFile()) return { found: false }
    text = readFileSync(path, 'utf8')
  } catch {
    return { found: false }
  }
  try {
    return { found: true, value: JSON.parse(text) }
  } catch {
    throw usage(`${label}: ${path} is not a JSON file`)
  }
}

/** The flag that sets how long this call waits on a run: `--wait` on a workflow verb, `--budget` on `run wait`. */
export function waitFlag(command: Command): 'wait' | 'budget' | undefined {
  if (command.x.kind === 'workflow') return 'wait'
  return command.x.kind === 'run' && command.words.join(' ') === 'run wait' ? 'budget' : undefined
}

function globalFlags(command: Command): string[] {
  const wait = waitFlag(command)
  return [
    'format',
    ...(command.x.mutating ? ['commit'] : []),
    ...(command.x.kind === 'workflow' || command.x.mutating ? ['idempotency-key'] : []),
    ...(wait ? [wait] : []),
  ]
}

/** `x-cli.commitField` is no flag of its own: `--commit` is the one way to set it. */
const flagFields = (command: Command) =>
  command.fields.filter((f) => !command.x.positional.includes(f.name) && f.name !== command.x.commitField)

function validFlags(command: Command): string[] {
  return [
    ...flagFields(command).flatMap((f) => (isBoolean(f) ? [f.flag, `no-${f.flag}`] : [f.flag])),
    ...globalFlags(command),
    'help',
  ].map((f) => `--${f}`)
}

/** The last positional of a command, when it is a string list. */
const variadicField = (command: Command): Field | undefined => {
  const last = command.fields.find((f) => f.name === command.x.positional.at(-1))
  return last && isStringList(last.schema) ? last : undefined
}

function stdinNote(command: Command, f: Field): string {
  const flag = command.fields.find((field) => field.name === command.x.stdinFlag)
  if (flag)
    return `read from stdin with --${flag.flag}${command.x.stdinOnly ? ', never a value on the command line' : ''}`
  if (command.x.stdinOnly) return 'read from stdin only, never a value on the command line'
  return f.required ? 'read from stdin when omitted' : 'pass - to read from stdin'
}

const flagSyntax = (f: Field) => (isBoolean(f) ? `--${f.flag}|--no-${f.flag}` : `--${f.flag} <${typeLabel(f)}>`)

export function usageLine(command: Command): string {
  const positional = command.x.positional.map((name) => {
    const field = command.fields.find((f) => f.name === name)
    const label = field?.required && command.x.stdin !== name ? `<${name}>` : `[${name}]`
    return field && field === variadicField(command) ? `${label}...` : label
  })
  const stdinOnly = command.x.stdinOnly ? command.x.stdin : undefined
  const flags = flagFields(command)
    .filter((f) => f.name !== stdinOnly)
    .map((f) => (f.required ? flagSyntax(f) : `[${flagSyntax(f)}]`))
  const globalSyntax: Record<string, string> = {
    format: '[--format json|plain]',
    commit: '[--commit]',
    'idempotency-key': '[--idempotency-key <key>]',
    wait: '[--wait <seconds>]',
    budget: '[--budget <seconds>]',
  }
  const globals = globalFlags(command).map((g) => globalSyntax[g] as string)
  const piped = stdinOnly ? [`< ${stdinOnly}`] : []
  return [BIN, ...command.words, ...positional, ...flags, ...globals, ...piped].join(' ')
}

/** A text command whose answer can be cut: names the cap and where the cut is reported. */
function capNote(command: Command): string {
  const cap = command.fields.find((f) => f.flag === 'max-chars')
  const answer = command.x.kind === 'workflow' ? command.output?.properties?.output : command.output
  if (!cap || !answer?.properties?.truncated) return ''
  const limits = [
    cap.schema.default !== undefined ? `default ${String(cap.schema.default)}` : '',
    typeof cap.schema.maximum === 'number' ? `max ${String(cap.schema.maximum)}` : '',
  ].filter(Boolean)
  return `text is cut at --max-chars (${limits.join(', ')}); a cut answer says so on stderr, so no head or tail is needed: raise --max-chars to read more`
}

/** `below`: the commands that could sit under this one; their next words are listed as its subcommands. */
export function helpText(command: Command, below: Command[] = []): string {
  const lines = [`usage: ${usageLine(command)}`, '']
  if (command.summary) lines.push(command.summary)
  if (command.description) lines.push(command.description)
  const describe = (f: Field, label: string) => {
    const facts = [
      isBoolean(f) ? '' : typeLabel(f),
      f.required ? 'required' : '',
      f.schema.default !== undefined ? `default ${JSON.stringify(f.schema.default)}` : '',
      typeof f.schema.maximum === 'number' ? `max ${f.schema.maximum}` : '',
      command.x.stdin === f.name ? stdinNote(command, f) : '',
    ].filter(Boolean)
    return `  ${label.padEnd(22)} ${facts.join(', ')}${f.schema.description ? ` — ${f.schema.description}` : ''}`
  }
  const positional = command.fields.filter((f) => command.x.positional.includes(f.name))
  if (positional.length)
    lines.push(
      '',
      'arguments:',
      ...positional.map((f) => describe(f, f === variadicField(command) ? `<${f.name}>...` : `<${f.name}>`)),
    )
  const flags = flagFields(command)
  if (flags.length)
    lines.push(
      '',
      'flags:',
      ...flags.map((f) => describe(f, isBoolean(f) ? `--${f.flag}, --no-${f.flag}` : `--${f.flag}`)),
    )
  const notes = [
    command.x.mutating && !command.x.commitField ? 'mutating: needs --commit when stdin is not a TTY' : '',
    command.x.commitField ? 'mutating: without --commit it is a dry run that changes nothing' : '',
    waitFlag(command)
      ? `waits up to --${waitFlag(command)} <seconds> (else AGW_WAIT_BUDGET_S, default 110 s), then exits 10 with one resume command sized to the workflow's typical wall time`
      : '',
    capNote(command),
  ].filter(Boolean)
  const n = command.words.length
  const subcommands = [
    ...new Set(
      below
        .filter((c) => c.words.length > n && command.words.every((w, i) => c.words[i] === w))
        .map((c) => c.words[n] as string),
    ),
  ].sort()
  if (subcommands.length) notes.push(`subcommands: ${subcommands.join('|')}`)
  if (notes.length) lines.push('', ...notes)
  return `${lines.join('\n')}\n`
}

export function parseArgs(command: Command, tokens: string[]): Parsed {
  const byFlag = new Map(flagFields(command).map((f) => [f.flag, f]))
  const globals = new Set(globalFlags(command))
  const parsed: Parsed = { values: {}, globals: { commit: false, help: false } }
  const positional: string[] = []
  const unknown = (token: string) =>
    usage(`unknown flag ${token}`, `valid flags: ${validFlags(command).join(' ')}`, true)

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string
    if (token === '--') {
      positional.push(...tokens.slice(i + 1))
      break
    }
    if (token === '-h' || token === '--help') {
      parsed.globals.help = true
      continue
    }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token !== '-' && Number.isNaN(Number(token))) throw unknown(token)
      positional.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const name = eq < 0 ? token.slice(2) : token.slice(2, eq)
    const inline = eq < 0 ? undefined : token.slice(eq + 1)
    const value = (): string => {
      if (inline !== undefined) return inline
      const next = tokens[i + 1]
      if (next === undefined) throw usage(`--${name} needs a value`, `usage: ${usageLine(command)}`)
      i++
      return next
    }
    if (globals.has(name)) {
      if (name === 'commit') parsed.globals.commit = inline === undefined || parseBoolean('--commit', inline)
      else if (name === 'idempotency-key') parsed.globals.idempotencyKey = value()
      else if (name === 'wait' || name === 'budget') {
        const raw = value()
        const seconds = Number(raw)
        if (raw.trim() === '' || !Number.isFinite(seconds) || seconds < 0)
          throw usage(`--${name} must be a number of seconds, got: ${raw}`)
        parsed.globals.waitS = seconds
      } else {
        const format = value()
        if (format !== 'json' && format !== 'plain') throw usage(`--format must be json or plain, got: ${format}`)
        parsed.globals.format = format
      }
      continue
    }
    const field = byFlag.get(name)
    const negated = !field && name.startsWith('no-') ? byFlag.get(name.slice(3)) : undefined
    if (negated && isBoolean(negated) && inline === undefined) {
      parsed.values[negated.name] = false
      continue
    }
    if (!field) throw unknown(token)
    const coerced = coerce(field, isBoolean(field) && inline === undefined ? 'true' : value())
    const earlier = parsed.values[field.name]
    // A repeated list flag adds to the earlier values; every other flag keeps the last one.
    parsed.values[field.name] =
      isStringList(field.schema) && earlier !== undefined ? [earlier, coerced].flat() : coerced
  }
  if (parsed.globals.help) return parsed

  const names = command.x.positional
  const list = variadicField(command)
  const single = list ? names.length - 1 : names.length
  if (!list && positional.length > names.length) {
    throw usage(`unexpected argument '${positional[names.length]}'`, `usage: ${usageLine(command)}`)
  }
  positional.slice(0, single).forEach((raw, i) => {
    const field = command.fields.find((f) => f.name === names[i])
    if (field) parsed.values[field.name] = coerce(field, raw, `<${field.name}>`)
  })
  if (list && positional.length > single) parsed.values[list.name] = positional.slice(single)
  return parsed
}

const MAX_DECODES = 8

/**
 * `.` and `..` in a path segment would address another route, in any encoding: decode until stable,
 * checking after every step. Encoding nested deeper than the bound is refused outright.
 */
function unsafeSegment(value: string): boolean {
  let current = value
  for (let i = 0; i < MAX_DECODES; i++) {
    if (current === '.' || current === '..') return true
    if (!current.includes('%')) return false
    try {
      current = decodeURIComponent(current)
    } catch {
      return false
    }
  }
  return current === '.' || current === '..' || current.includes('%')
}

/** Run after stdin is read, so a property that came from stdin counts as given. */
export function assertValues(command: Command, values: Record<string, unknown>): void {
  const label = (f: Field) => (command.x.positional.includes(f.name) ? `<${f.name}>` : `--${f.flag}`)
  const missing = command.fields.filter((f) => f.required && values[f.name] === undefined)
  if (missing.length) {
    const stdin = missing.some((f) => f.name === command.x.stdin) ? ` (or pipe ${command.x.stdin} on stdin)` : ''
    throw usage(`missing ${missing.map(label).join(', ')}${stdin}`, `usage: ${usageLine(command)}`, true)
  }
  const unsafe = unsafePathField(command, values)
  if (unsafe) {
    throw usage(
      `${label(unsafe)} must not be '.', '..' or percent-encoded more than 8 deep, got: ${String(values[unsafe.name])}`,
    )
  }
}

/** The first path parameter whose value would address another route, if any. */
export function unsafePathField(command: Command, values: Record<string, unknown>): Field | undefined {
  return command.fields.find((f) => {
    const value = values[f.name]
    return (
      f.in === 'path' && value !== undefined && unsafeSegment(typeof value === 'string' ? value : JSON.stringify(value))
    )
  })
}

export function coerceStdin(command: Command, text: string): unknown {
  const field = command.fields.find((f) => f.name === command.x.stdin)
  if (!field) return text
  const type = fieldType(field.schema)
  return type === 'string' || type === 'scalar' || type === 'any' ? text : coerce(field, text.trim(), 'stdin')
}
