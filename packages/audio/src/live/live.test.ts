// The live-session door against the loopback replay: create, the attach relay both ways, close, the two caps and the cost
// record. No provider is reached and nothing is spent.
import { until as poll } from '@agent-workflows/testing/until'
import { afterEach, describe, expect, test } from 'bun:test'
import { audioRoutes } from '../routes.ts'
import { createLiveDoor } from './door.ts'
import { loopbackUpstream, type LoopbackOptions } from './loopback.ts'
import { createLiveManager, type Downstream, LiveError, type LiveResult } from './manager.ts'
import { gatewayUpstream, type LiveUpstream, type UpstreamSocket } from './upstream.ts'
import { type CreateBody, LIVE_LIMITS, type LiveLimits } from './wire.ts'

const ROUTE = audioRoutes()['audio.live']
const logger = { warn() {}, error() {} }
const CALLER = 'hermes'

const offer: CreateBody = { transport: { type: 'webrtc', sdp: 'v=0 offer' } }
const socketBody: CreateBody = { transport: { type: 'websocket', format: { type: 'audio/pcm', rate: 24000 } } }

class Caller implements Downstream {
  readonly got: Array<Record<string, unknown>> = []
  closed: { code?: number; reason?: string } | null = null
  send(data: string | Uint8Array) {
    this.got.push(JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)))
  }
  close(code?: number, reason?: string) {
    this.closed = { ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }
  }
  types = () => this.got.map((event) => event['type'])
}

const until = (check: () => boolean | Promise<boolean>, label: string) => poll(check, label, 2000)

const managers: Array<ReturnType<typeof createLiveManager>> = []
function setup(input: { loopback?: LoopbackOptions; limits?: Partial<LiveLimits>; upstream?: LiveUpstream } = {}) {
  const records = { begun: [] as string[], purposes: [] as string[], ended: [] as LiveResult[] }
  const loop = loopbackUpstream(input.loopback)
  const manager = createLiveManager({
    upstream: input.upstream ?? loop,
    loopback: loop,
    route: ROUTE,
    limits: { closeGraceMs: 50, ...input.limits },
    isOpen: () => true,
    logger,
    recorder: {
      begin: (info) => {
        records.begun.push(info.sessionId)
        records.purposes.push(info.purpose)
      },
      end: (result) => records.ended.push(result),
    },
  })
  managers.push(manager)
  return { manager, records }
}
const create = (manager: ReturnType<typeof setup>['manager'], body: CreateBody = offer, runId = crypto.randomUUID()) =>
  manager.create({ caller: CALLER, runId, purpose: 'prod', body, loopback: false, headers: {} })

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.closeAll('shutdown')
    manager.stop()
  }
})

describe('create', () => {
  test('a WebRTC offer answers with the provider SDP, a session id and the caps; the run record begins', async () => {
    const { manager, records } = setup()
    const created = await create(manager)
    expect(created.id).toStartWith('live_loop_')
    expect(created.transport).toEqual({ type: 'webrtc', sdp: expect.stringContaining('v=0') })
    expect(created.limits).toEqual({ max_seconds: 1800, idle_seconds: 180 })
    expect(records.begun).toEqual([created.id])
    expect(manager.active()).toEqual({ id: created.id, caller: CALLER })
  })

  test("the run record carries the create's purpose: a verify session is not a production run", async () => {
    const { manager, records } = setup()
    await manager.create({
      caller: CALLER,
      runId: crypto.randomUUID(),
      purpose: 'verify',
      body: offer,
      loopback: false,
      headers: {},
    })
    expect(records.purposes).toEqual(['verify'])
  })

  test('one live session at a time: a second create is a 409 until the first ends', async () => {
    const { manager } = setup()
    const first = await create(manager)
    const refused = await create(manager).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(LiveError)
    expect(refused).toMatchObject({ status: 409, code: 'live_session_active' })
    await manager.close(first.id, CALLER)
    expect((await create(manager)).id).not.toBe(first.id)
  })

  test("the model is the route's: the provider session carries it, whatever the caller sent", async () => {
    let sent: Record<string, unknown> | undefined
    const loop = loopbackUpstream()
    const { manager } = setup({
      upstream: {
        ...loop,
        createWebrtc: (input) => {
          sent = input.session
          return loop.createWebrtc(input)
        },
      },
    })
    await create(manager, { ...offer, voice: 'juni', instructions: 'Sprich Deutsch.', speech_eagerness: 'high' })
    expect(sent).toEqual({
      model: ROUTE.model,
      audio: { output: { voice: 'juni' } },
      instructions: 'Sprich Deutsch.',
      speech_eagerness: 'high',
      delegation: { type: 'client' },
    })
  })

  test("the delegation's acknowledgement delay reaches the provider session; 801 is refused with 400", async () => {
    const sent: Record<string, unknown>[] = []
    const loop = loopbackUpstream()
    const { manager } = setup({
      upstream: {
        ...loop,
        createWebrtc: (input) => {
          sent.push(input.session)
          return loop.createWebrtc(input)
        },
      },
    })
    const door = createLiveDoor({ manager, auth: () => CALLER, routeId: 'audio.live', isOpen: () => true })
    const post = async (delay: number) => {
      const url = new URL('http://door/v1/live/sessions')
      const body = JSON.stringify({ ...offer, delegation: { type: 'client', acknowledgement_delay_ms: delay } })
      return (await door.route(new Request(url, { method: 'POST', body }), url)) as Response
    }
    const refused = await post(801)
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: { code: 'invalid_request' } })
    expect((await post(800)).status).toBe(201)
    expect(sent.map((session) => session['delegation'])).toEqual([{ type: 'client', acknowledgement_delay_ms: 800 }])
  })

  test('a sideband that cannot open fails the create and frees the slot: a session the door cannot cap is not handed out', async () => {
    const loop = loopbackUpstream()
    const { manager } = setup({
      upstream: { ...loop, openSocket: () => Promise.reject(new Error('501')) },
    })
    expect(await create(manager).catch((error: unknown) => error)).toMatchObject({
      status: 502,
      code: 'live_sideband_unavailable',
    })
    expect(manager.active()).toBeNull()
  })

  test('a websocket session starts with session.start and answers with the provider id', async () => {
    const { manager } = setup()
    const created = await create(manager, socketBody)
    expect(created.transport).toEqual({ type: 'websocket' })
    expect(created.id).toStartWith('live_loop_')
  })
})

describe('attach relay', () => {
  test("provider events reach the caller, and the caller's events reach the provider", async () => {
    const { manager } = setup()
    const { id } = await create(manager)
    const caller = new Caller()
    manager.canAttach(id, CALLER)
    manager.attach(id, caller)
    // Provider to caller: the script's transcript and delegation.
    await until(() => caller.types().includes('session.delegation.created'), 'the delegation')
    expect(caller.types()).toContain('session.input_transcript.delta')
    // Caller to provider: the loopback answers an append with the model's speech.
    manager.fromClient(
      id,
      JSON.stringify({
        type: 'session.commentary.append',
        delegation_id: 'item_loop_1',
        content: 'Morgen wird es sonnig.',
      }),
    )
    await until(() => caller.got.some((event) => event['delta'] === 'Morgen wird es sonnig.'), 'the echo')
  })

  test('a session belongs to its creator, and one caller attaches at a time', async () => {
    const { manager } = setup()
    const { id } = await create(manager)
    expect(() => manager.canAttach(id, 'someone-else')).toThrow(LiveError)
    manager.attach(id, new Caller())
    expect(() => manager.canAttach(id, CALLER)).toThrow(expect.objectContaining({ code: 'live_attach_taken' }))
  })

  test('session.start from the caller is refused and never reaches the provider', async () => {
    const sent: string[] = []
    const loop = loopbackUpstream()
    const { manager } = setup({
      upstream: {
        ...loop,
        openSocket: async (input) => {
          const socket = await loop.openSocket(input)
          const send = socket.send.bind(socket)
          socket.send = (data) => {
            sent.push(String(data))
            send(data)
          }
          return socket
        },
      },
    })
    const { id } = await create(manager)
    const caller = new Caller()
    manager.attach(id, caller)
    manager.fromClient(id, JSON.stringify({ type: 'session.start', session: {} }))
    expect(caller.got.at(-1)).toMatchObject({ type: 'error', error: { code: 'live_event_refused' } })
    expect(sent).toEqual([])
  })

  test('a websocket session carries audio over the attach socket, and ends when that socket goes', async () => {
    const { manager, records } = setup()
    const { id } = await create(manager, socketBody)
    const caller = new Caller()
    manager.attach(id, caller)
    manager.fromClient(id, JSON.stringify({ type: 'session.input_audio.append', audio: 'AAAA' }))
    await until(() => caller.types().includes('session.input_transcript.delta'), 'the transcript')
    manager.detach(id, caller)
    await until(() => records.ended.length === 1, 'the end')
    expect(records.ended[0]).toMatchObject({ sessionId: id, reason: 'client-gone' })
  })
})

describe('the real sideband', () => {
  const audio: LoopbackOptions = {
    script: [
      { afterMs: 10, event: { type: 'session.input_audio.append', audio: 'AAAA' } },
      { afterMs: 15, event: { type: 'session.output_audio.delta', delta: 'AAAA' } },
      { afterMs: 20, event: { type: 'session.output_transcript.delta', delta: 'hallo', start_ms: 0, end_ms: 200 } },
    ],
  }
  async function heard(body: CreateBody) {
    const { manager } = setup({ loopback: audio })
    const { id } = await create(manager, body)
    const caller = new Caller()
    manager.attach(id, caller)
    await until(() => caller.types().includes('session.output_transcript.delta'), 'the transcript after the audio')
    return caller.types().filter((type) => String(type).includes('_audio'))
  }

  test("a WebRTC caller has the audio already: the sideband's two audio events are not relayed", async () => {
    expect(await heard(offer)).toEqual([])
  })

  test("a websocket caller's audio crosses the attach socket: the audio events are relayed", async () => {
    expect(await heard(socketBody)).toEqual(['session.input_audio.append', 'session.output_audio.delta'])
  })

  test('session.closed then a 1006 is one end, complete, the caller close it was asked for', async () => {
    const loop = loopbackUpstream()
    let port: UpstreamSocket | undefined
    const { manager, records } = setup({
      upstream: {
        ...loop,
        openSocket: async (input) => (port = await loop.openSocket(input)),
      },
    })
    const { id } = await create(manager)
    // The provider closes on its own word (the caller asked on its data channel), then drops the sideband.
    const dropped = port!.onclose
    port!.onmessage?.(
      JSON.stringify({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 24, video_seconds: 0 } }),
    )
    dropped?.({ code: 1006, reason: '' })
    expect(records.ended).toHaveLength(1)
    expect(records.ended[0]).toMatchObject({ sessionId: id, reason: 'client', complete: true, seconds: 24 })
  })
})

describe('close and the cost record', () => {
  test("close waits for the provider's final usage and prices it: 60 active and 30 standby seconds are 0.06 USD", async () => {
    const { manager, records } = setup({ loopback: { usage: { seconds: 90, activeSeconds: 60, standbySeconds: 30 } } })
    const { id } = await create(manager)
    const caller = new Caller()
    manager.attach(id, caller)
    const result = await manager.close(id, CALLER)
    expect(result).toMatchObject({
      sessionId: id,
      reason: 'client',
      seconds: 90,
      activeSeconds: 60,
      standbySeconds: 30,
      complete: true,
      routeId: 'audio.live',
      model: ROUTE.model,
    })
    expect(result.costUsd).toBeCloseTo(0.06, 12)
    expect(records.ended).toEqual([result])
    // The close event is the provider's, with the door's account.
    const closed = caller.got.find((event) => event['type'] === 'session.closed')
    expect(closed).toMatchObject({
      usage: { seconds: 90, active_seconds: 60, paused_seconds: 30 },
      agw: { reason: 'client', complete: true, run_id: result.runId },
    })
    expect(caller.closed).toEqual({ code: 1000, reason: 'client' })
    // Idempotent: the stored record, not a second end.
    expect(await manager.close(id, CALLER)).toEqual(result)
    expect(records.ended).toHaveLength(1)
  })

  test('a three-minute session of active speech costs 0.15 USD at 0.05 USD a minute', async () => {
    const { manager } = setup({ loopback: { usage: { seconds: 180, activeSeconds: 180, standbySeconds: 0 } } })
    const { id } = await create(manager)
    expect((await manager.close(id, CALLER)).costUsd).toBeCloseTo(0.15, 12)
  })

  test("a provider that never answers the close is estimated from the door's clock and marked incomplete", async () => {
    let clock = 1_000_000
    const loop = loopbackUpstream({ mute: true })
    const manager = createLiveManager({
      upstream: loop,
      loopback: loop,
      route: ROUTE,
      limits: { closeGraceMs: 30 },
      isOpen: () => true,
      logger,
      now: () => clock,
    })
    managers.push(manager)
    const { id } = await manager.create({
      caller: CALLER,
      runId: crypto.randomUUID(),
      purpose: 'prod',
      body: offer,
      loopback: false,
      headers: {},
    })
    const caller = new Caller()
    manager.attach(id, caller)
    clock += 120_000
    const result = await manager.close(id, CALLER)
    expect(result).toMatchObject({ complete: false, seconds: 120, activeSeconds: 120, standbySeconds: 0 })
    expect(result.costUsd).toBeCloseTo(0.1, 12)
    expect(caller.got.find((event) => event['type'] === 'session.closed')).toMatchObject({
      agw: { complete: false, reason: 'client' },
    })
  })

  test("session.close on the attach socket ends the session as the caller's close", async () => {
    const { manager, records } = setup()
    const { id } = await create(manager)
    manager.attach(id, new Caller())
    manager.fromClient(id, JSON.stringify({ type: 'session.close' }))
    await until(() => records.ended.length === 1, 'the end')
    expect(records.ended[0]).toMatchObject({ reason: 'client' })
  })
})

describe('the caps teach', () => {
  test('a session ends at its length cap, and the close event says which cap and how long', async () => {
    const { manager, records } = setup({ limits: { maxSessionMs: 120 } })
    const { id } = await create(manager)
    const caller = new Caller()
    manager.attach(id, caller)
    await until(() => records.ended.length === 1, 'the cap')
    expect(records.ended[0]).toMatchObject({ sessionId: id, reason: 'max_duration' })
    const closed = caller.got.find((event) => event['type'] === 'session.closed') as { agw: Record<string, unknown> }
    expect(closed.agw).toMatchObject({ reason: 'max_duration', limit_seconds: 0.12 })
    expect(closed.agw['message']).toContain("the door's limit")
    expect(manager.active()).toBeNull()
  })

  test('silence ends a session, and speech keeps it going', async () => {
    // Speech at 30, 60 and 90 ms with a 100 ms idle limit: the session outlives the 100 ms a silent one would not.
    const script = [30, 60, 90].map((afterMs) => ({
      afterMs,
      event: { type: 'session.input_transcript.delta', delta: 'hallo', start_ms: 0, end_ms: 1 },
    }))
    const { manager, records } = setup({ loopback: { script }, limits: { idleMs: 100 } })
    const started = Date.now()
    const { id } = await create(manager)
    const caller = new Caller()
    manager.attach(id, caller)
    await until(() => records.ended.length === 1, 'the idle end')
    expect(Date.now() - started).toBeGreaterThanOrEqual(185)
    expect(records.ended[0]).toMatchObject({ sessionId: id, reason: 'idle' })
    const closed = caller.got.find((event) => event['type'] === 'session.closed') as { agw: Record<string, unknown> }
    expect(closed.agw).toMatchObject({ reason: 'idle', limit_seconds: 0.1 })
    expect(closed.agw['message']).toContain('without speech')
  })

  test('the default caps are 30 minutes of session and 3 minutes without speech', () => {
    expect(LIVE_LIMITS).toMatchObject({ maxSessionMs: 30 * 60_000, idleMs: 3 * 60_000 })
  })
})

describe('the gateway upstream', () => {
  test("a create's abort after the sideband opened leaves the sideband open", async () => {
    const opened: string[] = []
    const serverSide: Array<{ send(data: string): unknown }> = []
    const upstreamServer = Bun.serve<{ auth: string }>({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, bunServer) => {
        const auth = request.headers.get('authorization') ?? ''
        return bunServer.upgrade(request, { data: { auth } }) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        open: (ws) => {
          opened.push(ws.data.auth)
          serverSide.push(ws)
        },
        message() {},
      },
    })
    try {
      const upstream = gatewayUpstream({
        openaiBase: `http://127.0.0.1:${upstreamServer.port}/openai/v1`,
        token: 'secret',
        fetch,
      })
      const controller = new AbortController()
      const socket = await upstream.openSocket({ sessionId: 'live_1', headers: {}, signal: controller.signal })
      const heard: string[] = []
      socket.onmessage = (data) => heard.push(String(data))
      controller.abort()
      await Bun.sleep(50)
      // A closed port cannot hear the provider: the proof is a message that arrives after the abort.
      serverSide[0]?.send('after the abort')
      await until(() => heard.length > 0, 'the message after the abort')
      expect(heard).toEqual(['after the abort'])
      expect(opened).toEqual(['Bearer secret'])
      socket.close()
    } finally {
      void upstreamServer.stop(true)
    }
  })
})

describe('the HTTP and WebSocket door', () => {
  let server: ReturnType<typeof Bun.serve> | undefined
  afterEach(() => void server?.stop(true))

  function serve() {
    const { manager, records } = setup({ loopback: { usage: { seconds: 60, activeSeconds: 60, standbySeconds: 0 } } })
    const door = createLiveDoor({
      manager,
      auth: (header) => (header === 'Bearer good' ? CALLER : null),
      routeId: 'audio.live',
      isOpen: () => true,
    })
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request, bunServer) => {
        const answer = await door.route(request, new URL(request.url), bunServer)
        return typeof answer === 'symbol' ? undefined : (answer ?? new Response('not found', { status: 404 }))
      },
      websocket: door.websocket,
    })
    return { base: `http://127.0.0.1:${server.port}`, records }
  }
  const post = (url: string, body: unknown, token = 'good') =>
    fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('create, attach over a real WebSocket in both directions, close', async () => {
    const { base, records } = serve()
    const created = await post(`${base}/v1/live/sessions`, offer)
    expect(created.status).toBe(201)
    const run = created.headers.get('agw-run-id')
    const body = (await created.json()) as {
      id: string
      attach_url: string
      run_id: string
      transport: { sdp: string }
    }
    expect(body.run_id).toBe(run!)
    expect(body.attach_url).toBe(`/v1/live/sessions/${body.id}/attach`)
    expect(body.transport.sdp).toContain('v=0')

    const socket = new WebSocket(`${base.replace('http', 'ws')}${body.attach_url}`, {
      headers: { authorization: 'Bearer good' },
    } as never)
    const seen: Array<Record<string, unknown>> = []
    socket.onmessage = (event) => seen.push(JSON.parse(String(event.data)))
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    await until(() => seen.some((event) => event['type'] === 'session.delegation.created'), 'provider events')
    socket.send(JSON.stringify({ type: 'session.commentary.append', delegation_id: 'item_loop_1', content: 'Sonne' }))
    await until(() => seen.some((event) => event['delta'] === 'Sonne'), 'the echo')

    const closed = await post(`${base}/v1/live/sessions/${body.id}/close`, {})
    expect(closed.status).toBe(200)
    expect(await closed.json()).toMatchObject({
      id: body.id,
      status: 'closed',
      reason: 'client',
      usage: { seconds: 60, active_seconds: 60, standby_seconds: 0 },
      cost_usd: expect.closeTo(0.05, 12),
      run_id: run,
    })
    await until(() => seen.some((event) => event['type'] === 'session.closed'), 'the close event')
    expect(records.ended).toHaveLength(1)
  })

  test('a malformed escape in a session id is a 404, not a crash', async () => {
    const { base } = serve()
    const response = await post(`${base}/v1/live/sessions/%E0%A4%A/close`, {})
    expect(response.status).toBe(404)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('session_not_found')
  })

  test("401 without a token, 400 on a bad body, 404 for another caller's or an unknown session, 426 without an upgrade", async () => {
    const { base } = serve()
    expect((await post(`${base}/v1/live/sessions`, offer, 'bad')).status).toBe(401)
    const bad = await post(`${base}/v1/live/sessions`, { transport: { type: 'webrtc' } })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_request')
    expect((await post(`${base}/v1/live/sessions/nope/close`, {})).status).toBe(404)
    const { id } = (await (await post(`${base}/v1/live/sessions`, offer)).json()) as { id: string }
    const plain = await fetch(`${base}/v1/live/sessions/${id}/attach`, { headers: { authorization: 'Bearer good' } })
    expect(plain.status).toBe(426)
    const second = await post(`${base}/v1/live/sessions`, offer)
    expect(second.status).toBe(409)
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe('live_session_active')
  })
})
