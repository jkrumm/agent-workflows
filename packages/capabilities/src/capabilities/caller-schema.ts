import { z } from 'zod'
import type { JsonSchema } from '../transports/json-schema.ts'

// A JSON Schema a caller sends, narrowed to what is enforced as written. zod's `fromJSONSchema` passes over what it does
// not know, so an answer could pass as "validated" against a keyword nobody read: anything outside this subset is refused
// before a model call. The narrowed form is both what the answer is checked against and what the wire's structured output
// is derived from, so every object is closed in both.

const SCALAR_TYPES = ['string', 'number', 'integer', 'boolean', 'null'] as const
const TYPES: readonly string[] = [...SCALAR_TYPES, 'object', 'array']
/** The formats zod enforces and both providers take. */
const FORMATS: readonly string[] = [
  'date',
  'date-time',
  'time',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]
/** Keywords that constrain values of one type, by that type; `integer` takes the `number` ones. */
const BY_TYPE: Record<string, readonly string[]> = {
  object: ['properties', 'required', 'additionalProperties'],
  array: ['items', 'minItems', 'maxItems'],
  string: ['format', 'minLength', 'maxLength', 'pattern'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
}
const CONSTRAINTS = Object.values(BY_TYPE).flat()
const ANNOTATIONS = ['description', 'title', '$schema']
const KNOWN = new Set(['type', 'enum', 'const', 'anyOf', ...ANNOTATIONS, ...CONSTRAINTS])
const COUNTS = ['minLength', 'maxLength', 'minItems', 'maxItems']

export class CallerSchemaError extends Error {}

const isRecord = (value: unknown): value is JsonSchema =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const typeOfValue = (value: unknown) => (value === null ? 'null' : typeof value)

const keywordsOf = (type: string): readonly string[] => BY_TYPE[type === 'integer' ? 'number' : type] ?? []

function narrow(node: unknown, path: string): JsonSchema {
  const refuse = (why: string) => new CallerSchemaError(`${path}: ${why}`)
  if (!isRecord(node)) throw refuse('a schema is a JSON object')
  for (const key of Object.keys(node)) {
    if (!KNOWN.has(key)) throw refuse(`keyword "${key}" is not supported`)
  }
  if (node.description !== undefined && typeof node.description !== 'string') throw refuse('description is a string')
  const annotation: JsonSchema = node.description === undefined ? {} : { description: node.description }
  const alone = (allowed: readonly string[], what: string) => {
    const extra = Object.keys(node).find((key) => !allowed.includes(key) && !ANNOTATIONS.includes(key))
    if (extra) throw refuse(`"${extra}" cannot stand beside ${what}`)
  }

  if (node.anyOf !== undefined) {
    alone(['anyOf'], 'anyOf')
    if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) throw refuse('anyOf is a non-empty array')
    return { ...annotation, anyOf: node.anyOf.map((child, i) => narrow(child, `${path}.anyOf[${i}]`)) }
  }

  const types = node.type === undefined ? [] : Array.isArray(node.type) ? node.type : [node.type]
  if (node.type !== undefined && (types.length === 0 || !types.every((t) => TYPES.includes(t as string)))) {
    throw refuse(`type is one of ${TYPES.join(', ')}`)
  }

  if (node.enum !== undefined || node.const !== undefined) {
    alone(['type', node.enum !== undefined ? 'enum' : 'const'], node.enum !== undefined ? 'enum' : 'const')
    const values = node.enum !== undefined ? node.enum : [node.const]
    if (!Array.isArray(values) || values.length === 0) throw refuse('enum is a non-empty array')
    for (const value of values) {
      const kind = typeOfValue(value)
      if (!['string', 'number', 'boolean', 'null'].includes(kind))
        throw refuse('enum and const hold strings, numbers, booleans and null only')
      const fits = types.includes(kind) || (types.includes('integer') && Number.isInteger(value))
      if (types.length > 0 && !fits) throw refuse(`the value ${JSON.stringify(value)} is not of the type beside it`)
    }
    return { ...annotation, ...(node.enum !== undefined ? { enum: values } : { const: node.const }) }
  }

  if (types.length === 0) throw refuse('a schema needs type, enum, const or anyOf')
  const names = types as string[]
  if (names.length > 1 && (names.includes('object') || names.includes('array'))) {
    throw refuse('a type list holds scalar types only; write a nullable object or array with anyOf')
  }
  const stray = CONSTRAINTS.find((key) => node[key] !== undefined && !names.some((t) => keywordsOf(t).includes(key)))
  if (stray) throw refuse(`"${stray}" does not constrain type ${names.join(', ')}`)

  const branches = names.map((type): JsonSchema => {
    const branch: JsonSchema = { type }
    for (const key of keywordsOf(type)) if (node[key] !== undefined) branch[key] = node[key]
    for (const [key, value] of Object.entries(branch)) {
      if (COUNTS.includes(key) && !(Number.isInteger(value) && (value as number) >= 0))
        throw refuse(`${key} is a whole number of 0 or more`)
      if (keywordsOf('number').includes(key) && !Number.isFinite(value)) throw refuse(`${key} is a number`)
    }
    if (branch.multipleOf !== undefined && (branch.multipleOf as number) <= 0) throw refuse('multipleOf is above 0')
    if (branch.format !== undefined && !FORMATS.includes(branch.format as string))
      throw refuse(`format is one of ${FORMATS.join(', ')}`)
    if (branch.pattern !== undefined) assertPattern(branch.pattern, refuse)
    if (type === 'object') narrowObject(branch, path, refuse)
    if (type === 'array') {
      if (branch.items === undefined) throw refuse('an array names its items')
      branch.items = narrow(branch.items, `${path}.items`)
    }
    return branch
  })
  const [only] = branches
  return branches.length === 1 && only ? { ...only, ...annotation } : { ...annotation, anyOf: branches }
}

function assertPattern(pattern: unknown, refuse: (why: string) => Error): void {
  if (typeof pattern !== 'string') throw refuse('pattern is a string')
  try {
    new RegExp(pattern)
  } catch {
    throw refuse('pattern is not a regular expression')
  }
}

function narrowObject(branch: JsonSchema, path: string, refuse: (why: string) => Error): void {
  const { properties, required = [], additionalProperties = false } = branch
  if (!isRecord(properties) || Object.keys(properties).length === 0) {
    throw refuse('an object names its properties (open maps are not supported)')
  }
  if (additionalProperties !== false) throw refuse('additionalProperties can only be false: every object is closed')
  if (Object.hasOwn(properties, '__proto__')) throw refuse('"__proto__" is not a property name')
  if (!Array.isArray(required) || !required.every((n) => typeof n === 'string' && Object.hasOwn(properties, n))) {
    throw refuse('required lists names that are in properties')
  }
  branch.properties = Object.fromEntries(
    Object.entries(properties).map(([name, child]) => [name, narrow(child, `${path}.${name}`)]),
  )
  branch.required = required
  branch.additionalProperties = false
}

/** The narrowed schema, or a `CallerSchemaError` naming where it leaves the subset. The root is an object. */
export function narrowCallerSchema(schema: unknown): JsonSchema {
  const narrowed = narrow(schema, 'schema')
  if (narrowed.type !== 'object') throw new CallerSchemaError('schema: the root has type "object"')
  return narrowed
}

const MAX_ISSUES = 20

type Issue = z.core.$ZodIssue

/**
 * An issue as the paths and rules under it. zod reports a failed union as a bare "Invalid input" with each branch's issues
 * nested, so a nullable object would lose where it failed: the branches that got past the type check speak for it.
 */
function reasons(issue: Issue, base: PropertyKey[]): { path: PropertyKey[]; message: string }[] {
  const path = [...base, ...issue.path]
  if (issue.code === 'unrecognized_keys') {
    return [{ path, message: `${issue.keys.length} key(s) the schema does not name` }]
  }
  if (issue.code === 'invalid_union') {
    const wrongType = (branch: Issue[]) => branch.every((i) => i.code === 'invalid_type' && i.path.length === 0)
    const near = issue.errors.filter((branch) => !wrongType(branch))
    if (near.length > 0) return near.flatMap((branch) => branch.flatMap((i) => reasons(i, path)))
  }
  return [{ path, message: issue.message }]
}

/**
 * A zod schema that holds a model's answer to the narrowed caller schema and hands it back as the model wrote it. Its
 * reasons name paths and rules only: they land in error text, which reaches spans, so they never quote the answer. A key
 * the model made up is counted, not named (every other path segment is a name from the schema or an index).
 */
export function answerSchema(narrowed: JsonSchema) {
  const check = z.fromJSONSchema(narrowed)
  return z.unknown().superRefine((value, ctx) => {
    const checked = check.safeParse(value)
    if (checked.success) return
    for (const reason of checked.error.issues.flatMap((issue) => reasons(issue, [])).slice(0, MAX_ISSUES)) {
      ctx.addIssue({ code: 'custom', ...reason })
    }
  })
}
