import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Glob } from 'bun'

// Where Effect may live (.claude/rules/effect.md), and the proof that its lint refuses a floating Effect.

const REPO = join(import.meta.dir, '../../..')
const HOME_OF_EFFECT = 'packages/audio/src/run/'
/** The one file that may import the OpenTelemetry bridge, which is tagged unstable. */
const HOME_OF_BRIDGE = `${HOME_OF_EFFECT}telemetry.ts`
const FIXTURES = 'packages/audio/test/fixtures/effect/'
/** This file spells out the imports it refuses. */
const SELF = 'packages/audio/test/effect-boundary.test.ts'
/** The agents' tool plugins declare their inputs as Effect schemas (OpenCode's contract); this test decodes them. */
const PLUGIN_TEST = 'packages/host/test/agent-plugins.test.ts'

/** The specifier of every import, re-export, dynamic import and require of `effect` or `@effect/*`, types included. */
const EFFECT_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]((?:@effect\/|effect(?=['"/]))[^'"]*)['"]/g
const BRIDGE_IMPORT =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"](@effect\/opentelemetry[^'"]*|basalt-server\/effect\/tracing)['"]/g

export function violations(path: string, source: string): string[] {
  const bridge =
    path === HOME_OF_BRIDGE || !path.startsWith(HOME_OF_EFFECT)
      ? []
      : [...source.matchAll(BRIDGE_IMPORT)].map(
          ([, specifier = '']) => `${path}: ${specifier} (the bridge lives in ${HOME_OF_BRIDGE} only)`,
        )
  const effect = [...source.matchAll(EFFECT_IMPORT)].flatMap(([, specifier = '']) => {
    if (specifier.startsWith('effect/unstable'))
      return [`${path}: ${specifier} (effect/unstable is refused everywhere)`]
    return path.startsWith(HOME_OF_EFFECT) ? [] : [`${path}: ${specifier} (Effect lives in ${HOME_OF_EFFECT} only)`]
  })
  // `basalt-server/effect/tracing` is no Effect specifier: outside src/run it needs its own refusal.
  const entry = path.startsWith(HOME_OF_EFFECT) ? [] : [...source.matchAll(/['"](basalt-server\/effect[^'"]*)['"]/g)]
  return [
    ...bridge,
    ...effect,
    ...entry.map(([, specifier = '']) => `${path}: ${specifier} (Effect lives in ${HOME_OF_EFFECT} only)`),
  ]
}

const sources = [...new Glob('packages/*/{src,test}/**/*.{ts,tsx,js,mjs}').scanSync({ cwd: REPO })].filter(
  (path) => path !== SELF && path !== PLUGIN_TEST && !path.startsWith(FIXTURES) && !path.includes('node_modules/'),
)

describe('the Effect boundary', () => {
  test('no source imports effect outside packages/audio/src/run, or effect/unstable anywhere', async () => {
    expect(sources).toContain(`${HOME_OF_EFFECT}errors.ts`)
    const found = await Promise.all(sources.map(async (p) => violations(p, await Bun.file(join(REPO, p)).text())))
    expect(found.flat()).toEqual([])
  })

  test('an effect import in speech/ is refused, however it is written', () => {
    const speech = 'packages/audio/src/speech/replicate.ts'
    for (const line of [
      "import { Effect } from 'effect'",
      'import type { Effect } from "effect/Effect"',
      "export { Schedule } from 'effect'",
      "const { Effect } = await import('effect')",
      "import '@effect/opentelemetry'",
      "const effect = require('effect')",
    ]) {
      expect(violations(speech, line)).toHaveLength(1)
    }
    expect(violations(speech, "import { x } from './effects.ts'\nimport y from 'effective'")).toEqual([])
  })

  test('the bridge is refused anywhere but src/run/telemetry.ts', () => {
    for (const line of [
      "import * as OtelTracer from '@effect/opentelemetry/OtelTracer'",
      "import { providerTracingLayer } from 'basalt-server/effect/tracing'",
    ]) {
      expect(violations(`${HOME_OF_EFFECT}telemetry.ts`, line)).toEqual([])
      expect(violations(`${HOME_OF_EFFECT}ffmpeg.ts`, line)).toHaveLength(1)
      expect(violations('packages/audio/src/speech/replicate.ts', line)).toHaveLength(1)
    }
  })

  test('effect/unstable is refused inside src/run too', () => {
    const run = `${HOME_OF_EFFECT}poll.ts`
    expect(violations(run, "import { Effect } from 'effect'")).toEqual([])
    expect(violations(run, "import { HttpClient } from 'effect/unstable/http'")).toHaveLength(1)
  })
})

describe('the Effect lint (make static)', () => {
  const lint = (target: string) =>
    Bun.spawnSync(
      [
        'bunx',
        '--no-install',
        'effect-tsgo',
        'oxlint',
        '--type-aware',
        '-c',
        '.oxlintrc.effect.json',
        '--deny-warnings',
        target,
      ],
      { cwd: REPO, stdout: 'pipe', stderr: 'pipe' },
    )

  test('passes src/run and refuses a floating Effect, awaited or not', () => {
    expect(lint(HOME_OF_EFFECT).exitCode).toBe(0)
    const refused = lint(FIXTURES)
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stdout.toString().match(/floating-effect/g)).toHaveLength(2)
  }, 60_000)
})
