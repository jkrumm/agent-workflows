import { clipLine, clipReason, type PathLooks } from '@agent-workflows/capabilities'
import {
  type FactoryThroughputOutput,
  FACTS_MAX,
  type Item,
  MAX_ITEMS,
  type Packet,
  type ThroughputDraft,
  TITLE_MAX,
} from './schema.ts'

/** The factory's read commands a cite may name. The string is stored as words: nothing runs it. */
const READ_VERB =
  /^factory (read [a-z][a-z-]*|issue (show|list)|plan show|project show|signal list|loop list|capacity get|artifact show)( [A-Za-z0-9._@:=/-]+)*$/

const isRead = (cite: string) => cite.startsWith('factory ')

/** A file cite without its line: `src/a.ts:12` or `src/a.ts:12-20`. */
const filePart = (cite: string) => {
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(cite)
  return { path: match?.[1] ?? cite, line: Number(match?.[3] ?? match?.[2] ?? 0) }
}

/** The paths the draft cites, per listed repo: what the `paths` step looks up. */
export function citedPaths(draft: ThroughputDraft, packet: Packet) {
  return packet.repos.flatMap(({ repo, checkout }) => {
    const paths = new Set(
      draft.items
        .filter((i) => i.repo === repo && i.kind !== 'owner-report')
        .flatMap((i) => i.cites.filter((c) => !isRead(c)).map((c) => filePart(c).path)),
    )
    return paths.size ? [{ repo, checkout, paths: [...paths] }] : []
  })
}

/** Each repo's looks, by repo name. */
export type RepoLooks = Record<string, PathLooks>

/** Every figure the packet holds; an improvement gives both its before and, once read, its after. */
function figures(packet: Packet) {
  return [
    ...[...packet.candidates, ...packet.failingTests, ...packet.steps].map((e) => e.figure),
    ...packet.improvements.flatMap(({ kpi, unit, before, after }) =>
      [before, after].flatMap((value) => (value === null ? [] : [{ kpi, unit, value }])),
    ),
  ]
}

/** The leads the idle sessions' memory would admit. */
export function admittedLeads(owner: NonNullable<Packet['owner']>) {
  const idleMib = owner.idleSessions.reduce((sum, s) => sum + s.footprintMib, 0)
  return { idleMib, leads: Math.floor(idleMib / owner.leadFootprintMib) }
}

/**
 * The report to the owner, written from the packet alone: the agent only says that it pays. Sessions oldest first.
 * It names no action, because the factory never closes a session of his.
 */
function ownerReport(repo: string, owner: NonNullable<Packet['owner']>): Item {
  const { idleMib, leads } = admittedLeads(owner)
  const sessions = owner.idleSessions.toSorted((a, b) => b.ageDays - a.ageDays || b.footprintMib - a.footprintMib)
  const rows = sessions.map((s) => `- ${s.label.replace(/\s+/g, ' ')}: ${s.ageDays} d old, ${s.footprintMib} MiB`)
  const head = `${sessions.length} idle interactive sessions hold ${idleMib} MiB, room for ${leads} more lead(s) at ${owner.leadFootprintMib} MiB each.`
  const whole = [head, ...rows, 'A report only: nothing closes a session of yours.'].join('\n')
  return {
    kind: 'owner-report',
    repo,
    title: `Idle sessions on the host hold the memory of ${leads} lead(s)`,
    facts:
      whole.length <= 4000
        ? whole
        : `${whole.slice(0, 3900)}\n(list cut)\nA report only: nothing closes a session of yours.`,
    figure: {
      kpi: 'owner_idle_session_mib',
      before: idleMib,
      target: Math.max(0, idleMib - leads * owner.leadFootprintMib),
      unit: 'MiB',
      direction: 'down',
    },
    cites: ['factory read throughput'],
  }
}

/** Why one item is dropped, or `null` when it stands. */
function refusal(item: Item, packet: Packet, looks: RepoLooks): string | null {
  const { kpi, before, target, unit, direction } = item.figure
  if (!figures(packet).some((f) => f.kpi === kpi && f.unit === unit && f.value === before))
    return 'its figure is not one of the packet'
  if (direction === 'down' ? target >= before : target <= before) return 'its target does not lie in its direction'
  if (item.cites.length === 0) return 'it cites nothing'
  for (const cite of item.cites) {
    if (isRead(cite)) {
      if (!READ_VERB.test(cite)) return `it cites no factory read verb: ${cite}`
      continue
    }
    const { path, line } = filePart(cite)
    const look = looks[item.repo]?.[path]
    if (!look?.inside || look.kind !== 'file') return `it cites a file not in the checkout: ${path}`
    if (line > (look.lines ?? 0)) return `it cites a line past the end of ${path}`
  }
  return null
}

/**
 * The code-side guard, applied by the workflow after the agent step so a replayed answer is held to it too. An item is
 * dropped when its repo is not one the packet lists, its figure is not one of the packet, or a cite is neither a factory
 * read command nor a file of its repo's checkout. An `owner-report` stands only when the packet's idle sessions would
 * admit a lead, once, and its text is written here. What stays is cut to `MAX_ITEMS`, in the agent's order.
 */
export function guardThroughput(draft: ThroughputDraft, packet: Packet, looks: RepoLooks): FactoryThroughputOutput {
  const repos = new Set(packet.repos.map((r) => r.repo))
  const items: Item[] = []
  const dropped: FactoryThroughputOutput['dropped'] = []
  let reported = false
  for (const answered of draft.items) {
    const facts = answered.facts.length > FACTS_MAX ? `${answered.facts.slice(0, FACTS_MAX - 1)}…` : answered.facts
    const item = { ...answered, title: clipLine(answered.title, TITLE_MAX), facts }
    const drop = (why: string) => dropped.push({ kind: item.kind, repo: item.repo, title: item.title, why })
    if (!repos.has(item.repo)) {
      drop('its repo is not one the packet lists')
      continue
    }
    let kept = item
    if (item.kind === 'owner-report') {
      if (!packet.owner || admittedLeads(packet.owner).leads < 1) {
        drop('the idle sessions of the packet would admit no lead')
        continue
      }
      if (reported) {
        drop('a second owner report')
        continue
      }
      kept = ownerReport(item.repo, packet.owner)
    } else {
      const why = refusal(item, packet, looks)
      if (why) {
        drop(why)
        continue
      }
    }
    if (items.length === MAX_ITEMS) {
      drop(`over the most of ${MAX_ITEMS} items`)
      continue
    }
    reported ||= kept.kind === 'owner-report'
    items.push(kept)
  }
  return { items, dropped, reason: clipReason(draft.reason) }
}
