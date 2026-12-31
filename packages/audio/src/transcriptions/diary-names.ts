import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AudioLog } from '../scope.ts'

/** How long a read of the vault is reused. */
const MAX_AGE_MS = 60 * 60 * 1000

/** A person file titled only with a role (`Mama`) is no name the model could misspell. */
const ROLES = new Set(
  'mama mami mutter mutti papa papi vater vati oma omi opa opi onkel tante bruder schwester stiefmutter stiefvater stiefbruder stiefschwester'.split(
    ' ',
  ),
)

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/

/** The frontmatter's lines, unparsed: only scalars and the `people` link list are read. */
const frontmatterOf = (text: string): string => FRONTMATTER.exec(text)?.[1] ?? ''

const scalar = (frontmatter: string, key: string): string =>
  new RegExp(`^${key}:[ \\t]*(.*)$`, 'm')
    .exec(frontmatter)?.[1]
    ?.trim()
    .replace(/^(["'])(.*)\1$/, '$2') ?? ''

/** The note names linked under `people:`, without folder, heading or alias. */
function peopleOf(frontmatter: string): string[] {
  const block = /^people:(.*(?:\r?\n[ \t]+.*|\r?\n-.*)*)/m.exec(frontmatter)?.[1] ?? ''
  return Array.from(block.matchAll(/\[\[([^\]|#]+)/g), (match) => (match[1] as string).split('/').at(-1)!.trim())
}

/** The error's code (`ENOENT`, `EACCES`): a message would name the file, and paths here hold names. */
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'

/** `<folder>/**.md`; a folder or file that cannot be read adds its error code to `failures` and nothing else. */
async function notes(folder: string, failures: string[]): Promise<Array<{ name: string; frontmatter: string }>> {
  const failed = <T>(fallback: T) => {
    return (error: unknown): T => {
      failures.push(codeOf(error))
      return fallback
    }
  }
  const entries = await readdir(folder, { recursive: true }).catch(failed<string[]>([]))
  return Promise.all(
    entries
      .filter((entry) => entry.endsWith('.md'))
      .map(async (entry) => {
        const text = await readFile(join(folder, entry), 'utf8').catch(failed(''))
        return { name: entry.slice(0, -'.md'.length).split('/').at(-1) as string, frontmatter: frontmatterOf(text) }
      }),
  )
}

export interface DiaryNames {
  names: string[]
  /** One error code per folder or file that could not be read. */
  failures: string[]
}

/**
 * The titles of the vault's person files (`Areas/Personen`), the ones a diary entry (`Areas/Tagebuch`) linked most
 * recently first. A qualifier in parentheses and a title that is only a role are dropped; aliases are not read.
 */
export async function readDiaryNames(brainDir: string): Promise<DiaryNames> {
  const failures: string[] = []
  const [people, diary] = await Promise.all([
    notes(join(brainDir, 'Areas', 'Personen'), failures),
    notes(join(brainDir, 'Areas', 'Tagebuch'), failures),
  ])
  const latest = new Map<string, string>()
  for (const { frontmatter } of diary) {
    const date = scalar(frontmatter, 'date')
    for (const link of peopleOf(frontmatter)) if (date > (latest.get(link) ?? '')) latest.set(link, date)
  }
  const dated = people
    .filter(({ frontmatter }) => scalar(frontmatter, 'type') === 'person')
    .map(({ name, frontmatter }) => {
      const title = scalar(frontmatter, 'title')
      const date = [latest.get(name) ?? '', latest.get(title) ?? ''].sort().at(-1) as string
      return { name: title.replace(/\s*\([^)]*\)\s*$/, '').trim(), date }
    })
    .filter(({ name }) => name && !name.split(/\s+/).every((word) => ROLES.has(word.toLowerCase())))
    .sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name))
  return { names: [...new Set(dated.map(({ name }) => name))], failures }
}

/** `readDiaryNames`, read now and at most once an hour after. A read failure is warned about, never thrown. */
export function diaryNameSource(
  brainDir: string,
  { log, now = Date.now }: { log: Pick<AudioLog, 'warn'>; now?: () => number },
): () => Promise<string[]> {
  const read = async () => {
    const { names, failures } = await readDiaryNames(brainDir)
    if (failures.length > 0)
      log.warn('diary names not fully read', { failures: failures.length, codes: [...new Set(failures)] })
    return names
  }
  let at = now()
  let names = read()
  return () => {
    if (now() - at >= MAX_AGE_MS) {
      at = now()
      names = read()
    }
    return names
  }
}
