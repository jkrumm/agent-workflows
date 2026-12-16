// A drain cut in its own process: Bun writes what it prints for a failed response stream past `process.stderr`, so only
// the parent of a process sees it. Prints what the caller and the ledger got as one JSON line.
import { join } from 'node:path'
import { Ledger } from '../src/ledger.ts'
import { fakeUpstream, harness, jsonBody, pool, sse, sseResponse, tempDir } from './support.ts'

const upstream = fakeUpstream(() => {
  const open = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse([{ type: 'message_start', message: {} }])))
    },
  })
  return new Response(open, { headers: sseResponse('').headers })
})
const dir = tempDir()
const ledgerPath = join(dir.path, 'ledger.sqlite')
const gateway = harness({ anthropic: upstream, iu: upstream, registry: [pool('iu')], drainMs: 50, ledgerPath })
const response = await gateway.call(
  '/anthropic/v1/messages',
  jsonBody({ model: 'claude-haiku-5-5', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
)
const reader = response.body?.getReader()
await reader?.read()
await gateway.close()
const caller = await reader?.read().then(
  () => 'clean',
  () => 'cut',
)
const ledger = new Ledger(ledgerPath)
const ended = ledger.pending(10).records.map((record) => record.row.raw.ended)
ledger.close()
upstream.stop()
dir.remove()
process.stdout.write(`${JSON.stringify({ caller, ended })}\n`)
process.exit(0)
