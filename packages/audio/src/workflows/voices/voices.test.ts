import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostWorkflow } from '@agent-workflows/host'
import { caught, hasFfmpeg, toneFile } from '../../../test/support.ts'
import { createVoiceLibrary } from '../../voices/library.ts'
import { createVoiceWorkflows } from './index.ts'
import module from './module.ts'

const dir = mkdtempSync(join(tmpdir(), 'agw-voices-wf-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const stateDir = join(dir, 'state')
const workflows = createVoiceWorkflows(createVoiceLibrary(stateDir))
const byId = (id: string): HostWorkflow => {
  const found = workflows.find((w) => w.workflow.id === id)
  if (!found) throw new Error(`no workflow ${id}`)
  return found
}

/** One workflow run as the runtime drives it, minus the journal: the input parsed, the steps called in place. */
async function run(id: string, raw: Record<string, unknown>): Promise<unknown> {
  const { workflow } = byId(id)
  const ctx = {
    step: (_id: string, fn: (scope: unknown) => unknown) => fn({ signal: new AbortController().signal }),
  }
  return (workflow.run as (ctx: unknown, input: unknown) => Promise<unknown>)(ctx, workflow.input.parse(raw))
}

describe('registration', () => {
  test('four ids, each a command of agw audio voices with the documented positionals', () => {
    expect(workflows.map((w) => w.workflow.id)).toEqual([
      'audio.voices.list',
      'audio.voices.add',
      'audio.voices.name',
      'audio.voices.forget',
    ])
    expect(byId('audio.voices.add').cli).toEqual({ positional: ['name'], mutating: true, defaultFormat: 'json' })
    expect(byId('audio.voices.name').cli).toEqual({
      positional: ['meeting', 'speaker', 'name'],
      mutating: true,
      defaultFormat: 'json',
    })
    expect(byId('audio.voices.forget').cli).toEqual({ positional: ['name'], mutating: true, defaultFormat: 'json' })
    expect(byId('audio.voices.list').cli).toBeUndefined()
  })

  test('the inputs refuse a relative path and an out-of-range length; len defaults to 12', () => {
    const add = byId('audio.voices.add').workflow.input
    expect(add.safeParse({ name: 'A', from: 'rel.wav', at: 0 }).success).toBe(false)
    expect(add.safeParse({ name: 'A', from: '/x.wav', at: 0, len: 31 }).success).toBe(false)
    expect(add.safeParse({ name: 'A', from: '/x.wav', at: 0, len: 0 }).success).toBe(false)
    expect(add.parse({ name: 'A', from: '/x.wav', at: 0 })).toMatchObject({ len: 12 })
    expect(
      byId('audio.voices.name').workflow.input.safeParse({ meeting: 'm.json', speaker: 's', name: 'A' }).success,
    ).toBe(false)
  })

  test('the module refuses to build without stateDir', () => {
    expect(() => module.create({} as never, { peers: [], suites: [] } as never)).toThrow('stateDir')
  })
})

describe.skipIf(!hasFfmpeg)('on a temp dir', () => {
  let tone: string
  beforeAll(async () => {
    tone = join(dir, 'tone.wav')
    await Bun.write(tone, await toneFile(30))
  })

  test('add, list, forget; the library is private and the output carries no path or byte', async () => {
    const added = await run('audio.voices.add', { name: 'Throwaway', from: tone, at: 0 })
    expect(added).toEqual({ name: 'Throwaway', clips: 1 })
    const voices = join(stateDir, 'voices')
    expect((statSync(voices).mode & 0o777).toString(8)).toBe('700')
    const listed = await run('audio.voices.list', {})
    expect(listed).toEqual({ people: [{ name: 'Throwaway', clips: 1, seconds: 12, matches: 0, lastMatch: null }] })
    expect(JSON.stringify(listed)).not.toContain(stateDir)
    expect(await run('audio.voices.forget', { name: 'throwaway' })).toEqual({ name: 'throwaway', removed: true })
    expect(existsSync(join(voices, 'throwaway'))).toBe(false)
    expect(readdirSync(voices)).toEqual(['index.json'])
    expect((await caught(run('audio.voices.forget', { name: 'Throwaway' }))).message).toContain('Throwaway')
  })

  test('add fails on a clip past the end of the file, and stores nothing', async () => {
    await caught(run('audio.voices.add', { name: 'Late', from: tone, at: 200 }))
    expect(await run('audio.voices.list', {})).toEqual({ people: [] })
  })

  test('name cuts min(20, run length) s from the start of the longest clean run of the speaker', async () => {
    const meeting = join(dir, 'meeting.json')
    await Bun.write(
      meeting,
      JSON.stringify({
        other: 'ignored',
        appTrack: {
          path: tone,
          segments: [
            { speaker: 'speaker_1', start: 2, end: 6 },
            { speaker: 'speaker_2', start: 6.5, end: 8 },
            { speaker: 'speaker_1', start: 10, end: 15 },
            { speaker: 'speaker_1', start: 15.2, end: 21.5 },
          ],
        },
      }),
    )
    expect(await run('audio.voices.name', { meeting, speaker: 'speaker_1', name: 'Mila' })).toEqual({
      name: 'Mila',
      clips: 1,
      from: { speaker: 'speaker_1', start: 10, seconds: 11.5 },
    })
    const error = await caught(run('audio.voices.name', { meeting, speaker: 'speaker_2', name: 'Noah' }))
    expect(error.message).toBe('no clean run of at least 10 s for "speaker_2"')
    expect(error.message).not.toContain(tone)
  })

  test('name on a 25 s clean run cuts 20 s', async () => {
    const meeting = join(dir, 'long-meeting.json')
    await Bun.write(
      meeting,
      JSON.stringify({ appTrack: { path: tone, segments: [{ speaker: 'speaker_4', start: 0, end: 25 }] } }),
    )
    expect(await run('audio.voices.name', { meeting, speaker: 'speaker_4', name: 'Long' })).toMatchObject({
      name: 'Long',
      from: { speaker: 'speaker_4', start: 0, seconds: 20 },
    })
    expect(await run('audio.voices.list', {})).toMatchObject({
      people: expect.arrayContaining([expect.objectContaining({ name: 'Long', seconds: 20 })]),
    })
  })
})
