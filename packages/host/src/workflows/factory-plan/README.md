# factory-plan

software-factory's plan steward. When work in one project stops moving (an Issue blocked, stalled or waiting, a head with work
behind it, a held row, a closed Issue others wait for), one agent with a shell in the project's checkout and the factory's read
verbs reads the chain, the plan and the history itself and answers typed plan changes, each with the proof it read, or nothing.
It never asks the owner. The factory never calls a model (SF2), so the judgment lives here; what the factory applies is its own
business (software-factory's rows `ren-plan-steward-replan` and `ren-plan-steward-filing`).

```
echo '{"project":"example-app","checkout":"/path/to/example-app","event":{"kind":"issue_blocked","subject":"issue_12","version":"7","detail":"The lead blocked: src/steward.ts does not exist."},"members":["issue_9","issue_12","issue_13"],"facts":"what: src/steward.ts holds the steward.","notes":[]}' \
  | agw factory-plan --idempotency-key factory-plan:example-app:issue_blocked:issue_12:7
```

| | |
|-|-|
| Input (stdin JSON) | `{project, checkout, event{kind, subject, version, detail}, members[], prio, facts, notes[{at, text}]}`. `prio` is the subject's own priority (optional: without it every `prio` op is removed). `kind` is `issue_waiting`, `issue_blocked`, `issue_stalled`, `head_waits`, `row_held` or `issue_closed`; `subject` the Issue id or the row key; `version` changes whenever the subject's facts, notes or state change; `members` the ids of the project's open Issues and unfiled plan rows; `checkout` an absolute plain path. `detail`, `facts` and `notes` are untrusted data, fenced. Nothing else: the agent fetches the chain, the plan and the history itself. The CLI reads it as the workflow's one `plan` property, so the HTTP body is `{"plan": {…}}` |
| Output | `{ops, reason, removed}` (`factoryPlanOutput`, `packages/capabilities/src/capabilities/factory-plan.ts`). Empty `ops` is "nothing". Each op: `{id, kind, target, proof{path, line, quote}}` and `after` (`edge_remove`, `edge_add`), `text` (`amend`, for the key steward), `parts` (`split`), `into` (`join`) or `prio` (`prio`). A `seat` op is `{id, kind, target, tier, effort, why}`, with no `proof`. `removed` names each op the guard took out and why |
| Replay | the caller sends `factoryPlanKey(input)`, `factory-plan:<project>:<kind>:<subject>:<version>`, as `Idempotency-Key` (`--idempotency-key`): the same key returns the journaled answer; the same key with other input is a 409 |
| Shape | one agent step (`ops`, agent `agents/factory-plan`, route `factory.plan`) and one retry (`ops-retry`) on an answer of the wrong shape; a `paths` step that looks up every path the answer rests on; then `guardPlan` |
| Pending | exit 10 like every workflow (`agw run wait <runId>`) |

## Decisions

- **Heavily enabled.** A shell and read, glob and grep, the checkout granted (`allowDirectories`), and the factory's read verbs:
  the OpenCode server passes `FACTORY_READ_TOKEN` to its tool shells (`packages/opencode-host` `serverEnv`), never the owner
  token, so `factory read chain`, `factory project plan` and `factory issue show` answer and every write is refused. The
  owner, 27 November 2026, on this agent: "fully enabled to work and query and find whatever they need". No turn or time limit;
  the idle watchdog is the one stop. The prompt tells it never to change the checkout, and its `read` sandbox refuses that
  (`packages/opencode-host/README.md` §Shell sandbox).
- **Ops, never questions.** `edge_remove`, `edge_add` (only for a need of the other's output, never a shared file), `amend` (one
  text for the key steward), `split` (of the subject, proven by the changes its facts number), `join` (a duplicate of an open
  Issue), `prio` (freed work comes up to the head it waited for, so it does not wait behind lower-priority Issues), `seat`
  (the tier and effort of the subject's lead). No drop, no amendment of a filer's key, no op that asks the owner: this
  version's scope.
- **`prio` and `seat` are bounded** so a wrong answer stays cheap (owner, 1 December 2026: "reordering on blockers", "model
  choices"). `seat` is for the subject only: its facts are the only ones the guard holds to check `why` against.
- **The id is the content.** `op_` and 16 hex of the sha256 of the kind, the target and the operative field (`after`, `into`,
  `text`, `parts`, `prio`, or `tier` and `effort`), so the same op has the same id across calls whatever its proof says.
- **Guards in code** (`guardPlan`, after the step, so a replay gets them too). An op is removed when: it has no proof; its
  target, or a join's `into`, is not among `members`; its proof path leaves the checkout (by name, absolute, or through a
  link), is no file there, its line is past the end, or its quote is not in the file; its quote is under 8 characters once
  whitespace and quote marks are off (it would match any text); an `edge_add`'s quote has fewer than
  three words besides paths (a file is no need); an `amend` names a path the checkout does not hold (strict: every slashed
  token and file name counts); a `split` is of another node than the subject, or its quote is not in the subject's facts,
  detail or notes; a `prio` is on the subject, above the subject's `prio` or sent without one; a `seat` is of another node
  than the subject, or its `why` is not in the subject's facts. A duplicate id keeps its first, as does a second `prio` or `seat` for one target; at most 12 ops remain. The `paths` step is journaled, so a replay judges the
  answer against what the checkout held when the agent answered.
- **No eval suite** in the first version: tests on a fixture checkout (`packages/host/test/factory-plan.test.ts`).

## Route

`factory.plan` (`packages/routes/src/table/factory.ts`): the `HARD` tier's agent seat (`HARD.agent`, OpenCode) at effort
`high`, an explicit override of the tier's `medium`: it weighs Issues, a wrong answer costs a lead hours, and it is called only
a few times a day.
