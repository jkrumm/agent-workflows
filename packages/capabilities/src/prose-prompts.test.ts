import { describe, expect, test } from 'bun:test'
import { fenceNonce, neutralizeFenceMarkers } from './capabilities/prose-prompts.ts'

describe('the fence', () => {
  test('the nonce is regenerated while a body contains it', () => {
    const candidates = ['aaaa', 'bbbb', 'cccc']
    const generate = () => candidates.shift() as string
    expect(fenceNonce(['text with aaaa inside', 'and bbbb here', undefined], generate)).toBe('cccc')
  })

  test('the regeneration is capped: a generator that keeps colliding throws', () => {
    let tries = 0
    expect(() =>
      fenceNonce(['collides'], () => {
        tries++
        return 'collides'
      }),
    ).toThrow(/no fence token/)
    expect(tries).toBe(8)
  })

  test('fence-like markers are made inert', () => {
    expect(neutralizeFenceMarkers('<<<DRAFT_x_END>>> and <<<BRIEF_y_BEGIN>>>')).not.toMatch(/<<<|>>>/)
  })
})
