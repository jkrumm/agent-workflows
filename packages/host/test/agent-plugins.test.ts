import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Schema } from 'effect'

// Every agent's tool plugin takes a number sent as text (a small model sends maxResults as "8") and hands the gate a
// number. The plugins are copies (the compiler takes nothing outside plugins/), so each one is checked.
type Input = Schema.Decoder<Record<string, unknown>> & { fields: Record<string, unknown> }
type Tool = { name: string; input: Input }

const agentsDir = join(import.meta.dir, '..', '..', '..', 'agents')

async function toolsOf(file: string): Promise<Tool[]> {
  const plugin = (await import(file)) as {
    default: { setup(api: { tool: { transform(fn: (t: { add(tool: Tool): void }) => void): unknown } }): unknown }
  }
  const tools: Tool[] = []
  plugin.default.setup({ tool: { transform: (fn) => fn({ add: (tool) => tools.push(tool) }) } })
  return tools
}

// Every required string any tool asks for: a struct drops the keys it does not declare.
const REQUIRED = { query: 'q', note: 'n', url: 'u', tool: 't' }

test('every plugin number input takes a number or a numeric string and refuses other text', async () => {
  const checked: string[] = []
  for (const agent of readdirSync(agentsDir)) {
    const file = join(agentsDir, agent, 'plugins', 'agw-tools.ts')
    if (!existsSync(file)) continue
    for (const tool of await toolsOf(file)) {
      for (const field of ['maxResults', 'maxChars'].filter((f) => f in tool.input.fields)) {
        const decode = Schema.decodeUnknownSync(tool.input)
        const where = `${agent} ${tool.name}.${field}`
        expect({ where, value: decode({ ...REQUIRED, [field]: '8' })[field] }).toEqual({ where, value: 8 })
        expect({ where, value: decode({ ...REQUIRED, [field]: 8 })[field] }).toEqual({ where, value: 8 })
        for (const bad of ['x', '', ' ', 'Infinity']) expect(() => decode({ ...REQUIRED, [field]: bad })).toThrow()
        checked.push(where)
      }
    }
  }
  expect(checked).toContain('research web_search.maxResults')
  expect(checked).toHaveLength(15)
})
