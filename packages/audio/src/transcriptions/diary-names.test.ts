import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diaryNameSource, readDiaryNames } from './diary-names.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** A made-up vault. */
async function vault(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agw-diary-names-'))
  dirs.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

const person = (title: string) => `---\ntype: person\ntitle: ${title}\naliases: ["Spitzname"]\n---\nText\n`
const entry = (date: string, ...links: string[]) =>
  `---\ntype: diary\ndate: ${date}\npeople:\n${links.map((link) => `  - "[[${link}]]"\n`).join('')}people_open:\n  - "[[Fenna]]"\n---\n`

describe('diary names', () => {
  test('titles only, the latest diary link first, without qualifiers, roles or index pages', async () => {
    const root = await vault({
      'Areas/Personen/Fenna.md': person('Fenna'),
      'Areas/Personen/Thees (Hafen).md': person('"Thees (Hafen)"'),
      'Areas/Personen/Jorunn.md': person('Jorunn'),
      'Areas/Personen/Mama.md': person('Mama'),
      'Areas/Personen/Personen.md': '---\ntype: index\ntitle: Personen\n---\n',
      'Areas/Tagebuch/2025/a.md': entry('2025-03-01', 'Jorunn', 'Thees (Hafen)|Thees'),
      'Areas/Tagebuch/2026/b.md': entry('2026-01-01', 'Jorunn', 'Mama'),
    })
    expect(await readDiaryNames(root)).toEqual({ names: ['Jorunn', 'Thees', 'Fenna'], failures: [] })
  })

  test('a missing vault adds no name, fails nothing and warns with the error code only', async () => {
    const warned: unknown[] = []
    const source = diaryNameSource(join(await vault({}), 'absent'), { log: { warn: (...args) => warned.push(args) } })
    expect(await source()).toEqual([])
    expect(warned).toEqual([['diary names not fully read', { failures: 2, codes: ['ENOENT'] }]])
  })

  test('the vault is read at most once an hour', async () => {
    const root = await vault({ 'Areas/Personen/Fenna.md': person('Fenna') })
    let now = 0
    const source = diaryNameSource(root, { log: { warn: () => {} }, now: () => now })
    expect(await source()).toEqual(['Fenna'])
    await writeFile(join(root, 'Areas/Personen/Thees.md'), person('Thees'))
    now = 59 * 60 * 1000
    expect(await source()).toEqual(['Fenna'])
    now = 60 * 60 * 1000
    expect(await source()).toEqual(['Fenna', 'Thees'])
  })
})
