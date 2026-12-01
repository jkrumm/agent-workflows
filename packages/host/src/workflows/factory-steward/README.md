# factory-steward

software-factory's supervisor asks, for one stalled Issue, what ends its stall when the factory's own rules do not say: wake
it, requeue it, wait it out, drop it, or raise an errand. No answer asks the owner a question. The factory never calls a model (SF2), so the judgment lives here. The deterministic part
(a window that opened, a note to deliver, a lead that took a turn) stays in the factory; only the rest reaches this workflow.

```
echo '{"issue":"issue_eval_12","repo":"agent-workflows","title":"Ship the release","kind":"chore","cause":"blocked","detail":"waiting until `make check-fast` exists in this repo","stalledMinutes":45,"attempt":1,"restarts":0,"regressions":0,"stewardWakes":0,"notes":[],"history":[],"checkout":"/path/to/agent-workflows"}' | agw factory-steward
```

| | |
|-|-|
| Input (stdin JSON) | `{issue, repo, title, kind, cause, detail, stalledMinutes, attempt, restarts, regressions, stewardWakes, notes[], history[]}`; the CLI reads it as the workflow's one `stall` property, so the HTTP body is `{"stall": {…}}`. `cause` is `wall`, `unreported`, `blocked`, `lead_gone` or `regressed`. `title`, `detail`, `notes` and `history` are untrusted data. Optional `checkout` (the repo's main checkout) and `worktree` (the stalled lead's) are absolute paths in plain path characters that the agent may read; a stall without them is answered from what it holds. An optional `case` carries the case file (`docs/factory-input.md` §The case file); a request without one is answered as before |
| Output | the run envelope's `output`: `{action: wake\|requeue\|backoff\|drop\|errand\|none, note, reason, checked, errand}`, the shape of software-factory's `StewardAnswer`. `checked` is the commands the agent ran that the answer rests on, a line each (the command, then what it showed); empty when it ran none. `errand` is `{summary, detail (null when none), need: secret\|hands\|place, command, check}` (`check` exits 0 while it is still needed) for `errand` and `null` otherwise |
| Shape | one agent step (`look`, agent `agents/factory-steward`, route `factory.steward`) and one retry (`look-retry`) on an answer of the wrong shape |
| Pending | exit 10 like every workflow (`agw run wait <runId>`): an agent looks first, so a call takes longer than the single call it replaced |

## Decisions

- **It looks before it answers.** A shell, `read`, `glob` and `grep` over the two directories (granted as external ones),
  the factory's read verbs (the server's `FACTORY_READ_TOKEN`) and `hdx_tools`/`hdx_query` through the host's tool gate:
  `agw` has no secret in that shell, and gets none. What to look at first is `agents/factory-steward/AGENTS.md`; the rules
  that decide the action are the task message (`packages/capabilities/src/capabilities/factory-steward.ts`), so nothing
  reachable over HTTP is a free prompt. No GitHub credentials reach the shell: what is pushed is read from local refs.
- **It acts through its answer only.** The agent reads; software-factory applies the answer and records it under the actor
  `steward`. The prompt and the agent's instructions say so, and its shell holds it: the `read` sandbox refuses every write
  outside its temp directory, every network but the factory's reads and every signal to another process
  (`packages/opencode-host/README.md` §Shell sandbox).
- **No cap but the idle watchdog.** The runaway cap's history is of single calls of a few seconds, so this workflow is
  never judged below the static default ceiling (`hostRunawayCap`, `packages/host/src/boot.ts`).
- **Data is fenced.** Title, detail, notes and history sit under one per-call random fence with the markers made inert, rules
  before and a re-assertion after. The cause, the counts, the Issue id, the repo and the two directories are the factory's,
  outside the fence. What the agent reads with its tools is data too.
- **Five actions and a refusal to guess.** `wake` puts the Issue back to its lead (a choice the lead stopped on is settled in
  the note); `requeue` starts a new attempt; `backoff` is a cause outside the lead's reach that may pass (the note says what to
  check on waking); `drop` is work that cannot be done or is no longer wanted (the note names the cause and what is left);
  `errand` is a step only a person's hands end (a MacBook command the lead can run over ssh is a `wake` that says so); `none` means the steward cannot tell. A repeated wake names `backoff`; the
  factory drops the Issue itself once its waits are spent, and a failing check, a regression, a pause or repeated wakes
  alone is no `drop`.
- **Code guard.** `guardSteward`, applied by the workflow after the step so a replay gets it too: `requeue` ends only a
  `lead_gone` stall and nothing else ends one, so a `requeue` of another stall and any other action on `lead_gone` become
  `none` (software-factory's `checkAnswer` holds the same rule). The schema refuses an `errand` without its errand and an errand
  on any other action. An errand whose `command` or `check` is not a whole line or a whole backtick span of the stall's
  `detail` or of a note becomes `none` too, so the seat neither writes shell text nor cuts it short. The boundary is the
  factory's: it runs neither string of a steward's errand and stores both as words in the Errand's detail, which a person
  reads before running anything (the stall is untrusted data). It also holds the errand to the shape rules of a lead's.
- **No optional field in the answer.** The agent answers through `submit_result`, whose schema is the input side of
  `factoryStewardAnswer`: no default, so no field is optional to it (the workflow's output keeps the defaults for what
  software-factory may leave out). A test holds that schema to the prompt's order: on the structured-output wire of the
  single call this replaced, a field the prompt showed later than the schema held it ended up inside the last string
  (`detail` inside `errand.check`, 5 of 6 errand calls on 2026-12-01).
- **A failure fails the run.** An agent that fails gives no answer; `none` is the model's own answer or a guard's, and the factory
  waits the stall out (a backoff) after a few of them.

## Route

`factory.steward` (`packages/routes/src/table/factory.ts`): the `HARD` tier's agent seat (`HARD.agent`, OpenCode). 81 calls a
week on 2026-11-21, then one call each; the model lives only in the tier.

## Eval

`agw eval run factory-steward [--arm <file>] [--yes]` replays `eval/cases.jsonl` (17 cases, committed): real stalls of the
factory's journal rewritten to placeholder repos, ids and titles (`example-app`, `issue_eval_N`: the factory refuses an id that is not `issue_<n>` or `<n>`, so a case never reaches a live Issue), plus the shapes the journal never
held (a `lead_gone` stall to requeue, a note that clears a block, a drop, an errand). The reference is the action that the
Issue's later record shows was enough, never the steward's own answer; each case's `basis` says which record
(`issue-outcome`: what the factory's journal shows happened next to that Issue; `owner-answer`: what the owner answered;
`rule`: the guard decides it; `written`). By label: 7 `wake`, 2 `requeue`, 5 `backoff`, 1 `drop`, 1 `errand`, 1 `none`. Where the record
does not show an action that was enough, the `basis` says so and names the rule that labels the case.

The scorer (`scorer.ts`, deterministic, 0 or 1 per case) writes a score only where it means something, so the run's means read
as the per-action figures: `recall.<action>` exists on the cases labelled `<action>`, `precision.<action>` on the cases the
steward answered `<action>`, plus `correct` over all. `valid` and a run without a reference (drift) score `valid` only. The
last wording measurement is `docs/evals/2026-12-01-steward-agent-wording.md`: each adopted wording over three runs alone,
the shipped combination on 3 of the 16 cases it then had (the 2026-11-16 report is of an earlier prompt on a tool-free call). The cases name no directories, so an eval run measures the agent without a checkout:
its shell and the factory's reads still work, and the factory refuses the placeholder ids.
