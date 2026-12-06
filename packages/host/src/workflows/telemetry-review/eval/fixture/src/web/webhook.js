import { logger } from '../log.js'

export function handlePayment(event) {
  if (!event.signature) {
    logger.error(`payment webhook rejected: ${event.note}`)
    return { status: 400 }
  }
  return { status: 200 }
}
