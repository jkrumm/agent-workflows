import { expect, spyOn, test } from 'bun:test'
import { log, setProduceLogger } from './log.ts'

test('info writes its line to stderr and never reaches the sink', () => {
  const sunk: string[] = []
  setProduceLogger({ warn: (message) => sunk.push(message), error: (message) => sunk.push(message) })
  const stderr = spyOn(console, 'error').mockImplementation(() => {})
  try {
    log.info('unit found', { key: 'k' })
    expect(stderr.mock.calls).toEqual([
      [JSON.stringify({ level: 'info', scope: 'podcast.produce', message: 'unit found', key: 'k' })],
    ])
    expect(sunk).toEqual([])
    log.warn('fallback')
    expect(sunk).toEqual(['fallback'])
  } finally {
    stderr.mockRestore()
  }
})
