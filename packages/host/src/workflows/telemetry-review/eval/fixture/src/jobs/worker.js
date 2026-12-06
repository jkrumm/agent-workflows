import { logger } from '../log.js'

export async function run(job) {
  try {
    await job.perform()
  } catch (error) {
    logger.error(`job failed: ${error.message}`)
  }
}
