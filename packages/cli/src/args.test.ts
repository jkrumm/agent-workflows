import { tempDir } from '@agent-workflows/testing/tmp'
import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { coerce, helpText, parseArgs } from './args.ts'
import { type Command, type Field, nextWords, resolveCommand } from './spec.ts'

const dir = tempDir('agw-cli-args-')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const arm = { name: 'arm', flag: 'arm', required: false, schema: { type: 'object' } } as unknown as Field

describe('a JSON flag', () => {
  test('takes inline JSON', () => {
    expect(coerce(arm, '{"params":{"finders":3}}')).toEqual({ params: { finders: 3 } })
  })

  test("takes a JSON file's path and sends its content, never the path", () => {
    const path = join(dir, 'arm.json')
    const content = { routes: { check: { effort: 'low' } }, params: { finders: 5 } }
    writeFileSync(path, JSON.stringify(content))
    expect(coerce(arm, path)).toEqual(content)
  })

  test('a leading @ names the file, the curl form', () => {
    const path = join(dir, 'at.json')
    writeFileSync(path, '{"project":"app"}')
    expect(coerce(arm, `@${path}`)).toEqual({ project: 'app' })
  })

  test('a file that is not JSON names the flag and the file', () => {
    const path = join(dir, 'broken.json')
    writeFileSync(path, '{nope')
    expect(() => coerce(arm, path)).toThrow(`--arm: ${path} is not a JSON file`)
  })

  test('neither JSON nor a file is a usage error', () => {
    expect(() => coerce(arm, join(dir, 'missing.json'))).toThrow('--arm must be JSON or a JSON file')
  })
})

describe('a cwd flag', () => {
  const cwd = { name: 'cwd', flag: 'cwd', required: true, schema: { type: 'string' } } as unknown as Field

  test('a relative path is resolved against the caller, an absolute one is kept', () => {
    expect(coerce(cwd, '.')).toBe(process.cwd())
    expect(coerce(cwd, 'sub/dir')).toBe(join(process.cwd(), 'sub/dir'))
    expect(coerce(cwd, dir)).toBe(dir)
  })
})

describe('a command with commands below it', () => {
  const command = (words: string[], positional: string[] = []): Command =>
    ({
      words,
      method: 'post',
      path: `/${words.join('/')}`,
      summary: '',
      description: '',
      x: { command: words, positional, mutating: false, defaultFormat: 'json', kind: 'workflow' },
      fields: positional.map((name) => ({ name, flag: name, in: 'body', schema: { type: 'string' }, required: false })),
      hasBody: true,
      output: undefined,
    }) satisfies Command
  const review = command(['review'])
  const prepare = command(['review', 'prepare'])
  const commands = [review, prepare]

  test('resolveCommand picks the longest match and leaves flags as the rest', () => {
    expect(resolveCommand(commands, ['review', '--scope', 'head'])?.command).toBe(review)
    expect(resolveCommand(commands, ['review', 'prepare', '--x'])?.command).toBe(prepare)
    expect(resolveCommand(commands, ['review', 'prepare', '--x'])?.rest).toEqual(['--x'])
  })

  test('nextWords lists the word below a complete command', () => {
    expect(nextWords(commands, ['review', 'nope'])).toEqual({ prefix: ['review'], options: ['prepare'] })
  })

  test('the shorter command still rejects a stray bare word', () => {
    expect(() => parseArgs(review, ['stray'])).toThrow("unexpected argument 'stray'")
  })

  test('help lists the subcommands', () => {
    expect(helpText(review, commands)).toContain('subcommands: prepare')
    expect(helpText(prepare, commands)).not.toContain('subcommands')
  })
})

describe('a flag that is a list of strings', () => {
  const runs = {
    name: 'contextRuns',
    flag: 'context-runs',
    in: 'body',
    schema: { type: 'array', items: { type: 'string' } },
    required: false,
  } as unknown as Field

  test('takes comma-separated values, trimmed, empties dropped', () => {
    expect(coerce(runs, 'a,b')).toEqual(['a', 'b'])
    expect(coerce(runs, ' a , ,b,')).toEqual(['a', 'b'])
  })

  test('still takes a JSON array', () => {
    expect(coerce(runs, '["a","b"]')).toEqual(['a', 'b'])
  })

  test('refuses a value that looks like JSON but is not an array, and an empty value', () => {
    expect(() => coerce(runs, '["a","b"')).toThrow('must be a JSON array, comma-separated values, or @file')
    expect(() => coerce(runs, '{"a":1}')).toThrow('must be a JSON array')
    expect(() => coerce(runs, ' , ')).toThrow('must be a JSON array')
  })

  test('a single plain value is a one-item list, numbers included', () => {
    expect(coerce(runs, 'run_1')).toEqual(['run_1'])
    expect(coerce(runs, '42')).toEqual(['42'])
  })

  test("takes @file's JSON; a missing @file names both forms", () => {
    const path = join(dir, 'runs.json')
    writeFileSync(path, '["a","b"]')
    expect(coerce(runs, `@${path}`)).toEqual(['a', 'b'])
    expect(() => coerce(runs, '@missing.json')).toThrow('must be a JSON array, comma-separated values, or @file')
  })
})

describe('a positional that is a list of strings', () => {
  const sheet = {
    words: ['image-sheet'],
    method: 'post',
    path: '/image-sheet',
    summary: '',
    description: '',
    x: { command: ['image-sheet'], positional: ['files'], mutating: false, defaultFormat: 'json', kind: 'workflow' },
    fields: [
      {
        name: 'files',
        flag: 'files',
        in: 'body',
        schema: { type: 'array', items: { type: 'string' } },
        required: true,
      },
      { name: 'cols', flag: 'cols', in: 'body', schema: { type: 'integer' }, required: false },
    ],
    hasBody: true,
    output: undefined,
  } satisfies Command

  test('takes every argument, around the flags', () => {
    expect(parseArgs(sheet, ['/a.png', '--cols', '3', '/b.svg', '/c.webp']).values).toEqual({
      files: ['/a.png', '/b.svg', '/c.webp'],
      cols: 3,
    })
    expect(parseArgs(sheet, ['/a.png']).values).toEqual({ files: ['/a.png'] })
  })

  test('none leaves the field unset, for the required check to name', () => {
    expect(parseArgs(sheet, ['--cols', '2']).values).toEqual({ cols: 2 })
  })

  test('usage and help show it as a list', () => {
    expect(helpText(sheet)).toContain('usage: agw image-sheet <files>... [--cols <integer>]')
    expect(helpText(sheet)).toMatch(/<files>\.\.\.\s+string list, required/)
  })

  test('a repeated list flag adds to the earlier values, in every form; a scalar flag keeps the last', () => {
    const images = {
      ...sheet,
      fields: [{ ...sheet.fields[0], name: 'images', flag: 'images' }, sheet.fields[1]],
      x: { ...sheet.x, positional: [] },
    } as unknown as Command
    const argv = ['--images', 'a', '--images=b,c', '--images', '["d,e"]', '--cols', '1', '--cols', '2']
    expect(parseArgs(images, argv).values).toEqual({ images: ['a', 'b', 'c', 'd,e'], cols: 2 })
  })

  test('a single-valued positional still refuses a second argument', () => {
    const one = { ...sheet, fields: [{ ...sheet.fields[0], schema: { type: 'string' } }] } as unknown as Command
    expect(() => parseArgs(one, ['/a.png', '/b.png'])).toThrow("unexpected argument '/b.png'")
  })
})
