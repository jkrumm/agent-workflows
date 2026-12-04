// The structured result of a JSON step (README §Structured output). OpenCode 2.0.32's v2 prompt route carries no output
// format, so a JSON step's location gets one plugin tool, `submit_result`, whose input schema is the step's JSON Schema:
// OpenCode validates every call against it and hands a failed one back to the model, and the step's output is the
// input of the turn's last completed call.
import { createHash } from 'node:crypto'
import { type Json, WorkflowError } from '@agent-workflows/runtime'
import type { AgentDefinition } from './locations.ts'
import { canonicalInput } from './session.ts'

export const RESULT_TOOL = 'submit_result'
/** The plugin's file under the location's `.opencode/plugins/`. */
const RESULT_PLUGIN = 'agw-result.js'
/** The key the step's schema sits under when its root cannot be a tool's arguments (§Structured output). */
const WRAP_KEY = 'result'

/**
 * The key a model now and then puts the whole input under (`{ arguments: { … } }`). OpenCode accepts such a call, since
 * it does not insist on the required keys, so `resultValue` takes the envelope off and no result schema may use the key.
 */
const ENVELOPE_KEY = 'arguments'

type JsonObject = { [key: string]: Json }

/**
 * What a JSON step's tool takes: the schema it offers, whether the step's value sits under `result` in it, and the
 * schema's digest (sha256 of its canonical JSON, 16 hex), which the handle carries as the marker of a session that has
 * the tool.
 */
export type ResultTool = { schema: JsonObject; wrapped: boolean; digest: string }

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** A root a tool's arguments can be: an object type, and no union or composition at the top (Anthropic and OpenAI). */
const ROOT_COMBINATORS = ['anyOf', 'oneOf', 'allOf', 'not', 'if', 'enum', 'const'] as const

/** Local refs that still resolve once the schema sits under `result`: the definitions move up with it. */
const MOVABLE_REF = /^#\/(\$defs|definitions)\//

/**
 * The first local `$ref` that would break under `result`: `#` (the schema recurses into itself) or a pointer into the
 * schema's own tree (`#/properties/…`, `#/items`). Refs into `$defs` or `definitions` stay valid; remote refs are not
 * touched.
 */
function brokenRef(value: Json): string | undefined {
  if (Array.isArray(value)) return value.map(brokenRef).find((r) => r !== undefined)
  if (!isObject(value)) return undefined
  for (const [key, v] of Object.entries(value)) {
    if (key === '$ref' && typeof v === 'string' && v.startsWith('#') && !MOVABLE_REF.test(v)) return v
    const inner = brokenRef(v)
    if (inner !== undefined) return inner
  }
  return undefined
}

const digestOf = (schema: JsonObject) => createHash('sha256').update(canonicalInput(schema)).digest('hex').slice(0, 16)

/**
 * The step's JSON Schema as the tool's input. An object root is offered as it is (without `$schema`); any other root
 * (an array, a string, a union) is wrapped as `{ result: <schema> }` with its `$defs` moved up, and `wait` unwraps it.
 * Refused, naming the agent and why: no schema (with the runtime's conversion error when it has one), a schema that is
 * not an object, a non-object root with a local `$ref` that would not resolve under `result`.
 */
export function resultTool(agent: string, spec: { schema?: Json; schemaError?: string }): ResultTool {
  const refuse = (why: string) =>
    new WorkflowError('error', `agent "${agent}": a JSON step cannot return its output through ${RESULT_TOOL}: ${why}`)
  const { schema, schemaError } = spec
  if (schema === undefined) {
    throw refuse(
      schemaError === undefined
        ? 'the step has no output schema'
        : `its output schema cannot be expressed as JSON Schema (${schemaError})`,
    )
  }
  if (!isObject(schema)) throw refuse('the output schema is not a JSON Schema object')
  const { $schema: _meta, ...rest } = schema
  if (isObject(rest.properties) && ENVELOPE_KEY in rest.properties) {
    throw refuse(`its output schema has a property "${ENVELOPE_KEY}", which an enveloped call could not be told from`)
  }
  const objectRoot = rest.type === 'object' && !ROOT_COMBINATORS.some((k) => k in rest)
  if (objectRoot) return { schema: rest, wrapped: false, digest: digestOf(rest) }
  const ref = brokenRef(rest)
  if (ref !== undefined) {
    throw refuse(`its root is not an object, and its $ref ${JSON.stringify(ref)} would not resolve once wrapped`)
  }
  const { $defs, definitions, ...inner } = rest
  const wrapped: JsonObject = {
    type: 'object',
    properties: { [WRAP_KEY]: inner },
    required: [WRAP_KEY],
    additionalProperties: false,
    ...($defs === undefined ? {} : { $defs }),
    ...(definitions === undefined ? {} : { definitions }),
  }
  return { schema: wrapped, wrapped: true, digest: digestOf(wrapped) }
}

const DESCRIPTION =
  'Deliver the final result of your task. Call it once, when your work is done; its arguments are the result and ' +
  'must match the input schema. A call that does not match is rejected with the reason: fix the arguments and call ' +
  'it again. Your text replies are not read as the result.'

/** The plugin that adds the tool. Plain JS with no imports: OpenCode loads it from the location as it is. */
function resultPlugin(tool: ResultTool): string {
  return `// Generated by the agw OpenCode host: the structured result of a JSON step (README §Structured output).
const INPUT = ${JSON.stringify(tool.schema)}

export default {
  id: 'agw.result',
  setup(api) {
    return api.tool.transform((t) => {
      t.add({
        name: ${JSON.stringify(RESULT_TOOL)},
        description: ${JSON.stringify(DESCRIPTION)},
        input: INPUT,
        options: { codemode: false },
        execute: async () => ({ content: 'Result recorded. Your turn is done: end it now.', metadata: {} }),
      })
    })
  },
}
`
}

const INSTRUCTIONS = `

## Result

Deliver your result by calling the \`${RESULT_TOOL}\` tool once, when your work is done: its arguments are the result,
in the shape its input schema gives. That call is the only answer that counts; text you write is not read as the
result. If the call is rejected, correct the arguments and call it again. Then end your turn.
`

/** The agent as a JSON step's location holds it: the result plugin, and a section of `AGENTS.md` naming the tool. */
export function withResultTool(def: AgentDefinition, tool: ResultTool): AgentDefinition {
  if (def.plugins?.[RESULT_PLUGIN] !== undefined) {
    throw new WorkflowError('error', `agent "${def.name}": its own plugin ${RESULT_PLUGIN} collides with the host's`)
  }
  return {
    ...def,
    agentsMd: def.agentsMd.trimEnd() + INSTRUCTIONS,
    plugins: { ...def.plugins, [RESULT_PLUGIN]: resultPlugin(tool) },
  }
}

/** The input without the model's envelope: a sole `arguments` object is the input itself. */
function unenveloped(input: JsonObject): JsonObject {
  const inner = input[ENVELOPE_KEY]
  return isObject(inner) && Object.keys(input).length === 1 ? inner : input
}

/** The step's output from the tool's input: unwrapped when the schema was wrapped, which needs the `result` key. */
export function resultValue(agent: string, input: JsonObject, wrapped: boolean): Json {
  const given = unenveloped(input)
  if (!wrapped) return given
  const value = given[WRAP_KEY]
  if (value === undefined) {
    throw new WorkflowError('invalid_output', `agent "${agent}": its ${RESULT_TOOL} call has no "${WRAP_KEY}" key`)
  }
  return value
}
