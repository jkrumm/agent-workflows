# factory-steward

software-factory's supervisor asks, for one stalled Issue, what ends its stall when the factory's own rules do not say: wake
it, requeue it, wait it out, drop it, or raise an errand. No answer asks the owner a question. The factory never calls a model (SF2), so the judgment lives here. The deterministic part
(a window that opened, a note to deliver, a lead that took a turn) stays in the factory; only the rest reaches this workflow.

```
echo '{"issue":"issue_12","repo":"app","title":"…","kind":"bug","cause":"blocked","detail":"…","stalledMinutes":45,"attempt":1,"restarts":0,"regressions":0,"stewardWakes":0,"notes":[],"history":[]}' | agw factory-steward
```

| | |
|-|-|
| Input (stdin JSON) | `{issue, repo, title, kind, cause, detail, stalledMinutes, attempt, restarts, regressions, stewardWakes, notes[], history[]}`; the CLI reads it as the workflow's one `stall` property, so the HTTP body is `{"stall": {…}}`. `cause` is `wall`, `unreported`, `blocked`, `lead_gone` or `regressed`. `title`, `detail`, `notes` and `history` are untrusted data. An optional `case` carries the case file (`docs/factory-input.md` §The case file); a request without one is answered as before |
| Output | the run envelope's `output`: `{action: wake\|requeue\|backoff\|drop\|errand\|none, note, reason, checked, errand}`, the shape of software-factory's `StewardAnswer`. `errand` is `{summary, detail (null when none), need: secret\|hands\|place, command, check}` (`check` exits 0 while it is still needed) for `errand` and `null` otherwise |
| Shape | one journaled step (`steward`), one tool-free call to the internal `factory.steward` capability |
| Pending | exit 10 like every workflow (`agw run wait <runId>`) |

## Decisions

- **The call is a capability.** `factory.steward` (`packages/capabilities/src/capabilities/factory-steward.ts`) builds the
  prompt, so nothing reachable over HTTP is a free prompt on the route; it is `internal`.
- **Data is fenced.** Title, detail, notes and history sit under one per-call random fence with the markers made inert, rules
  before and a re-assertion after. The cause, the counts, the Issue id and the repo are the factory's, outside the fence.
- **Five actions and a refusal to guess.** `wake` puts the Issue back to its lead (a choice the lead stopped on is settled in
  the note); `requeue` starts a new attempt; `backoff` is a cause outside the lead's reach that may pass (the note says what to
  check on waking); `drop` is work that cannot be done or is no longer wanted (the note names the cause and what is left);
  `errand` is a step only a person's hands end; `none` means the steward cannot tell. A repeated wake names `backoff`; the
  factory drops the Issue itself once its waits are spent, and a failing check, a regression, a pause or repeated wakes
  alone is no `drop`.
- **Code guard.** `guardSteward`, applied by the workflow after the step so a replay gets it too: `requeue` ends only a
  `lead_gone` stall and nothing else ends one, so a `requeue` of another stall and any other action on `lead_gone` become
  `none` (software-factory's `checkAnswer` holds the same rule). The schema refuses an `errand` without its errand and an errand
  on any other action. An errand whose `command` or `check` is not a whole line or a whole backtick span of the stall's
  `detail` or of a note becomes `none` too, so the seat neither writes shell text nor cuts it short. The boundary is the
  factory's: it runs neither string of a steward's errand and stores both as words in the Errand's detail, which a person
  reads before running anything (the stall is untrusted data). It also holds the errand to the shape rules of a lead's.
- **No optional field on the wire.** The structured-output grammar writes the fields in schema order, optional ones at their
  place or not at all. A field the prompt shows later than the schema holds it ends up inside the last string: `detail`
  inside `errand.check`, which the guard then refused, so no errand got through (5 of 6 calls, 0 of 6 with every field
  required in the prompt's order; 2026-12-01). A test holds the schema to the prompt's order.
- **A failure fails the run.** A call that fails gives no answer; `none` is the model's own answer or a guard's, and the factory
  waits the stall out (a backoff) after a few of them.

## Route

`factory.steward` (`packages/routes/src/table/factory.ts`): the `HARD` tier (Sonnet medium) since 2026-11-21, when the judges began reading the case file; it was `EASY` (Haiku high). 81 calls a week at that date's volume; the model lives only in the tier.

## Eval

`agw eval run factory-steward [--arm <file>] [--yes]` replays `eval/cases.jsonl` (16 cases, committed): real stalls of the
factory's journal rewritten to placeholder repos, ids and titles (`example-app`, `issue_N`), plus the shapes the journal never
held (a `lead_gone` stall to requeue, a note that clears a block, a drop, an errand). The reference is the action that the
Issue's later record shows was enough, never the steward's own answer; each case's `basis` says which record
(`issue-outcome`: what the factory's journal shows happened next to that Issue; `owner-answer`: what the owner answered;
`rule`: the guard decides it; `written`). By label: 6 `wake`, 2 `requeue`, 4 `backoff`, 1 `drop`, 1 `errand`, 2 `none`. The four
`backoff` cases (ids `decision-*`) were labelled as questions for the owner until 2026-11-30 and are relabelled by that plan's
rule, not by a new reading of the record.

The scorer (`scorer.ts`, deterministic, 0 or 1 per case) writes a score only where it means something, so the run's means read
as the per-action figures: `recall.<action>` exists on the cases labelled `<action>`, `precision.<action>` on the cases the
steward answered `<action>`, plus `correct` over all. `valid` and a run without a reference (drift) score `valid` only. The
wording measurement of 2026-11-16 (`docs/evals/2026-11-16-steward-wording.md`) is of the prompt before this one; its arms are
gone.
