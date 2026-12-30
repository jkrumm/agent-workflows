// Drives one live session through the audio door with synthesized German speech and prints the session's record
// (docs/audio-door.md §Driving a session).
//
//   secrets-run run --env-file=.env.gateway.tpl -- bun scripts/live-session.ts [--seconds 180] [--webrtc] [--loopback]
//
// The speech is the door's own `/v1/audio/speech` (PCM, 24 kHz): German sentences, one every 40 s, sent in real time. A
// websocket session sends them as `session.input_audio.append` on the attach socket. With `--webrtc` a page of the shared
// headless Chrome is the peer: it offers, and plays the sentences into its microphone track, while the attach socket is
// the server side. A client delegation is answered on the attach socket. `--loopback` runs the websocket flow against the
// replay (no provider, no spend). `--log <file>` writes every event the attach socket heard, one JSON line each, audio
// cut out. Exit 0 only when the model answered (an output transcript came back), a delegation was answered and the record
// is complete.
import { browserPage } from './browser-page.ts'

const door = process.env['AGW_AUDIO_URL'] ?? 'http://127.0.0.1:7792'
const secret = process.env['AGW_API_SECRET']
if (!secret) throw new Error('AGW_API_SECRET is unset: run through secrets-run with .env.gateway.tpl')
const flag = (name: string) => process.argv.includes(name)
const option = (name: string) => (flag(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined)
const seconds = Number(option('--seconds')) || 180
const webrtc = flag('--webrtc')
const loopback = flag('--loopback')
const logFile = option('--log')

const PHRASES = [
  'Hallo! Kannst du mir kurz sagen, wie das Wetter morgen in Hamburg wird?',
  'Danke. Und was sollte ich heute Abend zum Essen kochen, wenn ich wenig Zeit habe?',
  'Super. Erinnere mich bitte daran, dass ich morgen früh den Arzttermin habe.',
  'Das war alles für heute. Vielen Dank und bis später!',
]
const ANSWER = 'Morgen wird es in Hamburg sonnig bei zwölf Grad.'
const RATE = 24_000
const CHUNK_BYTES = (RATE / 10) * 2 // 100 ms of 16-bit mono
const PHRASE_EVERY_MS = 40_000
const auth = { authorization: `Bearer ${secret}` }

async function synthesize(input: string): Promise<Uint8Array> {
  const response = await fetch(`${door}/v1/audio/speech`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-agw-purpose': 'verify' },
    body: JSON.stringify({ model: 'tts-1', input, voice: 'Charon', response_format: 'pcm' }),
  })
  if (!response.ok) throw new Error(`speech ${response.status}: ${await response.text()}`)
  return new Uint8Array(await response.arrayBuffer())
}

// Runs in the page: a microphone track the script can play PCM into, the events data channel, the offer.
const OFFER = `(async () => {
  const pc = new RTCPeerConnection()
  const audio = new AudioContext({ sampleRate: ${RATE} })
  await audio.resume()
  const microphone = audio.createMediaStreamDestination()
  pc.addTrack(microphone.stream.getAudioTracks()[0])
  pc.createDataChannel('oai-events')
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve()
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve()
    setTimeout(resolve, 3000)
  })
  globalThis.peer = { pc, audio, microphone }
  return pc.localDescription.sdp
})()`

// Runs in the page: apply the answer and wait for the media path.
const connect = (answer: string) => `(async () => {
  const { pc } = globalThis.peer
  await pc.setRemoteDescription({ type: 'answer', sdp: ${JSON.stringify(answer)} })
  for (let i = 0; i < 100 && pc.connectionState !== 'connected'; i++) await new Promise((r) => setTimeout(r, 100))
  return pc.connectionState
})()`

// Runs in the page: play 16-bit PCM into the microphone track and resolve when it has played.
const play = (pcm: Uint8Array) => `(async () => {
  const { audio, microphone } = globalThis.peer
  const bytes = Uint8Array.from(atob('${Buffer.from(pcm).toString('base64')}'), (c) => c.charCodeAt(0))
  const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1)
  const buffer = audio.createBuffer(1, samples.length, ${RATE})
  buffer.getChannelData(0).set(Float32Array.from(samples, (sample) => sample / 32768))
  const source = audio.createBufferSource()
  source.buffer = buffer
  source.connect(microphone)
  await new Promise((resolve) => {
    source.onended = resolve
    source.start()
  })
})()`

// The phrases are synthesized before the create: the door buffers nothing before the attach.
const phrases = await Promise.all(PHRASES.map(synthesize))
const page = webrtc ? await browserPage() : undefined
const offer = await page?.evaluate<string>(OFFER)
const created = await fetch(`${door}/v1/live/sessions`, {
  method: 'POST',
  headers: {
    ...auth,
    'content-type': 'application/json',
    'x-agw-purpose': 'verify',
    ...(loopback ? { 'x-agw-live-loopback': '1' } : {}),
  },
  body: JSON.stringify({
    transport: offer
      ? { type: 'webrtc', sdp: offer }
      : { type: 'websocket', format: { type: 'audio/pcm', rate: RATE } },
    instructions: 'Du bist ein freundlicher Sprachassistent. Antworte kurz auf Deutsch.',
    speech_eagerness: 'medium',
  }),
})
const createdText = await created.text()
if (created.status !== 201) {
  console.log(`create: ${created.status} ${createdText}`)
  await page?.close()
  process.exit(2)
}
const session = JSON.parse(createdText) as {
  id: string
  attach_url: string
  limits: unknown
  run_id: string
  transport: { sdp?: string }
}
console.log(`session ${session.id}, run ${session.run_id}, limits ${JSON.stringify(session.limits)}`)

const socket = new WebSocket(`${door.replace(/^http/, 'ws')}${session.attach_url}`, { headers: auth } as never)
const heard: Record<string, number> = {}
const log: string[] = []
const openedAt = Date.now()
let spoken = ''
let delegations = 0
socket.onmessage = (message) => {
  const event = JSON.parse(String(message.data)) as {
    type: string
    delta?: string
    audio?: string
    delegation?: { id?: string }
  }
  heard[event.type] = (heard[event.type] ?? 0) + 1
  if (logFile) {
    const cut = (_: string, value: unknown) => (typeof value === 'string' && value.length > 200 ? '…' : value)
    log.push(JSON.stringify({ atMs: Date.now() - openedAt, ...event }, cut))
  }
  if (event.type === 'session.output_transcript.delta') spoken += event.delta ?? ''
  if (event.type === 'session.delegation.created') {
    const delegation_id = event.delegation?.id
    if (!delegation_id) return
    delegations++
    socket.send(JSON.stringify({ type: 'session.thinking.append', delegation_id, content: 'Ich sehe nach.' }))
    socket.send(JSON.stringify({ type: 'session.commentary.append', delegation_id, content: ANSWER }))
  }
  if (event.type === 'session.closed') console.log(`closed event: ${JSON.stringify(event)}`)
}
await new Promise<void>((resolve, reject) => {
  socket.onopen = () => resolve()
  socket.onerror = () => reject(new Error('attach failed'))
})

if (page) console.log(`peer: ${await page.evaluate<string>(connect(session.transport.sdp ?? ''))}`)

/** Sends one phrase in real time: into the peer's microphone, or as audio events on the attach socket. */
async function say(audio: Uint8Array, until: number): Promise<void> {
  if (page) return page.evaluate(play(audio))
  for (let offset = 0; offset < audio.length && Date.now() < until; offset += CHUNK_BYTES) {
    const chunk = Buffer.from(audio.subarray(offset, offset + CHUNK_BYTES)).toString('base64')
    socket.send(JSON.stringify({ type: 'session.input_audio.append', audio: chunk }))
    await Bun.sleep(100)
  }
}

const until = Date.now() + seconds * 1000
let phrase = 0
while (Date.now() < until && socket.readyState === WebSocket.OPEN) {
  const sentAt = Date.now()
  await say(phrases[phrase++ % phrases.length] ?? new Uint8Array(), until)
  // Silence until the next phrase: the session's standby time.
  await Bun.sleep(Math.max(0, Math.min(until, sentAt + PHRASE_EVERY_MS) - Date.now()))
}

const closed = await fetch(`${door}/v1/live/sessions/${session.id}/close`, { method: 'POST', headers: auth })
const record = (await closed.json()) as { complete?: boolean }
await page?.close()
if (logFile) await Bun.write(logFile, `${log.join('\n')}\n`)
console.log(`events heard: ${JSON.stringify(heard)}`)
console.log(`delegations answered: ${delegations}`)
console.log(`model said: ${spoken || '(nothing)'}`)
console.log(`record: ${JSON.stringify(record)}`)
process.exit(closed.ok && record.complete === true && spoken.length > 0 && delegations > 0 ? 0 : 1)
