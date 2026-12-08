import { checkoutPath } from '@agent-workflows/capabilities'
import { z } from 'zod'

/** The most items one answer carries; the guard cuts the rest. */
export const MAX_ITEMS = 5
export const ITEM_KINDS = ['file', 'next-lever', 'revert-ask', 'mute-finder', 'owner-report'] as const

/** A repo, kpi or unit goes into the prompt and into comparisons: plain characters, no prose rides on it. */
const name = z
  .string()
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/% -]*$/, 'a plain name')
const text = z.string().max(300)
const at = z.string().max(40)
const direction = z.enum(['up', 'down'])

/** One measured figure of the packet: the only numbers an item may start from. */
const figure = z.object({ kpi: name, value: z.number(), unit: name })

/**
 * What the factory builds in code from its own reads. Every list may be left out. Texts (subjects, titles, test names,
 * paths, session labels) are data; `repos` and their checkouts are the factory's routing.
 */
export const ThroughputPacket = z.object({
  at,
  since: at.optional().describe('The last run, which `deploys` count from'),
  repos: z
    .array(z.object({ repo: name, checkout: checkoutPath }))
    .min(1)
    .max(40),
  candidates: z
    .array(
      z.object({
        repo: name,
        subject: text,
        figure,
        costMinutes: z.number().optional(),
        detail: z.string().max(2000).optional(),
      }),
    )
    .max(50)
    .default([]),
  failingTests: z
    .array(z.object({ repo: name, test: text, path: text.optional(), figure }))
    .max(50)
    .default([]),
  steps: z
    .array(z.object({ repo: name, step: text, figure }))
    .max(30)
    .default([])
    .describe('The top steps of the capacity read'),
  improvements: z
    .array(
      z.object({
        repo: name,
        issue: name,
        title: text,
        kpi: name,
        unit: name,
        direction,
        before: z.number(),
        target: z.number(),
        after: z.number().nullable(),
        shippedAt: at,
      }),
    )
    .max(30)
    .default([])
    .describe('Improvement Issues at their read-after day'),
  deploys: z
    .array(z.object({ repo: name, commit: name, at, paths: z.array(text).max(50) }))
    .max(50)
    .default([])
    .describe('The factory deploys since the last run, with their changed paths'),
  owner: z
    .object({
      idleSessions: z
        .array(z.object({ label: text, ageDays: z.number().min(0), footprintMib: z.number().min(0) }))
        .max(100),
      leadFootprintMib: z.number().positive(),
      classMib: z.number().min(0).optional().describe("The host's `owner` class, mean footprint"),
    })
    .optional()
    .describe("The owner's own idle interactive sessions on the host, for a report to him; nothing ever closes one"),
})
export type Packet = z.output<typeof ThroughputPacket>

/** The workflow's input: the packet is one property because the CLI reads exactly one property from stdin. */
export const FactoryThroughputInput = z.object({
  packet: ThroughputPacket.describe('The packet the factory built, piped on stdin as JSON'),
})

const itemFigure = z.object({ kpi: name, before: z.number(), target: z.number(), unit: name, direction })

/** What the guard clips an item's texts and the reason to. */
export const TITLE_MAX = 160
export const FACTS_MAX = 4000

const words = (max: number) => z.string().trim().min(1).max(max)

/**
 * One item. No field is optional to `submit_result`, and no transform: its JSON Schema is what the agent sees, so a cap
 * it cannot keep must not reject the whole answer.
 */
const itemWith = (max: { title: number; facts: number }) =>
  z.object({
    kind: z.enum(ITEM_KINDS),
    repo: name,
    title: words(max.title),
    facts: words(max.facts),
    figure: itemFigure,
    cites: z
      .array(words(1000))
      .max(50)
      .describe("Each a path of the item's repo checkout (`path` or `path:line`) or a factory read command"),
  })

/** The agent's answer: text caps far above what is kept, the guard clips. */
export const ThroughputDraft = z.object({
  items: z.array(itemWith({ title: 2000, facts: 40_000 })).max(20),
  reason: words(8000),
})
export type ThroughputDraft = z.output<typeof ThroughputDraft>

const item = itemWith({ title: TITLE_MAX, facts: FACTS_MAX })
export type Item = z.output<typeof item>

/** The answer: at most five items, what the guard dropped and why, and one line of reason. */
export const FactoryThroughputOutput = z.object({
  items: z.array(item).max(MAX_ITEMS),
  dropped: z.array(z.object({ kind: z.enum(ITEM_KINDS), repo: z.string(), title: z.string(), why: z.string() })),
  reason: z.string(),
})
export type FactoryThroughputOutput = z.output<typeof FactoryThroughputOutput>
