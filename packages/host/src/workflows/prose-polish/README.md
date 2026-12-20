# Prose polish (Wave 10)

`agw prose-polish "<text>"` (`src/workflows/prose-polish/`): the whole prose pass for callers that have no Claude Code
session: Hermes. Inside Claude Code the prose skill writes with a subagent on Max; this workflow is not part of that flow.

| Step | What |
|-|-|
| `lint`, `voice` | `prose`'s modules (`../prose/lint.ts`, `voice.ts`) unchanged; a missing voice guide fails before any spend |
| `compose` | one call of the `prose.write` capability (route `prose.write`): a sheet (`POINT`, `STRUCTURE`, at most five `FACTS`) made from the draft, then a writer that sees only the sheet and writes at most the draft's words |
| `judge` | `prose`'s `keepGate` over the rewrite; a rewrite with a `[NEED: …]` marker is refused too |

Input is a draft and where it is read (text, medium, language, register, brief, verdictFirst, context). Output is
`{kept, text, reason?, language, format, mediumNote, lint{before, after, findings}, needs, sheet, models{writer}, cost}`:
`lint.after` and `findings` are the rewrite's when it was kept, else the original's; `needs` are the markers that got a
rewrite refused; `cost` is the USD of the sheet and writer calls (`null` when neither was priced).

- **The writer sees the sheet, never the draft.** The draft's wording and the code's words do not carry into the text, so
  a good draft does not come back unchanged: the gate keeps the original when the rewrite is longer. The gate also
  refuses a rewrite that lost a fenced block, URL or wikilink, so a draft that holds what five facts cannot carry is
  kept as it is.
- **The writer is a capability, not a prompt, and not served.** `prose.write` takes the writer's fields (draft, medium,
  register, language, format, verdictFirst, brief, context, an optional sheet and the word limit) and builds both calls
  itself, so no free prompt reaches the metered writer seat. It is `internal`: out of the HTTP router, the OpenAPI
  document, the CLI and the `cap.<id>` runs, so a door caller reaches the writer only through this workflow's lint and
  keep gate; `registry.call` from a step works.
- `polishDraft` is the steps; the public workflow runs it.
- **A content failure is a result, a transport failure is an error.** An empty, truncated, starved or non-finished answer
  of either call keeps the original with `reason` (`writer returned empty text`, `writer failed: …`), and so does a
  drained credit; any other failed call or an unreadable voice guide fails the run.
- **Route.** `prose.write` (`packages/routes/src/table/prose.ts`): the `anthropic` wire, HARD tier, **no fallback**: GPT
  never writes text that goes out under the owner's name. A drained credit is `kept: original` with the failure.
- No agent definitions: no agent step runs.

## Eval

`eval/cases.jsonl` holds 8 short drafts written for the set (English and German; article, docs, briefing, vault and chat), each with
planted lint issues (banned words, a negative parallelism, a significance participle, German nominal style and passive chains), one
clean control and one with a code fence and a wikilink. Registered as the module's suite (`agw eval run prose-polish`); the reference
holds the planted phrases (`gone`), the facts that must survive (`keep`: numbers, names, a command) and an optional length band.

The scorer (`scorer.ts`, deterministic, no model judge) re-runs the lint on the draft and on the returned text and scores `valid`,
`honest` (`lint.before`, `lint.after` and `lint.findings` are what the lint finds, and `kept: original` returns the draft exactly),
`notWorse` (no more findings than the draft), `fixed` (fewer findings, 1 for a clean draft), `gone` (share of planted phrases
removed), `facts` (share of must-keep facts present) and `length` (the text's length is 0.5 to 1.25 of the draft's). `pass` needs all at
1, so a writer the keep gate refused scores 0 on `fixed` and `gone`: the original is the safe answer, not a good one.
