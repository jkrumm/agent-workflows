import { chmod, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { pcmToWav } from '../media/audio.ts'
import { stripWavHeader } from '../speech/gemini.ts'
import { writeAtomic } from '../workflows/podcast-produce/files.ts'

// The voice library: per-person reference clips for the meeting flow's speaker naming. Private by construction: the
// folder is mode 0700 and every file 0600, below the audio process's state dir, which no repo, vault, log or run
// record ever sees. Nothing here returns a clip's path; `selectReferences` is the only door the bytes leave by, and it
// hands them to the one caller that sends them to the transcription model.

const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/
/** The labels of unknown voices in a transcript: never a person's name. */
export const UNKNOWN_LABEL_RE = /^speaker[_-]?[0-9]+$/i
const MAX_CLIPS = 5
/** The newest clips a person's reference joins. */
const REFERENCE_CLIPS = 3
/** Voxtral's documented reference length, 3 to 15 s per clip: a person's reference is cut at this. */
const REFERENCE_MAX_SEC = 15
const SAMPLE_RATE = 16_000
const PCM_BYTES_PER_SEC = SAMPLE_RATE * 2
/** The header of a canonical WAV, as `pcmToWav` writes it. */
const WAV_HEADER_BYTES = 44
const RECENT_DAYS = 30
const DAY_MS = 86_400_000

const PersonSchema = z.object({
  clips: z.array(z.string().regex(/^clip-[0-9]+\.wav$/)),
  addedAt: z.string(),
  matches: z.number().int().nonnegative(),
  lastMatch: z.string().nullable(),
  recent: z.array(z.string()),
})
const IndexSchema = z.object({ version: z.literal(1), people: z.record(z.string(), PersonSchema) })
type Index = z.infer<typeof IndexSchema>
type Person = z.infer<typeof PersonSchema>

type VoiceSummary = {
  name: string
  clips: number
  /** The total of the person's stored clips, in seconds. */
  seconds: number
  matches: number
  lastMatch: string | null
}

interface VoiceReference {
  name: string
  wav: Uint8Array
}

/** Which clips `selectReferences` picks: the cap, the clock, and the people to include or leave out. */
export interface ReferenceQuery {
  /** Up to this many people, the ones heard most in the last 30 days first. Default 8. */
  max?: number
  now?: Date
  /** Only these enrolled people, names compared ignoring case; absent: everyone enrolled. */
  people?: readonly string[]
  /** Never these people, with or without `people`. */
  exclude?: readonly string[]
}

export interface VoiceLibrary {
  list(): Promise<VoiceSummary[]>
  /** Stores `wav` as the person's newest clip (the oldest goes when a sixth comes); the person's clip count after. */
  addClip(name: string, wav: Uint8Array, at?: Date): Promise<{ name: string; clips: number }>
  /** Removes the person: their folder and their index entry. An unknown name is an error. */
  forget(name: string): Promise<void>
  /** The reference of each person the query picks, at most `max`, the ones heard most in the last 30 days first. */
  selectReferences(query?: ReferenceQuery): Promise<VoiceReference[]>
  /** Counts a match for each name (unknown names are skipped). */
  recordMatches(names: readonly string[], at: Date): Promise<void>
}

/** Throws unless `name` may be a person's name: the shape, and not the label of an unknown voice. */
function assertVoiceName(name: string): void {
  if (!NAME_RE.test(name)) throw new Error('a voice name is a letter, then up to 39 letters, digits, "_" or "-"')
  if (UNKNOWN_LABEL_RE.test(name))
    throw new Error('a voice name must not look like an unknown speaker label (speaker_3)')
}

export const folderOf = (name: string) => name.toLowerCase()
const emptyIndex = (): Index => ({ version: 1, people: {} })

/** The key of `name` in the index, compared ignoring case. */
function keyOf(index: Index, name: string): string | undefined {
  const folder = folderOf(name)
  return Object.keys(index.people).find((key) => folderOf(key) === folder)
}

/** A person never matched ranks below everyone ever matched. */
const lastMatchMs = (person: Person): number => (person.lastMatch === null ? -Infinity : Date.parse(person.lastMatch))

/** The samples of a stored clip: a canonical WAV's data, or the bytes as they are when they carry no WAV header. */
const pcmOf = (wav: Uint8Array): Uint8Array => stripWavHeader(wav)

/** The person's newest clips, newest first, joined into one WAV of at most `REFERENCE_MAX_SEC`: one audio per name. */
async function referenceOf(folder: string, clips: readonly string[]): Promise<Uint8Array> {
  const cap = REFERENCE_MAX_SEC * PCM_BYTES_PER_SEC
  const parts: Uint8Array[] = []
  let total = 0
  for (const clip of clips.slice(-REFERENCE_CLIPS).reverse()) {
    if (total >= cap) break
    const pcm = pcmOf(new Uint8Array(await readFile(join(folder, clip))))
    const part = pcm.subarray(0, cap - total)
    parts.push(part)
    total += part.byteLength
  }
  const joined = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    joined.set(part, at)
    at += part.byteLength
  }
  return new Uint8Array(pcmToWav(joined, SAMPLE_RATE))
}

/** A stored clip's seconds, from its size alone: `list` runs at every meeting, so it reads no clip's samples. */
async function secondsOf(folder: string, clips: readonly string[]): Promise<number> {
  let bytes = 0
  for (const clip of clips) bytes += await sampleBytesOf(join(folder, clip))
  return Math.round((bytes / PCM_BYTES_PER_SEC) * 10) / 10
}

/** The sample bytes of a clip file on disk; a clip already gone counts for nothing, as `selectReferences` would fail on it. */
async function sampleBytesOf(path: string): Promise<number> {
  try {
    return Math.max(0, (await stat(path)).size - WAV_HEADER_BYTES)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

const recentOf = (person: Person, now: Date): string[] => {
  const since = now.getTime() - RECENT_DAYS * DAY_MS
  return person.recent.filter((at) => Date.parse(at) >= since)
}

const shared = new Map<string, VoiceLibrary>()

/**
 * The library below `stateDir`: one instance per directory, so the voices workflows and the meeting workflow, which
 * both change the index, queue their writes behind the same lock.
 */
export function createVoiceLibrary(stateDir: string): VoiceLibrary {
  const root = join(stateDir, 'voices')
  const existing = shared.get(root)
  if (existing) return existing
  const library = buildVoiceLibrary(root)
  shared.set(root, library)
  return library
}

function buildVoiceLibrary(root: string): VoiceLibrary {
  const indexPath = join(root, 'index.json')
  // One writer at a time: every method that changes the index reads it, edits it and writes it inside the queue.
  let queue: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work)
    queue = run.catch(() => {})
    return run
  }

  async function ensureRoot(): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    await chmod(root, 0o700)
  }

  async function readIndex(): Promise<Index> {
    let text: string
    try {
      text = await readFile(indexPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyIndex()
      throw error
    }
    const parsed = IndexSchema.safeParse(JSON.parse(text))
    if (!parsed.success) throw new Error('the voice index is not a version 1 index')
    return parsed.data
  }

  const writeIndex = (index: Index) => writeAtomic(indexPath, `${JSON.stringify(index, null, 2)}\n`)

  return {
    list: () =>
      exclusive(async () => {
        const index = await readIndex()
        const summaries = await Promise.all(
          Object.entries(index.people).map(async ([name, p]): Promise<VoiceSummary> => ({
            name,
            clips: p.clips.length,
            seconds: await secondsOf(join(root, folderOf(name)), p.clips),
            matches: p.matches,
            lastMatch: p.lastMatch,
          })),
        )
        return summaries.sort((a, b) => folderOf(a.name).localeCompare(folderOf(b.name)))
      }),

    addClip: (name, wav, at = new Date()) =>
      exclusive(async () => {
        assertVoiceName(name)
        await ensureRoot()
        const index = await readIndex()
        const key = keyOf(index, name) ?? name
        const folder = join(root, folderOf(key))
        await mkdir(folder, { recursive: true, mode: 0o700 })
        await chmod(folder, 0o700)
        const person: Person = index.people[key] ?? {
          clips: [],
          addedAt: at.toISOString(),
          matches: 0,
          lastMatch: null,
          recent: [],
        }
        // A step run again after a crash cuts the same audio: a clip already stored is not stored twice.
        for (const stored of person.clips) {
          const bytes = await readFile(join(folder, stored))
          if (Buffer.compare(bytes, wav) === 0) return { name: key, clips: person.clips.length }
        }
        const last = Math.max(0, ...person.clips.map((c) => Number.parseInt(c.slice(5), 10)))
        const clip = `clip-${last + 1}.wav`
        await writeAtomic(join(folder, clip), wav)
        person.clips.push(clip)
        const dropped = person.clips.splice(0, Math.max(0, person.clips.length - MAX_CLIPS))
        index.people[key] = person
        await writeIndex(index)
        for (const old of dropped) await rm(join(folder, old), { force: true })
        return { name: key, clips: person.clips.length }
      }),

    forget: (name) =>
      exclusive(async () => {
        const index = await readIndex()
        const key = keyOf(index, name)
        if (key === undefined) throw new Error(`no voice named "${name}"`)
        delete index.people[key]
        await writeIndex(index)
        await rm(join(root, folderOf(key)), { recursive: true, force: true })
      }),

    selectReferences: (query: ReferenceQuery = {}) =>
      exclusive(async () => {
        const { max = 8, now = new Date(), people, exclude = [] } = query
        const only = people === undefined ? undefined : new Set(people.map(folderOf))
        const barred = new Set(exclude.map(folderOf))
        const index = await readIndex()
        const ranked = Object.entries(index.people)
          .filter(
            ([name, p]) =>
              p.clips.length > 0 && (only === undefined || only.has(folderOf(name))) && !barred.has(folderOf(name)),
          )
          .map(([name, p]) => ({ name, p, heard: recentOf(p, now).length }))
          .sort(
            (a, b) =>
              b.heard - a.heard ||
              lastMatchMs(b.p) - lastMatchMs(a.p) ||
              folderOf(a.name).localeCompare(folderOf(b.name)),
          )
          .slice(0, Math.max(0, max))
        const picked: VoiceReference[] = []
        for (const { name, p } of ranked) {
          picked.push({ name, wav: await referenceOf(join(root, folderOf(name)), p.clips) })
        }
        return picked
      }),

    recordMatches: (names, at) =>
      exclusive(async () => {
        const index = await readIndex()
        let changed = false
        const keys = new Set(names.map((name) => keyOf(index, name)))
        for (const key of keys) {
          const person = key === undefined ? undefined : index.people[key]
          if (!person) continue
          person.matches += 1
          person.lastMatch = at.toISOString()
          person.recent = [...recentOf(person, at), at.toISOString()]
          changed = true
        }
        if (changed) await writeIndex(index)
      }),
  }
}
