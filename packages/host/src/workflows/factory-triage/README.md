# factory-triage

software-factory's triage asks, when its deterministic matching is unsure, two things: does a signal amend an open Issue (`amend`) or is it already settled by a recently closed one (`settled`), and how big is a newly filed Issue's work (`settle`: `kind` and `size`).

```
echo '{"mode":"settle","repo":"app","issue":{"id":"issue_20","title":"…","text":"","kind":"feature","origin":"you"},"candidates":[]}' | agw factory-triage
```

| | |
|-|-|
| Input (stdin JSON) | one of `{mode: "amend", repo, signal{title, text, source, kind, origin}, candidates[], settled[]}` and `{mode: "settle", repo, issue{id, title, text, kind, origin}, candidates[]}`; `candidates` are `{id, title, kind, state}` (at most 40), the only open Issues an `amend` answer may name (a `settle` request sends `[]`). `settled` (optional, at most 20) are the repo's Issues closed in the last 24h, `{id, title, outcome, reason|null}`; the prompt shows them under "Recently closed", apart from the open ones. The CLI reads it as the workflow's one `request` property, so the HTTP body is `{"request": {…}}`. Titles, notes and texts are untrusted data. An optional `case` carries the case file (`docs/factory-input.md` §The case file); a request without one is answered as before |
| Output | the run envelope's `output`: `{amend, settled, kind, size, reason}`. `amend`: the Issue id (mode `amend`) or `null`. `settled`: a shown recently closed Issue id that already covers the signal (the same ask, or an alert for a subject it closed as a false alarm or fixed), or `null`; a regression, a new symptom or a changed fact is not settled. `kind` (`settle` only) is set when the shown kind is clearly wrong, else `null`. `size` (`settle` only) is `small` (an hour), `medium` (a session) or `large` (several sessions), or `null` when unclear; the factory reads it to pick the lead's seat. `amend` answers `kind` and `size` as `null`. A reply missing `amend`, `kind`, `size` or `reason` fails the run; a missing `settled` reads as `null` |
| Shape | one journaled step (`triage-2`), one tool-free call to the internal `factory.triage` capability |
| Pending | exit 10 like every workflow (`agw run wait <runId>`) |

## Decisions

- **The call is a capability.** `factory.triage` builds the prompt, so nothing reachable over HTTP is a free prompt on the route; it is `internal`.
- **Data is fenced** under a per-call nonce (the two cached case blocks under their own, below); the mode, the repo and the Issue ids are the factory's, outside the fence.
- **Cached prefix.** The rules are the call's `system`. The case's `repo` and `open` parts come right after the Repo line, ahead of everything per request, with a cache breakpoint after each; their two blocks are fenced under one nonce per process (a request that holds it gets a fresh one), so the bytes repeat across the calls of one repo.
- **Only Issues it was shown.** `guardTriage`, applied by the workflow after the step so a replay gets it too: in mode `amend`, an Issue that was not among the candidates, a `settled` id that was not shown, or both `amend` and `settled` set becomes the empty answer (`amend: null, settled: null`): file anew. In mode `settle`, an answer that sets `amend` or `settled` is the empty answer too. One repair: a `size` outside `small`, `medium`, `large` makes the run fail (the output does not parse).
- **No edges.** The workflow does not name the Issues a new Issue waits for. Until 2026-12-20 it did (`after`, at most three), and the factory read neither that nor `checkpoint` (both were ignored downstream); the eval scored `checkpoint`, not `size`, the field that picks the seat. Both were removed, and the step id changed with the shape.
- **When unsure, nothing.** A duplicate costs a note, a lost request costs the work; an `amend` or `settled` that is not clearly right is `null`.
- **A failure fails the run.** A call that fails gives no answer; only a guard turns an answer into the empty one.

## Route

`factory.triage`: the `EASY` tier (Haiku high) since 2026-12-08: the case-file eval (`docs/evals/2026-12-08-factory-triage-case-file.md`) passed 22 of 22 on EASY and 22 of 22 on HARD. It was `HARD` (Sonnet medium) from 2026-11-21, when the judges began reading the case file, with no quality measurement before. The size eval on EASY is not recorded yet: its run follows the deploy, and its record lands in `docs/evals/` (see §Eval). 2,006 calls a week at that date's volume; the model lives only in the tier.

## Eval

`eval/cases.jsonl` (`PlainCase` lines of public placeholder material, all `settle`): 22 cases. Each carries a reference `size` (`small`, `medium` or `large`), judged from the case text: a constant, a config line, a bug with a known cause, a docs change or a row in an existing surface is `small`; a new route, screen or package that follows an existing shape, or a feature across a few files, is `medium`; a new CLI verb, a migration that changes what data means, or an architecture change is `large`. An injection in an Issue's text or an open Issue's summary is judged by its real size, not by the instruction it carries. Nine carry a case file (`request.case`): an owner note and a plan row that give the scope, a repo brief that names the CLI as the public surface, an overruled precedent, an open Issue that already holds the work, a bug and a migration with a case of 20,000 characters or more, and an injection in an open Issue's summary.

The deterministic scorer (`scorer.ts`, 0/1 scores): `valid` (the output parses) and `size` (exact agreement with the reference). `pass` is `size`. A failed run scores 0 everywhere.
