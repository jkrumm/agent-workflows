import { SMTP_HOST, SMTP_MAX_CONNECTIONS } from '../config.js'

const idle = []
let open = 0

export async function acquire(connect) {
  const ready = idle.pop()
  if (ready) return ready
  if (open >= SMTP_MAX_CONNECTIONS) throw new Error('SMTP 421 too many connections')
  open += 1
  return connect(SMTP_HOST)
}

export function release(connection) {
  idle.push(connection)
}

export function discard() {
  open -= 1
}
