import { type RouteId, ROUTE_GROUPS } from './rates.ts'
import { ROUTE_ID, type RouteEntry, routeSchema } from './schema.ts'

/**
 * Every route of every group, validated and deeply frozen. Fails, naming the group, on an invalid id or entry, or an id
 * another group already declared.
 */
export function buildRoutes(
  groups: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Readonly<Record<string, Readonly<RouteEntry>>> {
  const out: Record<string, Readonly<RouteEntry>> = {}
  const owner = new Map<string, string>()
  for (const [group, entries] of Object.entries(groups)) {
    for (const [id, entry] of Object.entries(entries)) {
      const other = owner.get(id)
      if (other) throw new Error(`route table: ${group}: route "${id}" is already declared by ${other}`)
      owner.set(id, group)
      out[id] = parseEntry(group, id, entry)
    }
  }
  return Object.freeze(out)
}

function parseEntry(group: string, id: string, entry: unknown): Readonly<RouteEntry> {
  if (!ROUTE_ID.test(id)) throw new Error(`route table: ${group}: invalid route id "${id}"`)
  const parsed = routeSchema.safeParse(entry)
  if (!parsed.success) throw new Error(`route table: ${group}: "${id}" is invalid: ${parsed.error.message}`)
  // The parsed copy is ours alone; freezing it (and its rate) makes the table immutable for the process.
  if (parsed.data.rate) Object.freeze(parsed.data.rate)
  if (parsed.data.fallback?.rate) Object.freeze(parsed.data.fallback.rate)
  if (parsed.data.fallback) Object.freeze(parsed.data.fallback)
  return Object.freeze(parsed.data)
}

/** The validated table of `src/table/`, built once per process. Overrides never touch it. */
export const DEFAULT_ROUTES = buildRoutes(ROUTE_GROUPS) as Readonly<Record<RouteId, Readonly<RouteEntry>>>
