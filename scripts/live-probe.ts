// Spike probe for the GPT-Live API through the inference gateway (docs/spikes/live.md): reruns each of the five questions
// against the gateway and IU and prints what answered. Where the upstream serves Live it opens short sessions, each closed
// within seconds (about 0.05 USD a minute).
//
//   secrets-run run --env-file=.env.gateway.tpl -- bun scripts/live-probe.ts
//
// Hosts and keys are redacted in the output: this repo is public.
import { lookup } from 'node:dns/promises'
import { $ } from 'bun'

const LIVE_MODEL = 'gpt-live-1.2'
const REALTIME_MODEL = 'gpt-realtime-2.1'
const VOICE = 'juni'

const env = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is unset: run through secrets-run with .env.gateway.tpl`)
  return value
}
const apiKey = env('IU_API_KEY')
const secret = env('AGW_API_SECRET')
const iu = env('IU_BASE_URL').replace(/\/anthropic\/?$/, '')
const gateway = process.env['AGW_GATEWAY_URL'] ?? 'http://127.0.0.1:7794'

const redact = (text: string): string =>
  text
    .replaceAll(new URL(iu).host, '<iu-host>')
    .replaceAll(apiKey, '<key>')
    .replaceAll(secret, '<secret>')
    .replaceAll(/\s+/g, ' ')
    .slice(0, 400)

// `x-agw-purpose: probe`: the refusals this asks for are its results, not gateway errors (docs/gateway.md §Span status).
const doors = {
  gateway: { base: gateway, auth: { authorization: `Bearer ${secret}`, 'x-agw-purpose': 'probe' } },
  iu: { base: iu, auth: { authorization: `Bearer ${apiKey}` } },
}
type Door = keyof typeof doors

async function post(label: string, door: Door, path: string, body: unknown): Promise<{ status: number; text: string }> {
  const form = body instanceof FormData
  const response = await fetch(`${doors[door].base}${path}`, {
    method: 'POST',
    headers: { ...doors[door].auth, ...(form ? {} : { 'content-type': 'application/json' }) },
    body: form ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  console.log(`  ${label} [${door}] ${response.status} ${response.ok ? '' : redact(text)}`)
  return { status: response.status, text }
}

/** Resolves with what the upgrade did: the first server message, or the failure. */
function upgrade(label: string, door: Door, path: string, first?: unknown): Promise<void> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${doors[door].base.replace(/^http/, 'ws')}${path}`, { headers: doors[door].auth })
    const done = (outcome: string) => {
      clearTimeout(timer)
      console.log(`  ${label} [${door}] ${redact(outcome)}`)
      socket.onerror = socket.onclose = socket.onmessage = null
      socket.close()
      resolve()
    }
    const timer = setTimeout(() => done('no answer in 15 s'), 15_000)
    socket.onopen = () => (first === undefined ? done('open') : socket.send(JSON.stringify(first)))
    socket.onmessage = (event) => done(`open, first event: ${String(event.data)}`)
    socket.onerror = (event) => done((event as ErrorEvent).message)
    socket.onclose = (event) => done(`closed ${event.code} ${event.reason}`)
  })
}

/** A page of the shared headless Chrome, in its own browser context: the WebRTC peer a phone would be. */
async function browserPage() {
  const devtools = (await $`shared-chrome ensure`.text()).trim()
  const version = (await (await fetch(new URL('/json/version', devtools.replace(/^ws/, 'http')))).json()) as {
    webSocketDebuggerUrl: string
  }
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  type Reply = { id: number; result?: unknown; error?: { message: string } }
  const pending = new Map<number, (message: Reply) => void>()
  let nextId = 0
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Reply
    pending.get(message.id)?.(message)
  }
  const send = <T>(method: string, params: object, sessionId?: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, (message) =>
        message.error ? reject(new Error(message.error.message)) : resolve(message.result as T),
      )
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const { browserContextId } = await send<{ browserContextId: string }>('Target.createBrowserContext', {})
  const target = { url: 'about:blank', browserContextId }
  const { targetId } = await send<{ targetId: string }>('Target.createTarget', target)
  const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
  return {
    async evaluate<T>(expression: string): Promise<T> {
      const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true }
      const { result, exceptionDetails } = await send<{
        result: { value: unknown }
        exceptionDetails?: { text: string; exception?: { description?: string } }
      }>('Runtime.evaluate', params, sessionId)
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value as T
    },
    async close() {
      await send('Target.disposeBrowserContext', { browserContextId })
      socket.close()
    },
  }
}

// Runs in the page: a silent microphone track and the events data channel, then the offer with its candidates.
const OFFER = `(async () => {
  const pc = new RTCPeerConnection()
  const audio = new AudioContext()
  pc.addTrack(audio.createMediaStreamDestination().stream.getAudioTracks()[0])
  const events = []
  const channel = pc.createDataChannel('oai-events')
  channel.onmessage = (message) => events.push(JSON.parse(message.data))
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve()
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve()
    setTimeout(resolve, 3000)
  })
  globalThis.peer = { pc, channel, events }
  return pc.localDescription.sdp
})()`

// Runs in the page: apply the answer, wait for the first server event, say where the media goes, close the session.
const connect = (answer: string) => `(async () => {
  const { pc, channel, events } = globalThis.peer
  const started = performance.now()
  await pc.setRemoteDescription({ type: 'answer', sdp: ${JSON.stringify(answer)} })
  const until = async (test) => {
    for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 100))
  }
  await until(() => events.length > 0)
  const firstEventMs = Math.round(performance.now() - started)
  const stats = [...(await pc.getStats()).values()]
  const transport = stats.find((s) => s.type === 'transport' && s.selectedCandidatePairId)
  const pair = stats.find((s) => s.id === transport?.selectedCandidatePairId)
  const remote = stats.find((s) => s.id === pair?.remoteCandidateId)
  const local = stats.find((s) => s.id === pair?.localCandidateId)
  const result = {
    ice: pc.iceConnectionState,
    firstEvent: events[0]?.type ?? null,
    firstEventMs,
    media: remote ? { local: local.candidateType, remote: remote.candidateType, protocol: remote.protocol, port: remote.port } : null,
    address: remote?.address ?? null,
  }
  if (events[0]?.type === 'session.started') {
    channel.send(JSON.stringify({ type: 'session.close' }))
    await until(() => events.some((e) => e.type === 'session.closed'))
    result.usage = events.find((e) => e.type === 'session.closed')?.usage ?? null
  }
  pc.close()
  return result
})()`

const live = { model: LIVE_MODEL, delegation: { type: 'client' }, audio: { output: { voice: VOICE } } }
const badOffer = { type: 'webrtc', sdp: 'v=0\r\n' }

console.log('1. Session creation (a refusal is expected to name the field it misses)')
const listed = await fetch(`${gateway}/openai/v1/models`, { headers: doors.gateway.auth })
const { data } = (await listed.json()) as { data: { id: string }[] }
console.log('  listed models:', data.map((model) => model.id).filter((id) => id.startsWith('gpt-live')).join(', '))
for (const door of ['gateway', 'iu'] as const) {
  await post('documented body', door, '/openai/v1/live/sessions', { session: live, transport: badOffer })
  await post('with a top-level model', door, '/openai/v1/live/sessions', {
    model: LIVE_MODEL,
    session: live,
    transport: badOffer,
  })
  await post('instant connect ticket', door, '/openai/v1/live/connections', { session: live, transport: badOffer })
}
const form = new FormData()
form.set('model', LIVE_MODEL)
form.set('session', JSON.stringify(live))
form.set('sdp', badOffer.sdp)
await post('multipart', 'gateway', '/openai/v1/live/sessions', form)

console.log('2. WebSocket session')
const start = { type: 'session.start', session: { ...live, audio: { ...live.audio, format: { type: 'audio/pcm', rate: 24_000 } } } }
await upgrade('live', 'gateway', '/openai/v1/live/sessions', start)
await upgrade('live', 'iu', '/openai/v1/live/sessions', start)
await upgrade('realtime (not Live)', 'iu', `/openai/v1/realtime?model=${REALTIME_MODEL}`)

console.log('3. WebRTC: SDP exchange through the gateway with a real Chrome offer')
const iuAddresses = new Set((await lookup(new URL(iu).hostname, { all: true })).map((entry) => entry.address))
const page = await browserPage()
// The media address itself stays out of the output; only whether it is the upstream's own.
const report = async (expression: string) => {
  const { address, ...result } = await page.evaluate<{ address: string | null }>(expression)
  console.log('  ', JSON.stringify(result), 'media goes to IU:', address === null ? 'unknown' : iuAddresses.has(address))
}
try {
  const offer = await page.evaluate<string>(OFFER)
  const created = await post('live', 'gateway', '/openai/v1/live/sessions', {
    session: live,
    transport: { type: 'webrtc', sdp: offer },
  })
  if (created.status < 300) {
    const { transport } = JSON.parse(created.text) as { transport: { sdp: string } }
    console.log('  THE LIVE ROUTE IS OPEN')
    await report(connect(transport.sdp))
  }
  // The control: the same exchange on the Realtime API shows whether media would flow past the gateway.
  for (const model of [LIVE_MODEL, REALTIME_MODEL]) {
    const call = new FormData()
    call.set('model', model)
    call.set('session', JSON.stringify({ type: 'realtime', model }))
    call.set('sdp', await page.evaluate<string>(OFFER))
    const answer = await post(`realtime/calls ${model}`, 'gateway', '/openai/v1/realtime/calls', call)
    if (answer.status < 300) await report(connect(answer.text))
  }

  console.log('4. Sideband attach to a session created with a real offer')
  const created4 = await post('session to attach to', 'gateway', '/openai/v1/live/sessions', {
    session: live,
    transport: { type: 'webrtc', sdp: await page.evaluate<string>(OFFER) },
  })
  if (created4.status < 300) {
    const { session, transport } = JSON.parse(created4.text) as { session: { id: string }; transport: { sdp: string } }
    await upgrade('attach', 'gateway', `/openai/v1/live/sessions/${encodeURIComponent(session.id)}/attach`)
    // Connects the peer and closes the session over its data channel.
    await report(connect(transport.sdp))
  }
} finally {
  await page.close()
}


console.log('5. Barge-in is not scripted here: scripts/live-session.ts drives a session with speech')
