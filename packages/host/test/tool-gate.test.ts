import { tempDir } from '@agent-workflows/testing/tmp'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Json, Usage } from '@agent-workflows/runtime'
import {
  BUDGET_NOTE,
  BUDGET_NOTE_OVER,
  type CapabilityCall,
  MAX_BODY_BYTES,
  type ToolCallRecord,
  ToolGate,
} from '../src/tool-gate/index.ts'
import { ANSWER_BYTES } from '../src/tool-gate/page.ts'

const usage = (cost: number): Usage => ({
  model: 'm',
  tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
  cost,
  costSource: 'rate',
})

type Answer = { ok: boolean; result?: Json; error?: string; code?: string; label?: string; note?: string }

let dir: string
let gate: ToolGate
let capabilityCalls: { id: string; input: Json }[]
let errors: string[]
let capability: CapabilityCall

/** The default capability: answers with its id and input, and reports a cost of 1. */
const echo: CapabilityCall = async (id, input, { addUsage }) => {
  capabilityCalls.push({ id, input })
  addUsage(usage(1))
  return { id, input }
}

function makeGate(call: CapabilityCall = echo) {
  capability = call
  // Session ids in these tests are the step key itself.
  return new ToolGate({
    stateDir: dir,
    call: (id, input, scope) => capability(id, input, scope),
    belongsTo: (sessionId, stepKey) => sessionId === stepKey,
    logger: { warn: () => {}, error: (m) => errors.push(m) },
  })
}

async function gateFile() {
  return (await Bun.file(join(dir, 'gate.json')).json()) as { url: string; key: string }
}

/** What an agent's plugin does: POST the tool call with its session id and (by default) the gate's key. */
async function post(tool: string, session: string, args: Record<string, Json> = {}, key?: string | null) {
  const file = await gateFile()
  const token = key === undefined ? file.key : key
  const response = await fetch(`${file.url}/tool/${tool}`, {
    method: 'POST',
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
    body: JSON.stringify({ sessionID: session, args }),
  })
  return { status: response.status, body: (await response.json()) as Answer }
}

beforeEach(() => {
  dir = tempDir('agw-tool-gate-')
  capabilityCalls = []
  errors = []
  gate = makeGate()
})
afterEach(async () => {
  await gate.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('grants', () => {
  test('two concurrent grants hold their own tools: a run reaches neither the other tool set nor the other session', async () => {
    const closeA = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const closeB = gate.open({ runId: 'b', stepId: 's', tools: { read: 'cap.read', list: 'cap.list' } })

    expect((await post('find', 'a:s', { q: 1 })).body).toEqual({
      ok: true,
      result: { id: 'cap.find', input: { q: 1 } },
    })
    expect((await post('read', 'b:s', { p: 2 })).body).toEqual({
      ok: true,
      result: { id: 'cap.read', input: { p: 2 } },
    })
    expect((await post('list', 'b:s')).body.ok).toBe(true)

    // Another grant's tool, from either side, and a tool nobody holds.
    for (const [tool, session] of [
      ['read', 'a:s'],
      ['list', 'a:s'],
      ['find', 'b:s'],
      ['nothing', 'a:s'],
    ] as const) {
      const refused = await post(tool, session)
      expect(refused.status).toBe(403)
      expect(refused.body).toEqual({ ok: false, error: `${tool} is not granted to this agent`, code: 'not_granted' })
    }
    // A session of a run that holds no grant (or another step of a granted run) resolves to none.
    expect((await post('find', 'c:s')).body.code).toBe('no_grant')
    expect((await post('find', 'a:other')).body.code).toBe('no_grant')

    expect(capabilityCalls.map((c) => c.id)).toEqual(['cap.find', 'cap.read', 'cap.list'])
    await closeA()
    await closeB()
  })

  test('an agent cannot ask for the owner’s dialog: humanAssist never reaches web.fetch', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { web_fetch: 'web.fetch' } })
    await post('web_fetch', 'a:s', { url: 'https://example.com', humanAssist: true })
    expect(capabilityCalls).toEqual([{ id: 'web.fetch', input: { url: 'https://example.com' } }])
    await close()
  })

  test('a local tool runs the grant’s own function with the fixed arguments, and only for its own session', async () => {
    const ran: Record<string, Json>[] = []
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: {},
      fixed: { env: 'prod' },
      local: {
        look: async (args) => {
          ran.push(args)
          return { seen: true }
        },
        broken: async () => {
          throw new Error('not tried: refused')
        },
      },
    })
    expect((await post('look', 'a:s', { env: 'local', q: 1 })).body).toEqual({ ok: true, result: { seen: true } })
    expect((await post('broken', 'a:s')).body).toEqual({ ok: false, error: 'not tried: refused' })
    expect((await post('look', 'b:s')).body.code).toBe('no_grant')
    expect(ran).toEqual([{ env: 'prod', q: 1 }])
    expect(capabilityCalls).toEqual([])
    await close()
    expect((await post('look', 'a:s')).body.code).toBe('no_grant')
  })

  test('one name granted as a capability and as a local tool is refused', () => {
    expect(() =>
      gate.open({ runId: 'a', stepId: 's', tools: { look: 'cap.look' }, local: { look: async () => null } }),
    ).toThrow('granted twice')
  })

  test('a tool the grant does not hold never reaches a capability, and the hook is not told', async () => {
    const records: ToolCallRecord[] = []
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onCall: (call) => {
        records.push(call)
      },
    })
    const refused = await post('write', 'a:s', { x: 1 })
    expect(refused.status).toBe(403)
    expect(refused.body.code).toBe('not_granted')
    expect(capabilityCalls).toEqual([])
    expect(records).toEqual([])
    // Names that are properties of every object are not tools.
    expect((await post('constructor', 'a:s')).body.code).toBe('not_granted')
    expect((await post('__proto__', 'a:s')).body.code).toBe('not_granted')
    await close()
  })

  test("a grant's tool map is copied: changing the caller's object afterwards grants nothing", async () => {
    const tools: Record<string, string> = { find: 'cap.find' }
    const close = gate.open({ runId: 'a', stepId: 's', tools })
    tools.write = 'cap.write'
    expect((await post('write', 'a:s')).body.code).toBe('not_granted')
    expect(capabilityCalls).toEqual([])
    await close()
  })

  test('the hook sees the call and how the capability answered, a failure included', async () => {
    const records: ToolCallRecord[] = []
    capability = async (id, input, scope) => {
      if ((input as { fail?: boolean }).fail) throw new Error('capability down')
      return echo(id, input, scope)
    }
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onCall: (call) => {
        records.push(call)
      },
    })
    await post('find', 'a:s', { q: 'x' })
    const failed = await post('find', 'a:s', { fail: true })
    expect(failed.body).toEqual({ ok: false, error: 'capability down' })
    expect(records).toEqual([
      {
        runId: 'a',
        stepId: 's',
        tool: 'find',
        args: { q: 'x' },
        wallMs: expect.any(Number),
        outcome: { ok: true, result: { id: 'cap.find', input: { q: 'x' } } },
      },
      {
        runId: 'a',
        stepId: 's',
        tool: 'find',
        args: { fail: true },
        wallMs: expect.any(Number),
        outcome: { ok: false, error: 'capability down' },
      },
    ])
    await close()
  })

  test('a hook that throws is logged and the call still answers', async () => {
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onCall: () => Promise.reject(new Error('ledger down')),
    })
    expect((await post('find', 'a:s')).body.ok).toBe(true)
    expect(errors).toEqual(['tool gate: the call hook failed; the call stands'])
    await close()
  })

  test('a second grant for the same step replaces the first', async () => {
    const first = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const second = gate.open({ runId: 'a', stepId: 's', tools: { read: 'cap.read' } })
    expect((await post('find', 'a:s')).body.code).toBe('not_granted')
    expect((await post('read', 'a:s')).body.ok).toBe(true)
    await first() // the replaced grant's close does not end the new one
    expect((await post('read', 'a:s')).body.ok).toBe(true)
    await second()
  })
})

describe('the door', () => {
  test('the bearer key is required: none, a wrong one and a different scheme are refused before anything runs', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const file = await gateFile()
    expect((await post('find', 'a:s', {}, null)).body).toEqual({
      ok: false,
      error: 'unauthorized',
      code: 'unauthorized',
    })
    expect((await post('find', 'a:s', {}, 'wrong')).status).toBe(401)
    const basic = await fetch(`${file.url}/tool/find`, {
      method: 'POST',
      headers: { authorization: `Basic ${file.key}` },
      body: JSON.stringify({ sessionID: 'a:s' }),
    })
    expect(basic.status).toBe(401)
    expect(capabilityCalls).toEqual([])
    expect((await post('find', 'a:s')).status).toBe(200)
    await close()
  })

  test('gate.json is 0600 and holds the url and the key', async () => {
    gate.ensureServing()
    expect(statSync(join(dir, 'gate.json')).mode & 0o777).toBe(0o600)
    const file = await gateFile()
    expect(file.url).toStartWith('http://127.0.0.1:')
    expect(file.key).toMatch(/^[0-9a-f]{64}$/)
  })

  test('a gate file that cannot be written leaves nothing serving, and the next open retries', async () => {
    // A regular file where the state dir should be: mkdir and write both fail.
    const blocked = join(dir, 'blocked')
    writeFileSync(blocked, '')
    const broken = new ToolGate({ stateDir: join(blocked, 'state'), call: echo })
    expect(() => broken.ensureServing()).toThrow()
    expect(() => broken.open({ runId: 'a', stepId: 's', tools: {} })).toThrow()
    rmSync(blocked)
    const close = broken.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const { url, key } = (await Bun.file(join(blocked, 'state', 'gate.json')).json()) as { url: string; key: string }
    const response = await fetch(`${url}/tool/find`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ sessionID: 'a:s' }),
    })
    expect(response.status).toBe(403) // served; the session resolves by the OpenCode ids, which this one is not
    await close()
    await broken.close()
  })

  test('malformed and oversized bodies are refused with a code', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const { url, key } = await gateFile()
    const headers = { authorization: `Bearer ${key}` }
    const bad = await fetch(`${url}/tool/find`, { method: 'POST', headers, body: '{"args":{}}' })
    expect(((await bad.json()) as Answer).code).toBe('bad_request')
    const big = await fetch(`${url}/tool/find`, { method: 'POST', headers, body: 'x'.repeat(MAX_BODY_BYTES + 1) })
    expect(big.status).toBe(413)
    expect(((await big.json()) as Answer).code).toBe('too_large')
    expect((await fetch(`${url}/elsewhere`, { method: 'POST', headers })).status).toBe(404)
    expect(capabilityCalls).toEqual([])
    await close()
  })
})

describe('usage', () => {
  test("each call's usage is booked into the step it ran for, held until that step binds", async () => {
    const closeA = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const closeB = gate.open({ runId: 'b', stepId: 's', tools: { find: 'cap.find' } })
    const a: number[] = []
    const b: number[] = []

    await post('find', 'a:s') // before anything is bound: held
    const unbindA = gate.bindUsage('a', 's', (u) => a.push(u.cost ?? 0))
    expect(a).toEqual([1]) // what was held arrives on bind
    const unbindB = gate.bindUsage('b', 's', (u) => b.push(u.cost ?? 0))
    await post('find', 'a:s')
    await post('find', 'b:s')
    await post('find', 'b:s')
    expect(a).toEqual([1, 1])
    expect(b).toEqual([1, 1])

    unbindA() // an unbound step holds its usage again
    await post('find', 'a:s')
    expect(a).toEqual([1, 1])
    const late: number[] = []
    gate.bindUsage('a', 's', (u) => late.push(u.cost ?? 0))
    expect(late).toEqual([1])
    expect(gate.bindUsage('nobody', 's', () => {})).toBeInstanceOf(Function)
    unbindB()
    await closeA()
    await closeB()
  })
})

describe('attribution', () => {
  test("a call carries the bound step's attribution to the capability; none before the bind", async () => {
    const seen: unknown[] = []
    capability = async (id, input, scope) => {
      seen.push(scope.attribution)
      return echo(id, input, scope)
    }
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const attribution = { runId: 'a', rootId: 'root', workflow: 'research', step: 'tools', purpose: 'prod' }
    await post('find', 'a:s')
    const unbind = gate.bindUsage('a', 's', () => {}, attribution)
    await post('find', 'a:s')
    expect(seen).toEqual([undefined, attribution])
    unbind()
    await close()
  })
})

describe('usage no step took', () => {
  test('usage booked on a grant that was never bound is logged with run, step and amount when the grant ends', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    await post('find', 'a:s')
    await post('find', 'a:s')
    expect(errors).toEqual([])
    await close()
    expect(errors).toEqual(['tool gate: usage booked on a step that was not bound to take it'])
  })

  test('usage booked after the step unbound is logged, not dropped; usage on a bound step is delivered and not logged', async () => {
    const lost: Record<string, unknown>[] = []
    gate = new ToolGate({
      stateDir: dir,
      call: echo,
      belongsTo: (sessionId, stepKey) => sessionId === stepKey,
      logger: { warn: () => {}, error: (_m, meta) => lost.push(meta ?? {}) },
    })
    const taken: number[] = []
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const unbind = gate.bindUsage('a', 's', (u) => taken.push(u.cost ?? 0))
    await post('find', 'a:s')
    unbind()
    await post('find', 'a:s')
    await post('find', 'a:s')
    await close()
    expect(taken).toEqual([1])
    expect(lost).toEqual([{ runId: 'a', stepId: 's', calls: 2, cost: 2 }])
  })

  test('a call that outlives its grant books after the drain: logged at once, with the bound sink first', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const lost: Record<string, unknown>[] = []
    gate = new ToolGate({
      stateDir: dir,
      call: async (id, input, scope) => {
        entered.resolve()
        await release.promise // ignores the abort: the drain's bound passes first
        return echo(id, input, scope)
      },
      belongsTo: (sessionId, stepKey) => sessionId === stepKey,
      logger: { warn: () => {}, error: (_m, meta) => lost.push(meta ?? {}) },
      drainMs: 1,
    })
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const pending = post('find', 'a:s')
    await entered.promise
    await close() // gives up on the call after drainMs
    expect(lost).toEqual([])
    release.resolve()
    await pending
    expect(lost).toEqual([{ runId: 'a', stepId: 's', calls: 1, cost: 1 }])
  })
})

describe('settle and close', () => {
  /** A capability that signals it is running and answers only when released: the deterministic in-flight window. */
  function held() {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const call: CapabilityCall = async (id, input, scope) => {
      entered.resolve()
      await release.promise
      return echo(id, input, scope)
    }
    return { call, entered: entered.promise, release: release.resolve }
  }

  test('settle waits for the calls in flight, hook included, before it returns', async () => {
    const order: string[] = []
    const hold = held()
    gate = makeGate(async (id, input, scope) => {
      const result = await hold.call(id, input, scope)
      order.push('capability')
      return result
    })
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onCall: async () => {
        await Promise.resolve()
        order.push('hook')
      },
    })
    const pending = post('find', 'a:s')
    await hold.entered
    const settled = gate.settle('a', 's').then(() => order.push('settled'))
    hold.release()
    await settled
    expect(order).toEqual(['capability', 'hook', 'settled'])
    expect((await pending).body.ok).toBe(true)
    await close()
  })

  test('settle without a call in flight, or for an unknown step, returns at once', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    await gate.settle('a', 's')
    await gate.settle('nobody', 's')
    await close()
  })

  test('close revokes: the in-flight call is aborted, a later call is refused, and the grant is gone', async () => {
    const entered = Promise.withResolvers<void>()
    let aborted = false
    gate = makeGate(
      (_id, _input, { signal }) =>
        new Promise<Json>((_resolve, reject) => {
          entered.resolve()
          signal.addEventListener('abort', () => {
            aborted = true
            reject(signal.reason)
          })
        }),
    )
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const pending = post('find', 'a:s')
    await entered.promise
    await close()
    expect(aborted).toBe(true)
    expect((await pending).body.ok).toBe(false)
    expect((await post('find', 'a:s')).body.code).toBe('no_grant')
    await close() // idempotent
  })

  test('close of one grant leaves the others served', async () => {
    const closeA = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const closeB = gate.open({ runId: 'b', stepId: 's', tools: { find: 'cap.find' } })
    await closeA()
    expect((await post('find', 'a:s')).body.code).toBe('no_grant')
    expect((await post('find', 'b:s')).body.ok).toBe(true)
    await closeB()
  })

  test("the gate's close ends every grant, stops serving and removes gate.json only while it holds this key", async () => {
    gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    const file = join(dir, 'gate.json')
    expect(await Bun.file(file).exists()).toBe(true)
    const { url } = await gateFile()
    await gate.close()
    expect(await Bun.file(file).exists()).toBe(false)
    await expect(fetch(`${url}/tool/find`, { method: 'POST', body: '{}' })).rejects.toBeDefined()

    // Another host's file is never removed, before or after this one.
    const first = makeGate()
    first.ensureServing()
    const bystander = makeGate()
    await bystander.close()
    expect(await Bun.file(file).exists()).toBe(true)
    const later = makeGate()
    later.ensureServing()
    await first.close()
    expect(await Bun.file(file).exists()).toBe(true)
    await later.close()
    expect(await Bun.file(file).exists()).toBe(false)
  })
})

describe('a grant that ends under a call', () => {
  test('the cut-off call answers no_grant; a call that failed on its own carries no code', async () => {
    let started = () => {}
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    capability = async (id, _input, { signal }) => {
      if (id === 'cap.broken') throw new Error('broken')
      started()
      return new Promise<Json>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    }
    const close = gate.open({ runId: 'a', stepId: 's', tools: { slow: 'cap.slow', broken: 'cap.broken' } })
    expect((await post('broken', 'a:s')).body).toEqual({ ok: false, error: 'broken' })
    const call = post('slow', 'a:s')
    await running
    await close()
    expect((await call).body).toEqual({ ok: false, error: 'the tool grant ended', code: 'no_grant' })
  })
})

describe('agent safety is structural', () => {
  const specs: Record<string, { mutating: boolean }> = {
    'cap.read': { mutating: false },
    'cap.save': { mutating: true },
    'hdx.query': { mutating: false },
    'hdx.link': { mutating: false },
    'hdx.tools': { mutating: false },
    'hdx.write': { mutating: true },
    'hdx.rest': { mutating: false },
  }

  test('a grant of an hdx capability outside AGENT_SAFE_HDX is refused, with or without a registry, and nothing opens', () => {
    for (const lookup of [false, true]) {
      if (lookup) gate.setCapabilities((id) => specs[id])
      for (const capabilityId of ['hdx.write', 'hdx.rest', 'hdx.unclassified']) {
        expect(() => gate.open({ runId: 'a', stepId: 's', tools: { find: 'hdx.query', other: capabilityId } })).toThrow(
          `tool grant refused: other -> ${capabilityId} is not agent-safe`,
        )
      }
    }
    expect(() =>
      gate.open({ runId: 'a', stepId: 's', tools: { find: 'hdx.query', link: 'hdx.link', t: 'hdx.tools' } }),
    ).not.toThrow()
  })

  test('with the registry known, a mutating or unknown capability is refused; a read-only one is granted', async () => {
    gate.setCapabilities((id) => specs[id])
    expect(() => gate.open({ runId: 'a', stepId: 's', tools: { save: 'cap.save' } })).toThrow(
      'tool grant refused: save -> cap.save is mutating',
    )
    expect(() => gate.open({ runId: 'a', stepId: 's', tools: { typo: 'cap.reed' } })).toThrow(
      'tool grant refused: typo -> cap.reed is not a capability of this host',
    )
    const close = gate.open({ runId: 'b', stepId: 's', tools: { read: 'cap.read' } })
    expect((await post('read', 'b:s')).body.ok).toBe(true)
    // A refused grant left no grant behind: the session is unknown.
    expect((await post('save', 'a:s')).body.code).toBe('no_grant')
    await close()
  })

  test('fixed arguments win over the agent’s and are what the hook sees', async () => {
    const records: ToolCallRecord[] = []
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      fixed: { env: 'prod' },
      onCall: (call) => {
        records.push(call)
      },
    })
    const answered = await post('find', 'a:s', { env: 'local', q: 1 })
    expect(answered.body.result).toEqual({ id: 'cap.find', input: { env: 'prod', q: 1 } })
    expect(capabilityCalls).toEqual([{ id: 'cap.find', input: { env: 'prod', q: 1 } }])
    expect(records[0]?.args).toEqual({ env: 'prod', q: 1 })
    await post('find', 'a:s')
    expect(capabilityCalls[1]?.input).toEqual({ env: 'prod' })
    await close()
  })

  test('onStart runs once per granted call, before the capability; its label comes back with the answer and to the hook', async () => {
    const order: string[] = []
    const records: ToolCallRecord[] = []
    capability = async (id, input) => {
      order.push('capability')
      return { id, input }
    }
    let n = 0
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onStart: (call) => {
        order.push(`start ${call.tool}`)
        return `query q${++n}`
      },
      onCall: (call) => {
        records.push(call)
      },
    })
    const first = await post('find', 'a:s', { q: 1 })
    expect(first.body).toEqual({ ok: true, result: { id: 'cap.find', input: { q: 1 } }, label: 'query q1' })
    capability = async () => {
      throw new Error('boom')
    }
    expect((await post('find', 'a:s')).body).toEqual({ ok: false, error: 'boom', label: 'query q2' })
    // A tool outside the grant is refused before the start hook is told.
    expect((await post('write', 'a:s')).body.code).toBe('not_granted')
    expect(n).toBe(2)
    expect(order).toEqual(['start find', 'capability', 'start find'])
    expect(records.map((r) => r.label)).toEqual(['query q1', 'query q2'])
    await close()
  })

  test('a start hook that throws is logged and the call runs unlabeled', async () => {
    const close = gate.open({
      runId: 'a',
      stepId: 's',
      tools: { find: 'cap.find' },
      onStart: () => {
        throw new Error('no label')
      },
    })
    const answered = await post('find', 'a:s', { q: 1 })
    expect(answered.body).toEqual({ ok: true, result: { id: 'cap.find', input: { q: 1 } } })
    expect(errors).toEqual(['tool gate: the start hook failed; the call runs unlabeled'])
    await close()
  })
})

describe('call budget', () => {
  test('the call that reaches the budget and the one at 1.5x carry a note; no call is refused', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' }, budget: 4 })
    const notes: (string | undefined)[] = []
    for (let i = 1; i <= 9; i++) {
      const answered = await post('find', 'a:s', { q: i })
      expect(answered.status).toBe(200)
      expect(answered.body.ok).toBe(true)
      notes.push(answered.body.note)
    }
    // Call 4 reaches the budget, call 6 is 1.5x; every other answer is untouched.
    expect(notes).toEqual([
      undefined,
      undefined,
      undefined,
      BUDGET_NOTE,
      undefined,
      BUDGET_NOTE_OVER(6),
      undefined,
      undefined,
      undefined,
    ])
    expect(capabilityCalls).toHaveLength(9)
    await close()
  })

  test('a failed call counts and carries the note too; a refused one does not count', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' }, budget: 2 })
    expect((await post('other', 'a:s')).status).toBe(403)
    capability = async () => {
      throw new Error('boom')
    }
    const first = await post('find', 'a:s')
    const second = await post('find', 'a:s')
    expect(first.body.note).toBeUndefined()
    expect(second.body).toEqual({ ok: false, error: 'boom', note: BUDGET_NOTE })
    await close()
  })

  test('a grant with no budget never carries a note', async () => {
    const close = gate.open({ runId: 'a', stepId: 's', tools: { find: 'cap.find' } })
    for (let i = 0; i < 5; i++) expect((await post('find', 'a:s')).body.note).toBeUndefined()
    await close()
  })
})

describe('paged answers', () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const url = 'https://example.com/page'

  /** A capability that answers as web.fetch and web.youtube do: the long field, cut at the caller's maxChars. */
  const paged =
    (field: string, text: string): CapabilityCall =>
    async (id, input, { addUsage }) => {
      capabilityCalls.push({ id, input })
      addUsage(usage(1))
      const maxChars = Number((input as Record<string, Json>).maxChars)
      return { url, [field]: text.slice(0, maxChars), truncated: text.length > maxChars }
    }

  /** Reads a field the way the agent does: each call asks for the offset the last part gave as nextOffset. */
  async function readParts(tool: string, field: string, args: Record<string, Json>, whole: string): Promise<string[]> {
    const parts: string[] = []
    let offset = 0
    for (;;) {
      const { body } = await post(tool, 'r:s', offset === 0 ? args : { ...args, offset })
      expect(body.ok).toBe(true)
      const result = body.result as Record<string, Json>
      const part = result[field] as string
      expect(bytes(result)).toBeLessThanOrEqual(ANSWER_BYTES)
      expect(result.offset ?? 0).toBe(offset)
      parts.push(part)
      if (result.nextOffset === undefined) return parts
      expect(result.truncated).toBe(true)
      expect(result.nextOffset).toBe(offset + part.length)
      expect(result.left).toBe(whole.length - (offset + part.length))
      offset = result.nextOffset as number
    }
  }

  test('a page of 200,000 characters with umlauts comes in parts that join back to the page, each within the cap', async () => {
    const page = Array.from({ length: 200_000 }, (_, i) => (i % 97 === 96 ? '\n' : 'ü')).join('')
    gate = makeGate(paged('text', page))
    gate.open({ runId: 'r', stepId: 's', tools: { web_fetch: 'web.fetch' } })
    const parts = await readParts('web_fetch', 'text', { url, maxChars: 200_000 }, page)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.join('')).toBe(page)
    for (const part of parts.slice(0, -1)) expect(part.endsWith('\n')).toBe(true)
    // Every part asks the capability for the same arguments: no offset, the same maxChars.
    for (const call of capabilityCalls) expect(call.input).toEqual({ url, maxChars: 200_000 })
  })

  test('a youtube transcript comes in parts cut at line ends, each asked with the same url, lang and maxChars', async () => {
    const transcript = Array.from(
      { length: 2_500 },
      (_, i) => `[${i}:00] Satz ${i} über Größe und Ärger im Video`,
    ).join('\n')
    gate = makeGate(paged('transcript', transcript))
    gate.open({ runId: 'r', stepId: 's', tools: { web_youtube: 'web.youtube' } })
    const args = { url: 'https://youtu.be/abc', lang: 'de', maxChars: 200_000 }
    const parts = await readParts('web_youtube', 'transcript', args, transcript)
    expect(parts.length).toBeGreaterThan(2)
    expect(parts.join('')).toBe(transcript)
    for (const part of parts.slice(0, -1)) expect(part.endsWith('\n')).toBe(true)
  })

  test('a text without a line break is cut between characters, never inside a surrogate pair', async () => {
    const page = 'x'.repeat(60_000) + '😀'.repeat(40_000)
    gate = makeGate(paged('text', page))
    gate.open({ runId: 'r', stepId: 's', tools: { web_fetch: 'web.fetch' } })
    const parts = await readParts('web_fetch', 'text', { url, maxChars: 200_000 }, page)
    expect(parts.length).toBeGreaterThan(2)
    expect(parts.join('')).toBe(page)
    for (const part of parts) expect(/[\uD800-\uDBFF]$/.test(part)).toBe(false)
  })

  test('an offset that is not a whole number of characters is refused before the capability runs', async () => {
    gate = makeGate(paged('text', 'abc'))
    gate.open({ runId: 'r', stepId: 's', tools: { web_fetch: 'web.fetch' } })
    for (const offset of [-1, 1.5, 'x']) {
      const { status, body } = await post('web_fetch', 'r:s', { url, offset })
      expect(status).toBe(400)
      expect(body.ok).toBe(false)
    }
    expect(capabilityCalls).toEqual([])
  })

  test('the call hook sees the whole answer and the arguments without offset', async () => {
    const page = 'x'.repeat(120_000)
    gate = makeGate(paged('text', page))
    const seen: ToolCallRecord[] = []
    gate.open({
      runId: 'r',
      stepId: 's',
      tools: { web_fetch: 'web.fetch' },
      onCall: (call) => {
        seen.push(call)
      },
    })
    const { body } = await post('web_fetch', 'r:s', { url, maxChars: 200_000, offset: 5_000 })
    expect(body.ok).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.args).toEqual({ url, maxChars: 200_000 })
    expect(seen[0]?.outcome).toMatchObject({ ok: true, result: { text: page } })
  })
})
