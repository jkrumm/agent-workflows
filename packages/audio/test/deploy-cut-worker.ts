// One process of deploy-cut.test.ts: a runtime with one durable step that runs ffmpeg, under the host's signal policy.
import { installLifecycle } from '@agent-workflows/host'
import { defineWorkflow, Runtime } from '@agent-workflows/runtime'
import { testPgUrl } from '@agent-workflows/testing/pg'
import { z } from 'zod'
import { ffmpegMedia } from '../src/index.ts'

/** What a shutdown does before it closes the runtime (the listener stops, door requests finish). */
const BEFORE_CLOSE_MS = 500

const media = ffmpegMedia({ mp3BitrateKbps: 64, opusBitrateKbps: 32 })
const workflow = defineWorkflow({
  id: 'deploy-cut',
  version: '1',
  input: z.object({}),
  output: z.object({ bytes: z.number() }),
  run: async (ctx) => ({
    bytes: await ctx.step('mic', async ({ signal }) => {
      const audio = await media.compressForStt(new Uint8Array(64), { bitrateKbps: 32, signal })
      return audio.byteLength
    }),
  }),
})

const runtime = new Runtime({
  logger: { warn: console.warn, error: console.error },
  connectionString: testPgUrl(),
  schema: process.env.CUT_SCHEMA ?? '',
  workflows: [workflow],
  recoveryIntervalMs: 100,
})
installLifecycle({
  shutdown: async () => {
    await Bun.sleep(BEFORE_CLOSE_MS)
    await runtime.close()
  },
  log: (message, meta) => console.error(message, meta ?? ''),
})
await runtime.open()
if (process.env.CUT_START) await runtime.start(workflow, {}, { purpose: 'build' })
