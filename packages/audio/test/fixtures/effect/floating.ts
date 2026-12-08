import { Effect } from 'effect'

// The failure the Effect lint exists for: an Effect that is built and never run. tsc accepts both lines.
// effect-boundary.test.ts requires the lint to refuse this file; it is the one place outside src/run that imports effect.
export async function floating(): Promise<void> {
  Effect.log('built, never run')
  await Effect.log('awaited, never run')
}
