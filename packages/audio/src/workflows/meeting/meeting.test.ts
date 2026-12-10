import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Usage } from '@agent-workflows/runtime'
import { type FakeGateway, startFakeGateway } from '@agent-workflows/testing/gateway'
import { fakeMedia, testDeps } from '../../../test/support.ts'
import type { MediaPort } from '../../media/audio.ts'
import { createVoiceLibrary } from '../../voices/library.ts'
import { createMeetingWorkflow, MeetingInput, type MeetingOutputValue, ownerLabel } from './index.ts'
import module from './module.ts'

const dir = mkdtempSync(join(tmpdir(), 'agw-meeting-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const micPath = join(dir, 'mic.wav')
const appPath = join(dir, 'app.wav')
await Bun.write(micPath, new Uint8Array(900))
await Bun.write(appPath, new Uint8Array(1000))

/** Three chunks each: the microphone track (900 bytes) probes as 1800 s, cut every 600; the app track as 7000 s. */
const media: MediaPort = {
  ...fakeMedia,
  compressForStt: async (input) => new Uint8Array(input.byteLength).buffer,
  duration: async (data) => (('byteLength' in data ? data.byteLength : data.size) === 900 ? 1800 : 7000),
  slice: async () => new Uint8Array(10).buffer,
}

const seg = (text: string, start: number, end: number, speaker_id?: string) => ({
  type: 'transcription_segment',
  text: ` ${text}`,
  start,
  end,
  ...(speaker_id ? { speaker_id } : {}),
})

let gw: FakeGateway
let n = 0
afterEach(() => gw.stop())

/** `adaSeconds`: how long Ada's one segment on the app track is; under 3 s the name does not count. */
async function setup(env: Record<string, string> = {}, people: string[] = [], adaSeconds = 3) {
  const stateDir = join(dir, `state-${++n}`)
  const library = createVoiceLibrary(stateDir)
  for (const name of people) await library.addClip(name, new Uint8Array([name.length]))
  const seen = { app: 0, mic: 0 }
  gw = startFakeGateway({
    transcriptions: (req) => {
      const app = req.form?.has('diarize') === true
      const i = seen[app ? 'app' : 'mic']++
      return Response.json({
        text: 'x',
        usage: { prompt_audio_seconds: 60 },
        segments: app
          ? [seg('from the app', i, i + (i === 1 ? adaSeconds : 1), i === 1 ? 'Ada' : 'speaker_0')]
          : [seg('from the mic', i + 0.5, i + 1.5)],
      })
    },
  })
  const deps = testDeps(gw, { media, env })
  const { workflow, cli } = createMeetingWorkflow({ audio: deps, library })
  const usage: Usage[] = []
  const steps: string[] = []
  const ctx = {
    step: (id: string, fn: (scope: unknown) => unknown) => {
      steps.push(id)
      return fn({
        signal: new AbortController().signal,
        key: `run:${id}`,
        attribution: undefined,
        arm: undefined,
        progress: () => {},
        addUsage: (u: Usage) => usage.push(u),
      })
    },
  }
  const run = (raw: Record<string, unknown>) =>
    (workflow.run as (ctx: unknown, input: unknown) => Promise<MeetingOutputValue>)(ctx, workflow.input.parse(raw))
  return { run, library, usage, steps, cli, workflow }
}

describe('audio.meeting', () => {
  test('the run is three journaled steps; the output merges both tracks and totals the calls', async () => {
    const { run, steps, usage } = await setup()
    const out = await run({ mic: micPath, app: appPath })
    expect(steps).toEqual(['mic', 'app', 'matches'])
    expect(out.chunks.map((c) => [c.track, c.index, c.attempts, c.fallback])).toEqual([
      ['mic', 0, 1, false],
      ['mic', 1, 1, false],
      ['mic', 2, 1, false],
      ['app', 0, 1, false],
      ['app', 1, 1, false],
      ['app', 2, 1, false],
    ])
    // six priced calls of 60 s at 0.004 a minute
    expect(usage).toHaveLength(6)
    expect(out.costUsd).toBeCloseTo(0.024, 8)
    expect(out.appTrack.path).toBe(appPath)
    expect(out.appTrack.segments.map((s) => s.speaker)).toEqual(['Speaker 1', 'Ada', 'Speaker 2'])
    expect(out.turns.map((t) => [t.speaker, t.text])).toEqual([
      ['Speaker 1', 'from the app'],
      ['Me', 'from the mic'],
      ['Me', 'from the mic'],
      ['Me', 'from the mic'],
      ['Ada', 'from the app'],
      ['Speaker 2', 'from the app'],
    ])
    expect(out.speakers.map((s) => s.speaker).sort()).toEqual(['Ada', 'Me', 'Speaker 1', 'Speaker 2'])
    expect(out.speakers[0]?.speaker).toBe('Me')
  })

  test('the enrolled names heard are recorded as matches', async () => {
    const { run, library } = await setup({}, ['Ada', 'Bob'])
    await run({ mic: micPath, app: appPath })
    const listed = await library.list()
    expect(listed.map((p) => [p.name, p.matches])).toEqual([
      ['Ada', 1],
      ['Bob', 0],
    ])
  })

  test('a name heard for under 3 s is no match and no label', async () => {
    const { run, library } = await setup({}, ['Ada'], 1)
    const out = await run({ mic: micPath, app: appPath })
    expect(out.appTrack.segments.map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 1', 'Speaker 2'])
    expect(out.speakers.map((s) => s.speaker)).not.toContain('Ada')
    expect((await library.list())[0]?.matches).toBe(0)
  })

  test('at most 8 references, in the library order, the same on every chunk of the app track only', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `Person${String(i + 1).padStart(2, '0')}`)
    const { run } = await setup({}, names)
    await run({ mic: micPath, app: appPath })
    const withRefs = gw.requests.filter((r) => r.form?.has('speaker_references'))
    expect(withRefs).toHaveLength(3)
    const sent = withRefs.map((r) => String(r.form?.get('speaker_references')))
    expect(new Set(sent).size).toBe(1)
    expect(Object.keys(JSON.parse(sent[0] as string))).toEqual(names.slice(0, 8))
    expect(gw.requests.filter((r) => r.form?.has('diarize'))).toHaveLength(3)
  })

  test('the owner label: the input, else MEETING_OWNER_NAME of the audio env, else Me', async () => {
    expect(ownerLabel({ owner: 'Olive' }, { MEETING_OWNER_NAME: 'Env' })).toBe('Olive')
    expect(ownerLabel({}, { MEETING_OWNER_NAME: ' Env ' })).toBe('Env')
    expect(ownerLabel({}, { MEETING_OWNER_NAME: ' ' })).toBe('Me')
    expect(ownerLabel({}, {})).toBe('Me')
    const fromEnv = await setup({ MEETING_OWNER_NAME: 'Env' })
    expect((await fromEnv.run({ mic: micPath, app: appPath })).turns.some((t) => t.speaker === 'Env')).toBe(true)
    const fromInput = await setup({ MEETING_OWNER_NAME: 'Env' })
    const out = await fromInput.run({ mic: micPath, app: appPath, owner: 'Olive' })
    expect(out.turns.some((t) => t.speaker === 'Olive')).toBe(true)
    expect(out.turns.some((t) => t.speaker === 'Env')).toBe(false)
  })

  test('registration: a json CLI command, absolute paths, an owner of 1 to 40 characters', async () => {
    const { cli, workflow } = await setup()
    expect(workflow.id).toBe('audio.meeting')
    expect(cli).toEqual({ defaultFormat: 'json' })
    expect(MeetingInput.safeParse({ mic: 'mic.wav', app: appPath }).success).toBe(false)
    expect(MeetingInput.safeParse({ mic: micPath, app: appPath, owner: '' }).success).toBe(false)
    expect(MeetingInput.safeParse({ mic: micPath, app: appPath, owner: 'x'.repeat(41) }).success).toBe(false)
    expect(MeetingInput.safeParse({ mic: micPath, app: appPath, owner: 'x'.repeat(40) }).success).toBe(true)
  })

  test('the module refuses to build without audio or stateDir', () => {
    const peers = { peers: [], suites: [] } as never
    expect(() => module.create({} as never, peers)).toThrow('audio')
    expect(() => module.create({ audio: {} } as never, peers)).toThrow('stateDir')
  })
})
