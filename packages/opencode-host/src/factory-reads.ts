// The one way a reading agent's shell reaches the factory (README §Shell sandbox): a sandbox cannot tell a read from a
// write, and an agent that reads secrets could get a token that writes. So its profile opens this port only, which passes
// on a GET or HEAD that carries the read-only token and nothing else.

export type FactoryReads = { port: number; stop(): void }

export function startFactoryReads(options: { upstream: string; token: string; port: number }): FactoryReads {
  const upstream = new URL(options.upstream)
  const bearer = `Bearer ${options.token}`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    // A follow verb holds its request open with nothing to send.
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('agw sandbox: the factory is read-only from here', { status: 405 })
      }
      if (request.headers.get('authorization') !== bearer) {
        return new Response('agw sandbox: only the read-only token passes', { status: 401 })
      }
      const { pathname, search } = new URL(request.url)
      const target = new URL(upstream)
      target.pathname = pathname
      target.search = search
      const headers = new Headers(request.headers)
      headers.delete('host')
      try {
        return await fetch(target, { method: request.method, headers, redirect: 'manual', decompress: false })
      } catch {
        return new Response('agw sandbox: the factory does not answer', { status: 502 })
      }
    },
  })
  return { port: server.port as number, stop: () => void server.stop(true) }
}
