import type { HostRegistry } from '../../host/src/workflows/index.ts'

/** The in-process `call` of one registered capability, typed by its declared zod input and output. */
export type CallOf<Id extends string> = Pick<Extract<HostRegistry['capabilities'][number], { id: Id }>, 'call'>
