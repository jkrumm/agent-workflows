import type { ServerHandle } from './image-door/index.ts'

/** What a process route answers once it handed the connection to the process's `websocket` handler: no response follows. */
export const UPGRADED = Symbol('upgraded')
export type Upgraded = typeof UPGRADED

/** The part of Bun's server a route needs to take a WebSocket: `ServerHandle` and the upgrade itself. */
export interface ProcessServer extends ServerHandle {
  /** True once the connection was upgraded; `data` is what the `websocket` handler finds as `ws.data`. */
  upgrade(request: Request, options: { data: unknown }): boolean
}
