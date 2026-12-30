// Drives one page of the shared headless Chrome over CDP, in a browser context of its own: the WebRTC peer of the live
// scripts (`live-probe.ts`, `live-session.ts --webrtc`).
import { $ } from 'bun'

/** A page of the shared headless Chrome, in its own browser context: the WebRTC peer a phone would be. */
export async function browserPage() {
  const devtools = (await $`shared-chrome ensure`.text()).trim()
  const version = (await (await fetch(new URL('/json/version', devtools.replace(/^ws/, 'http')))).json()) as {
    webSocketDebuggerUrl: string
  }
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  type Reply = { id: number; result?: unknown; error?: { message: string } }
  const pending = new Map<number, (message: Reply) => void>()
  let nextId = 0
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Reply
    pending.get(message.id)?.(message)
  }
  const send = <T>(method: string, params: object, sessionId?: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, (message) =>
        message.error ? reject(new Error(message.error.message)) : resolve(message.result as T),
      )
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const { browserContextId } = await send<{ browserContextId: string }>('Target.createBrowserContext', {})
  const target = { url: 'about:blank', browserContextId }
  const { targetId } = await send<{ targetId: string }>('Target.createTarget', target)
  const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
  return {
    async evaluate<T>(expression: string): Promise<T> {
      const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true }
      const { result, exceptionDetails } = await send<{
        result: { value: unknown }
        exceptionDetails?: { text: string; exception?: { description?: string } }
      }>('Runtime.evaluate', params, sessionId)
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value as T
    },
    async close() {
      await send('Target.disposeBrowserContext', { browserContextId })
      socket.close()
    },
  }
}
