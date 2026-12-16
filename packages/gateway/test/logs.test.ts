import { describe, expect, test } from 'bun:test'
import { ROOT_CONTEXT, SeverityNumber, trace } from '@opentelemetry/api'
import type { LogRecordExporter, ReadableLogRecord } from '@opentelemetry/sdk-logs'
import type { Logger } from '../src/log.ts'
import { createLogShipper } from '../src/logs.ts'

const collector = (): LogRecordExporter & { records: ReadableLogRecord[] } => {
  const records: ReadableLogRecord[] = []
  return {
    records,
    export: (logs, done) => {
      records.push(...logs)
      done({ code: 0 })
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  }
}

const sink = (): Logger & { lines: string[] } => {
  const lines: string[] = []
  return {
    lines,
    info: (message) => void lines.push(`info ${message}`),
    warn: (message) => void lines.push(`warn ${message}`),
    error: (message) => void lines.push(`error ${message}`),
  }
}

describe('createLogShipper', () => {
  test('warn and error ship with the gateway resource; info stays on stderr only', async () => {
    const exporter = collector()
    const shipper = createLogShipper({ env: {}, version: 'abc123', exporter, scheduledDelayMillis: 1 })
    const base = sink()
    const logger = shipper.wrap(base)
    logger.info('listening', { port: 7794 })
    logger.warn('telemetry: span export failed', { spans: 3 })
    logger.error('ledger write failed; the row is lost', { requestId: 'r1' })
    await shipper.shutdown()
    expect(base.lines).toEqual([
      'info listening',
      'warn telemetry: span export failed',
      'error ledger write failed; the row is lost',
    ])
    const records = exporter.records
    expect(records.map((r) => r.body)).toEqual([
      'telemetry: span export failed',
      'ledger write failed; the row is lost',
    ])
    expect(records.map((r) => r.severityNumber)).toEqual([SeverityNumber.WARN, SeverityNumber.ERROR])
    expect(records[0]?.attributes).toEqual({ spans: 3 })
    expect(records[0]?.resource.attributes).toMatchObject({
      'service.name': 'agw-gateway',
      'service.version': 'abc123',
      'service.namespace': 'agw',
      'deployment.environment.name': 'prod',
    })
  })

  test('a record logged with a span context links to that trace', async () => {
    const exporter = collector()
    const shipper = createLogShipper({ env: {}, version: 'v', exporter, scheduledDelayMillis: 1 })
    const spanContext = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: 1 }
    const context = trace.setSpanContext(ROOT_CONTEXT, spanContext)
    const logger = shipper.wrap(sink())
    logger.warn('pool refused', { pool: 'a' }, context)
    logger.error('no request', {})
    await shipper.shutdown()
    expect(exporter.records[0]?.spanContext).toMatchObject(spanContext)
    expect(exporter.records[1]?.spanContext).toBeUndefined()
  })

  test('a run no deploy started is dev, and the machine is host.name', async () => {
    const exporter = collector()
    const shipper = createLogShipper({ env: {}, version: 'dev', machine: 'mini', exporter, scheduledDelayMillis: 1 })
    shipper.wrap(sink()).warn('dev run')
    await shipper.shutdown()
    expect(exporter.records[0]?.resource.attributes).toMatchObject({
      'deployment.environment.name': 'dev',
      'host.name': 'mini',
    })
  })

  test('a secret that slips into a field or a message is redacted before it ships', async () => {
    const exporter = collector()
    const shipper = createLogShipper({ env: {}, version: 'v', exporter, scheduledDelayMillis: 1 })
    shipper.wrap(sink()).error('call failed: Bearer abcdefghijklmnop0123', {
      error: new Error('connect postgres://usage:hunter2pass@127.0.0.1/db failed with sk-ant-abcdefghijklmnop0123'),
    })
    await shipper.shutdown()
    const shipped = JSON.stringify(exporter.records.map((r) => [r.body, r.attributes]))
    for (const secret of ['abcdefghijklmnop0123', 'hunter2pass']) expect(shipped).not.toContain(secret)
  })

  test('without an OTLP endpoint the base logger comes back untouched', () => {
    const base = sink()
    expect(createLogShipper({ env: {}, version: 'dev' }).wrap(base)).toBe(base)
  })
})
