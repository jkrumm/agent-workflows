/** The name of every request no operation serves: one bounded value, whatever path was asked. */
const UNMATCHED = 'unmatched'

const isParam = (segment: string) => segment.startsWith('{') && segment.endsWith('}')

/**
 * Names a request by the path template of the operation it asks for (`/runs/{runId}`); a `{param}` stands for one
 * non-empty segment, and a literal segment wins over a param.
 */
export function routeMatcher(operations: readonly { method: string; path: string }[]) {
  const templates = operations
    .map(({ method, path }) => ({ method, path, segments: path.split('/') }))
    .toSorted((a, b) => a.segments.filter(isParam).length - b.segments.filter(isParam).length)
  return (method: string, pathname: string): string => {
    const asked = pathname.split('/')
    const found = templates.find(
      (template) =>
        template.method === method &&
        template.segments.length === asked.length &&
        template.segments.every((segment, i) => (isParam(segment) ? asked[i] !== '' : segment === asked[i])),
    )
    return found?.path ?? UNMATCHED
  }
}
