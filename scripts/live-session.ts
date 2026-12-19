// Drives one live session through the audio door with synthesized German speech and prints the session's record: the
// instrument of the acceptance "one real three-minute session" (docs/audio-door.md §Driving a session).
//
//   secrets-run run --env-file=.env.gateway.tpl -- bun scripts/live-session.ts [--seconds 180] [--loopback]
//
// The speech is the door's own `/v1/audio/speech` (PCM, 24 kHz): a few German sentences, one every 40 s, sent in real time
// as `session.input_audio.append` over a websocket session, so the session also has silence to bill as standby. `--loopback`
// runs it against the replay (no provider, no spend). Exit 0 only when the session answered (an output transcript came
// back) and closed with a complete record.
const door = process.env['AGW_AUDIO_URL'] ?? 'http://127.0.0.1:7792'
const secret = process.env['AGW_API_SECRET']
if (!secret) throw new Error('AGW_API_SECRET is unset: run through secrets-run with .env.gateway.tpl')
const flag = (name: string) => process.argv.includes(name)
const seconds = Number(process.argv[process.argv.indexOf('--seconds') + 1]) || 180
const loopback = flag('--loopback')

const PHRASES = [
  'Hallo! Kannst du mir kurz sagen, wie das Wetter morgen in Hamburg wird?',
  'Danke. Und was sollte ich heute Abend zum Essen kochen, wenn ich wenig Zeit habe?',
  'Super. Erinnere mich bitte daran, dass ich morgen früh den Arzttermin habe.',
  'Das war alles für heute. Vielen Dank und bis später!',
]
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

// The phrases are synthesized before the create: the door buffers nothing before the attach.
const phrases = await Promise.all(PHRASES.map(synthesize))
const created = await fetch(`${door}/v1/live/sessions`, {
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json', 'x-agw-purpose': 'verify', ...(loopback ? { 'x-agw-live-loopback': '1' } : {}) },
  body: JSON.stringify({
    transport: { type: 'websocket', format: { type: 'audio/pcm', rate: RATE } },
    instructions: 'Du bist ein freundlicher Sprachassistent. Antworte kurz auf Deutsch.',
    speech_eagerness: 'medium',
  }),
})
const createdText = await created.text()
if (created.status !== 201) {
  console.log(`create: ${created.status} ${createdText}`)
  process.exit(2)
}
const session = JSON.parse(createdText) as { id: string; attach_url: string; limits: unknown; run_id: string }
console.log(`session ${session.id}, run ${session.run_id}, limits ${JSON.stringify(session.limits)}`)

const socket = new WebSocket(`${door.replace(/^http/, 'ws')}${session.attach_url}`, { headers: auth } as never)
const heard: Record<string, number> = {}
let spoken = ''
socket.onmessage = (message) => {
  const event = JSON.parse(String(message.data)) as { type: string; delta?: string }
  heard[event.type] = (heard[event.type] ?? 0) + 1
  if (event.type === 'session.output_transcript.delta') spoken += event.delta ?? ''
  if (event.type === 'session.closed') console.log(`closed event: ${JSON.stringify(event)}`)
}
await new Promise<void>((resolve, reject) => {
  socket.onopen = () => resolve()
  socket.onerror = () => reject(new Error('attach failed'))
})

const started = Date.now()
let phrase = 0
while (Date.now() - started < seconds * 1000 && socket.readyState === WebSocket.OPEN) {
  const audio = phrases[phrase++ % phrases.length] ?? new Uint8Array()
  const sentAt = Date.now()
  for (let offset = 0; offset < audio.length && Date.now() - started < seconds * 1000; offset += CHUNK_BYTES) {
    socket.send(JSON.stringify({ type: 'session.input_audio.append', audio: Buffer.from(audio.subarray(offset, offset + CHUNK_BYTES)).toString('base64') }))
    await Bun.sleep(100)
  }
  // Silence until the next phrase: the session's standby time.
  await Bun.sleep(Math.max(0, PHRASE_EVERY_MS - (Date.now() - sentAt)))
}

const closed = await fetch(`${door}/v1/live/sessions/${session.id}/close`, { method: 'POST', headers: auth })
const record = (await closed.json()) as { complete?: boolean }
console.log(`events heard: ${JSON.stringify(heard)}`)
console.log(`model said: ${spoken || '(nothing)'}`)
console.log(`record: ${JSON.stringify(record)}`)
process.exit(closed.ok && record.complete === true && spoken.length > 0 ? 0 : 1)
