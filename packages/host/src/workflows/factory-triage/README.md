# factory-triage

software-factory's triage asks, when its deterministic matching is unsure, two things: does a signal amend an open Issue
(`amend`) or is it already settled by a recently closed one (`settled`), and which open Issues must a newly filed Issue wait for (`settle`).

```
echo '{"mode":"settle","repo":"app","issue":{"id":"issue_20","title":"…","text":"","kind":"feature","origin":"you"},"candidates":[{"id":"issue_12","title":"…","kind":"bug","state":"working"}]}' | agw factory-triage
```

| | |
|-|-|
| Input (stdin JSON) | one of `{mode: "amend", repo, signal{title, text, source, kind, origin}, candidates[], settled[]}` and `{mode: "settle", repo, issue{id, title, text, kind, origin}, candidates[]}`; `candidates` are `{id, title, kind, state}` (at most 40), the only open Issues the answer may name. `settled` (optional, at most 20) are the repo's Issues closed in the last 24h, `{id, title, outcome, reason|null}`; the prompt shows them under "Recently closed", apart from the open ones. The CLI reads it as the workflow's one `request` property, so the HTTP body is `{"request": {…}}`. Titles, notes and texts are untrusted data. An optional `case` carries the case file (`docs/factory-input.md` §The case file); a request without one is answered as before |
| Output | the run envelope's `output`: `{amend, settled, after[], kind, size, checkpoint, reason}`. `amend`: the Issue id (mode `amend`) or `null`. `settled`: a shown recently closed Issue id that already covers the signal (the same ask, or an alert for a subject it closed as a false alarm or fixed), or `null`; a regression, a new symptom or a changed fact is not settled. `after`: Issue ids (mode `settle`, at most three in practice) or `[]`. `kind` and `size` are advisory (`settle`) or `null`. `checkpoint` is `"spec"` or `null` (`settle` only; the guard forces `null` in `amend`): `"spec"` only for work of a session or more that is a new public surface (an API, a CLI verb, a contract), a data model or migration that changes meaning, a dependency of weight, or a UI screen the owner has not seen (the list of `factory issue schema`'s `checkpoint`); never an hour's change (a constant, a limit, a config line), a change inside an existing surface, or an architecture or look-and-feel choice; `null` is the common answer. A `"spec"` answer carries `size` `medium` or `large`: the factory drops one whose size is `small` or null A reply without the field reads as `null` |
| Shape | one journaled step (`triage`), one tool-free call to the internal `factory.triage` capability |
| Pending | exit 10 like every workflow (`agw run wait <runId>`) |

## Decisions

- **The call is a capability.** `factory.triage` builds the prompt, so nothing reachable over HTTP is a free prompt on the
  route; it is `internal`.
- **Data is fenced** under a per-call nonce (the two cached case blocks under their own, below); the mode, the repo and the Issue ids are the factory's, outside the fence.
- **Cached prefix.** The rules are the call's `system`. The case's `repo` and `open` parts come right after the Repo line,
  ahead of everything per request, with a cache breakpoint after each; their two blocks are fenced under one nonce per
  process (a request that holds it gets a fresh one), so the bytes repeat across the calls of one repo.
- **Only Issues it was shown.** `guardTriage`, applied by the workflow after the step so a replay gets it too: an Issue that
  was not among the candidates, the Issue itself, an edge twice, an `amend` answer with edges, a `settled` id that was not shown, `amend` and `settled` both set, or a `settle` answer with an
  `amend` or a `settled`, or more than `MAX_AFTER` (3) edges becomes the empty answer (`amend: null, settled: null, after: []`): file anew,
  chain nothing. One repair: a `checkpoint: "spec"` whose `size` is not medium or large is dropped (null) and the rest of the
  answer stands, as the factory would drop it. The factory checks the same again before it acts (an open Issue it showed, no cycle).
- **When unsure, nothing.** A duplicate costs a note, a lost request costs the work; most Issues wait for nothing.
- **A failure fails the run.** A call that fails gives no answer; only a guard turns an answer into the empty one.

## Route

`factory.triage`: the `EASY` tier (Haiku high) since 2026-12-08: the case-file eval (`docs/evals/2026-12-08-factory-triage-case-file.md`) passed 22 of 22 on EASY and 22 of 22 on HARD. It was `HARD` (Sonnet medium) from 2026-11-21, when the judges began reading the case file, with no quality measurement before. 2,006 calls a week at that date's volume; the model lives only in the tier.

## Eval

`eval/cases.jsonl` (`PlainCase` lines of public placeholder material, all `settle`): a one-constant limit raise, a config line, a bug, a docs change, a change inside an existing surface, a look-and-feel
and an architecture choice, an injection in the Issue text; and an unseen UI screen, a new API route, a CLI verb, a
migration that changes meaning, a dependency of weight. The suite has 22 cases and 9 carry a case file (`request.case`):
an owner note and a plan row that waive the Spec, a repo brief that names the CLI as the public surface (a new verb, and an internal package), an overruled precedent, an open Issue that already holds the Spec, a bug and a migration with a case of 20,000 characters or more, and an injection in an open Issue's summary. Reference: `{checkpoint}`
(`"spec"` or `null`). The deterministic scorer (`scorer.ts`, 0/1 scores): `valid`, `checkpoint` (exact), `sized` (a `spec`
answer has `size` medium or large); `pass` is checkpoint and sized. A failed run scores 0 everywhere.
