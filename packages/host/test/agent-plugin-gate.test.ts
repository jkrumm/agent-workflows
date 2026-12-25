// The agents' real tool plugins against a real gate that a deploy of the host takes away: the gate file is gone for some
// seconds, then a call in flight loses its grant. The agent sees neither.
import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Json } from '@agent-workflows/runtime'
import { ToolGate } from '../src/tool-gate/index.ts'

type Ctx = { sessionID: string; signal?: AbortSignal }
type Tool = { name: string; execute(input: Record<string, unknown>, ctx: Ctx): Promise<{ output: string }> }

const root = join(import.meta.dir, '..', '..', '..')
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** The plugin where a location holds it, five levels under the state dir its gate file is in. */
async function install(agent: string) {
  const stateDir = tempDir('agw-plugin-gate-')
  dirs.push(stateDir)
  const plugins = join(stateDir, 'locations', agent, 'hash', '.opencode', 'plugins')
  mkdirSync(plugins, { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(stateDir, 'node_modules'))
  const file = join(plugins, 'agw-tools.ts')
  copyFileSync(join(root, 'agents', agent, 'plugins', 'agw-tools.ts'), file)
  const plugin = (await import(file)) as {
    default: { setup(api: { tool: { transform(fn: (t: { add(tool: Tool): void }) => void): unknown } }): unknown }
  }
  const tools: Tool[] = []
  plugin.default.setup({ tool: { transform: (fn) => fn({ add: (tool) => tools.push(tool) }) } })
  return { stateDir, tool: tools[0] as Tool }
}

test.each(['research', 'brain', 'otel', 'factory-errand', 'factory-steward', 'factory-throughput', 'telemetry-review'])(
  '%s: a gate that is away and a grant that closes under a call cost the agent no error',
  async (agent) => {
    const { stateDir, tool } = await install(agent)
    let calls = 0
    let inFlight = () => {}
    const started = new Promise<void>((resolve) => {
      inFlight = resolve
    })
    const gate = new ToolGate({
      stateDir,
      belongsTo: (sessionId, stepKey) => sessionId === stepKey,
      call: async (_id, _input, { signal }) => {
        if (++calls > 1) return 'answered'
        inFlight()
        return new Promise<Json>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      },
    })
    const grant = { runId: 'r', stepId: 's', tools: { [tool.name]: 'cap.any' } }
    try {
      const answer = tool.execute({ query: 'q' }, { sessionID: 'r:s' })
      await Bun.sleep(1_200) // no gate file yet: the next host has not started
      const close = gate.open(grant)
      await started
      await close()
      await Bun.sleep(700) // the gate serves, the run is not taken yet
      gate.open(grant)
      expect((await answer).output).toBe('"answered"')
      expect(calls).toBe(2)
    } finally {
      await gate.close()
    }
  },
  20_000,
)

test('any other refusal goes to the model at once, and a cancel ends the pause', async () => {
  const { stateDir, tool } = await install('research')
  const gate = new ToolGate({ stateDir, call: async () => null, belongsTo: (id, key) => id === key })
  try {
    gate.open({ runId: 'r', stepId: 's', tools: {} })
    const began = Date.now()
    expect((await tool.execute({ query: 'q' }, { sessionID: 'r:s' })).output).toContain('is not granted')
    const cancel = new AbortController()
    setTimeout(() => cancel.abort(), 100)
    const cut = await tool.execute({ query: 'q' }, { sessionID: 'other', signal: cancel.signal })
    expect(cut.output).toStartWith('ERROR: ')
    expect(Date.now() - began).toBeLessThan(2_000)
  } finally {
    await gate.close()
  }
})
