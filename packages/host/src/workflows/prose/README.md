# Prose (concept §10)

The keep gate for a text a model wrote: the writer is the caller's (the `/prose` skill's `writer` subagent on Max, or
`prose-polish`), the platform decides whether the result may be used.

| Command | Does | Cost |
|-|-|-|
| `agw prose-gate` | the keep decision on `{original, rewrite}`: `{kept: rewrite\|original, text, reason?, lint{before, after}, dropped, needs}`; no model, a recorded run at cost 0. An empty rewrite is valid and keeps the original; a blank original is refused; without `original` the text is new (lint only, see below) | 0 |

- **The gate** takes no `medium` (its rules do not depend on it). It splits the rewrite at the writer's last `---` line followed by `Dropped:` (`splitDropped`), judges the trimmed text above it and answers `text`: that
  trimmed rewrite when kept, else the original as given; the caller writes `text`. It keeps the rewrite only with the same format, every fenced block, URL and wikilink target kept, none added, no
  fence left open, **no more words than the draft** (tokens with a letter or digit, counted outside fenced code and `>` lines, the examples; the vault steward passes `lengthRule: false` and keeps its own size band; an equal count passes) and no lint rule with more findings. `dropped` lists what the writer said it cut (empty when the original is kept) and `needs` every `[NEED: …]` marker of `text`; both are required arrays, and `needs` is reported, never refused. `lint.after` is the rewrite's own lint, kept or not (an empty rewrite
  is kept out with the original's). Without `original` the text is new: the gate checks lint only, keeps the rewrite, sets `lint.before` equal to `lint.after`, and refuses a blank rewrite, a rewrite that is only a `Dropped:` list, and one that ends inside a code fence (lint would skip the rest as code).
- **Command name.** The workflow is `prose-gate`; a hyphen is allowed inside a workflow id segment, only between
  alphanumerics and before a letter (the one operation-id helper makes it `proseGate` for the route and the uniqueness
  check).
- **Shared code.** `lint.ts`, `gate.ts` and `voice.ts` are also what `../prose-polish/` runs for callers with no Claude
  Code session; the vault steward closes with the same gate.
- **Port.** `lint.ts` is `server/lib/prose-lint.ts` of agent-gateway at `15a8e6d` with `noUncheckedIndexedAccess` casts
  and its tests (`prose-lint.test.ts`); `gate.ts` is `judgeRewrite`/`worsenedRule` from `server/jobs/handlers/prose.ts`.
- No agent definitions and no model call: the workflow adds nothing to the run fingerprint beyond its `version`.
