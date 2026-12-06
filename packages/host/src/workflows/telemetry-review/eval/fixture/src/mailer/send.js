import { acquire, discard } from './pool.js'

// One message per connection: the connection is closed, not returned to the pool, after each send.
export async function send(connect, message) {
  const connection = await acquire(connect)
  try {
    await connection.send(message)
  } finally {
    await connection.close()
    discard()
  }
}
