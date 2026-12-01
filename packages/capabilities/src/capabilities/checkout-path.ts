import { isAbsolute } from 'node:path'
import { z } from 'zod'

// A directory a factory request names for a shell agent to work in. The path goes into a prompt outside every fence,
// so it is held to plain path characters (software-factory's `CheckoutPath`): no prose rides on it. The OpenCode host
// holds it further when it grants it (no `..`, never `/`).
export const checkoutPath = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[A-Za-z0-9._@+/-]+$/, 'a plain path')
  .refine(isAbsolute, 'must be an absolute path')
