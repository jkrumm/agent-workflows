# @agent-workflows/middleware

The platform layer every workflow runs inside (concept §4 rows Record and Telemetry, §5): purpose, fingerprint,
run record and telemetry as runtime `Middleware`, plus the usage outbox the host flushes. Built on the S2 verdicts
(`docs/spikes/s2-telemetry/REPORT.md`).

## Shape

```ts
const platform = platformMiddleware({
  connectionString, // the runtime's
  schema: 'agw', // the runtime's
  logger, // the runtime's
  fingerprint: fsFingerprintSource({ agentsDir, workflows: { 'research.report': [{ agent: 'brain', route: 'cheap.title' }] } }),
})
const runtime = new Runtime({ connectionString, workflows, host, logger, middleware: platform.middleware })
await runtime.open()
setInterval(() => void platform.outbox?.flush(), 30_000) // the host's tick (Wave 3)
```

`platform.middleware` is the ordered list `purpose → fingerprint → friction → record → telemetry`. The friction
counters are final before the record reads them, and the record runs before telemetry so its totals land on the run
span before telemetry ends it. `platform.close()` comes after
`runtime.close()`: it ends open spans, flushes and closes the pool.

## What each middleware records

| Middleware | Hook | Writes |
|-|-|-|
| `purpose` | `runPre` | Refuses (`AdmissionRefused`) a run with a blank purpose. The runtime already makes it non-null |
| `fingerprint` | `runPre` | `runs.fingerprint` on admission (`resume: false`), written once (`coalesce`). A resumed run keeps it. Source read and writes are retried; a lasting failure refuses the run |
| `friction` | `stepPost`, `runPost` | `runs.friction`, see Friction below |
| `record` | `runPost` | `runs.wall_ms`, `tokens_*` (incl. `tokens_cache_write`), `cost`, `unpriced_calls`, `tool_calls`, `trace_id` |
| `telemetry` | all six | One span per run drive, one child span per step, tool calls as span events |

- **Run record.** Sums the run's own step rows; `cost` and `unpriced_calls` sum the steps of the run and every
  descendant run (recursively by `parent_id`: fan-out children, parented starts, an eval's judge calls), each step once
  and never through a child's own record, so a root carries its tree's total even when a child's `runPost` lands late. A tree sum over runs reads the steps, never `runs.cost`. `cost` is the sum of the known
  costs when any step has a positive one; otherwise null when some step's cost is null (a call nobody priced) or
  `unpriced_calls > 0`, else 0 (every step free; a run with no step rows spent nothing). A step that ends done without
  reporting usage is free (cost 0); one that failed or was cancelled without a report, or whose every report was unpriced, is null. Rows written before this cut-over keep their NULL:
  history cannot tell free from unknown, no backfill. `unpriced_calls > 0` marks the cost as a lower bound. Wall time
  comes from the row's `started_at`/`finished_at`, so a re-delivered `runPost` writes the identical record; it is
  null for a run that never started (cancelled while pending), never 0.
- **Fingerprint.** sha256 over the workflow version, each referenced agent's `AGENTS.md`, `agent.json` (its route and
  permissions; absent is fine), `skills/**` and `plugins/**` (no other file in the directory), the host's session policy (`hostPolicy`,
  a digest the host supplies; only for a workflow with agents; unset it is left out) and each
  agent's `routeFingerprint` (`@agent-workflows/routes`, with the run's arm patch) and `opencode --version`, and the
  run's arm itself when it has one (canonical, key order ignored; `RunInfo.arm`), so an armed run never shares a
  fingerprint with a production run, a workflow without agents included. Inputs come
  through the `FingerprintSource` port. `fsFingerprintSource` re-reads an agent's files only when a size or mtime
  changed (a directory walk and a `stat` per file per admission), so an edited `AGENTS.md` changes the fingerprint
  without a restart. It runs `opencode --version` once per process (a failed run is retried) and never for a
  workflow without agents. Tests pass a fake.
- **Purpose.** On the run span (`agw.purpose`) and in every usage row's `raw.purpose`. The projection refuses a run
  without one.
- **Tokens.** `usageFromOpenCodeMessages(messages, { model })` turns an agent session's
  `GET /api/session/:id/message` page into the runtime's `Usage`. The Wave 3 OpenCode host returns it as
  `AgentResult.usage`. Spans are never the token source: OpenCode 2.0.32 emits no model or token spans (S2).

### Friction

Concept §7 tier 1: counters on every run, no LLM. `runs.friction` is a versioned document (`v: 1`), written for every
run (zeros included) at `runPost`:

| Counter | Counts | Source |
|-|-|-|
| `toolErrors` | tool parts that ended in `error`, summed over every session the run's agent steps opened | the OpenCode sessions, via the `FrictionSource` port |
| `repeatToolCalls` | the highest number of identical tool calls (same tool, same canonical input) in any one session | same |
| `nudges` | repeat-tool notes the host sent (at the 3rd, 5th, 8th identical call; opencode-host README) | same |
| `schemaReasks` | agent steps whose last attempt failed `invalid_output`, once each, whatever re-asks follow | the step rows |
| `overBudget` | runs the wallet gate refused (`admission_refused`, message `wallet gate: …`) plus steps the runaway cap failed (`middleware`, message `runaway cap: …`) | the step rows and the run's outcome |
| `followUps` | 1 when the user asked again about this run (host README §Friction job; `check` is excluded, its re-run is the fix loop) | the host's daily threshold job, never inline |
| `nudgesMissed` | nudges that were due and sendable but are not in the session (failed or given up): a threshold counts only when a later tool call followed it, and a note for it or a higher threshold of the same call satisfies it. Informational, not a threshold counter | the OpenCode sessions |

The document also holds what the counters are summed from: `sessions` (`{ [stepId]: { [sessionId]: counters } }`) and
`events` (`{ "<stepId>#<attempt>" | "run#wallet": "invalid_output" | "budget" }`), and `incomplete: true` while the
host could not answer in full.

- **`runPost` is the only writer and a true recompute.** It reads the run's step rows and the run row together under
  the row's lock (one transaction), asks the source for the sessions of every agent step (`stepSessions({ runId,
  stepId })`: every attempt, every fallback, found from the step key, not from a handle that a failed attempt clears),
  and **replaces** `sessions` and `events`. Nothing merges, so nothing stale survives (an event for an attempt that is
  no longer the last, a step that is gone) and nothing counts twice: a re-delivered hook, a resume that re-attaches to
  the same session, a lost document rebuilt by a second `runPost` all give the same record. The counters come from
  session messages, not from the tool events the host reports, so a re-attach re-emitting every event cannot double
  count. There is no `stepPost` hook: the journal row has everything it would say.
- **A host that cannot answer in full never costs a count and never fails the hooks.** Steps are asked together, at most
  `PROBE_CONCURRENCY` (4) at a time. A step answered completely is replaced. A step answered partly, or not at all
  (the agent server restarting), keeps the entries an earlier answer wrote, and per session the fuller entry wins
  (counters only grow, so a shorter read never lowers a count); the document says `incomplete: true`. `runPost` does
  not throw for it: a redelivery would turn one restart into five failed deliveries at 2 s apart, re-run the other
  hooks, delay the usage projection, and the run span is finalized from the first delivery anyway. Instead the span
  carries `agw.friction.incomplete`, and **the host's daily friction job recounts the incomplete runs of its window**
  (fewest attempts first, newest first among equals, at most 20 per tick, through `frictionRecounter`, the same code
  `runPost` runs) before it computes rates. A complete answer replaces the step and clears the flag. Each recount by the
  job that still comes out incomplete counts one attempt (`recountAttempts`); after `MAX_RECOUNT_ATTEMPTS` (3) the
  document says `incomplete: 'gave-up'` and the job leaves the run alone, so a run that keeps failing neither blocks
  the cap nor is retried forever. Merging keeps the larger of the counters that only grow; `nudgesMissed` can fall (a
  late note that landed), so it comes from the newest answer.
- **Known gap: retried attempts are invisible.** The journal keeps only the last attempt of a step, so a schema miss on
  an attempt that a retry then overcame is not counted (its session's tool counters are). The runtime has no
  per-attempt hook.
- **Re-asks.** A re-ask is the same incident as the schema miss that caused it: only the `invalid_output` failure
  counts, and a `<id>:reask` step adds nothing. When the scorer work's `ctx.continue` re-asks inside one step and the
  second answer passes, no step fails and nothing is counted; that miss is not visible at this layer.
- **The two money rules are recognised by message prefix** (`WALLET_REFUSAL_PREFIX`, `RUNAWAY_CAP_PREFIX`), because
  the middleware package cannot import `limits`. `packages/host/test/friction.test.ts` builds the real error and
  fails if the prefixes drift.
- **The source is a port.** `platformMiddleware({ friction })` takes a `FrictionSource`; the host passes the OpenCode
  host's. Without one only step outcomes are counted. The database work of `runPost` is retried like every other
  post-hook write.
- **Order.** `friction` must come before `record` in the list (the record reads the finished document); a test pins it.
- **Totals on the run span** as `agw.friction.*` attributes. The usage row's `raw.friction` carries the whole document.

### Spans

| Span | Parent | Attributes |
|-|-|-|
| `agw.run <workflow>` | the caller's `traceparent`; else a root in a trace derived from the root run id; a child run hangs under its parent's fan-out step span | `agw.workflow.id`, `.version`, `agw.run.id`, `.root_id`, `.parent_id`, `.resumed`, `.status`, `agw.purpose`, `agw.fingerprint`, record totals (`agw.tokens.*`, `agw.cost.usd`, `.unpriced_calls`, `agw.tool_calls`, `agw.run.wall_ms`), `agw.error.*` (`agw.error.answer`: the failure is an answer, `annotateRun`; its run and step spans carry kind and message but no error status and no `error.type`, `packages/hyperdx/README.md`); on `cap.web.fetch` runs `agw.web.host` (hostname only), `agw.web.leg` (the leg that answered), `agw.web.cached`, `agw.web.blocked`; on `cap.hdx.query` runs `agw.hdx.tool`, `agw.hdx.env`, `agw.hdx.is_error` (the tool answered an error) |
| `<METHOD> <route>` (kind `SERVER`, `serverSpan`; the run host opens one per request) | the caller's `traceparent`, else a root. A run it starts is its sibling under the caller's span; with no `traceparent` the run is in another trace | `http.request.method`, `http.route` (the operation's path template, `unmatched` for any other path), `http.response.status_code`; from 500 an error status and `error.type` = the status, unless the failure is an answer (`agw.error.answer` set on this span: a failed direct capability call); what the operation sets itself (`setAttributes`): `POST /review/covered` sets `agw.review.*` (`packages/host/src/review/README.md`, Coverage) |
| `agw.step <id>` | its run span | `agw.step.id`, `.kind`, `.attempt`, `.replay`, `.status`, `agw.tokens.*`, `agw.cost.*`, `agw.tool_calls`, `gen_ai.request.model` (one model), `opencode.session.id` (agent steps, from `StepPostArgs.handle.sessionId`) |
| event `tool.pre` / `tool.post` | its step span | `agw.tool.name`, `.call_id`, `.error` |

- **Admission span id** is derived from the run id (`admissionSpanId`). A resumed run opens a new span in the same
  trace, linked to it (`agw.link: admission`). The process that was stopped ends its open spans with
  `agw.suspended`.
- **Steps without `stepPost`** (a cancel cleanup ended them, or an infra error left the run) end with their run:
  `agw.step.status` `cancelled`, or `error` with an error status; never `agw.suspended`.
- **One run span per process.** A `runPost` re-delivered in the process that already ended the run's span (a hook
  threw on the first delivery) is a no-op for telemetry; the last 10,000 ended runs are remembered.
- **No open span** at `runPost` means one of three things: a re-delivery in another process, a run cancelled while
  pending, or a run refused before telemetry's `runPre`. A short span carries the outcome (`agw.run.outcome_only`),
  linked to the admission span.
- **`telemetry.traceparent(runId, stepId)`** gives the step span's W3C header. The OpenCode host sends it on every
  request, so OpenCode's `http.server` spans join the step (S2 §5). The host also wires it as the runtime's
  `stepTraceparent`, so a model call inside a step sends it and the gateway's span hangs under that step.

## Flush contract

The middleware does not install process handlers. Signals and crashes belong to the host:
`installLifecycle` (`packages/host/src/lifecycle.ts`) shuts down on the first SIGTERM or SIGINT (a second one exits at
once) and on an uncaught exception (exit 1), with an unref'd backstop timer; the host's shutdown calls
`telemetry.shutdown()` (open spans end as suspended, flush, provider shutdown) through `platform.close()`. Without that
call, spans still queued are lost on `process.exit`, on a natural exit and on SIGTERM (S2 flush matrix).

- **Bounded.** Every flush and shutdown is capped at `flushTimeoutMs` (default 5 s). A timeout is logged.
- **Span text is redacted.** Error messages and tool errors on spans have bearer and basic credentials, `sk-` keys,
  `name=value` and `name: value` pairs whose name contains key, token, secret or password (`api_key=`, `IU_API_KEY=`,
  `GITHUB_TOKEN=`, `password: …`), a whole `Authorization:` header value (any scheme) and the same names as JSON
  strings (`"token": "…"`, plus `"authorization"`) replaced (the one table is `redactSecrets` in `@agent-workflows/capabilities`), and are capped at 500 characters;
  the journal keeps the full message.
- **Diagnostics.** OTel's `diag` logger is process-global: installed once, it forwards to the most recently
  constructed `Telemetry`'s logger and is unhooked at its shutdown. One `Telemetry` per process is the shape.
- **Never silent.** A failed export is logged with its span count by the exporter wrapper. Spans the batch queue
  dropped are counted (ended minus exported minus failed) and logged at the next flush. OTel's own diagnostics go
  to the same logger at `warn`.
- **Receiver is env.** The default exporter is OTLP http/protobuf, configured only by the standard env.
  - Local: `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319` (unauthed loopback).
  - On the mini (every deployed process): the host agent's loopback receiver, `http://127.0.0.1:4417`, no key; it queues on disk and holds the ClickStack key.
- **S2's open question, answered.** On Bun 1.4.3, `exporter-trace-otlp-proto` 0.300.0 reads
  `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` itself.

Packages, pinned exactly: `@opentelemetry/sdk-trace` 3.1.2, `exporter-trace-otlp-proto` 0.302.0,
`core` 3.1.2, `resources` 3.1.2, `api` 1.10.0. Hosts that want an active context add `context-async-hooks`
themselves. The hooks don't wrap step bodies, so this package parents every span explicitly.

## Usage outbox

`UsageOutbox.flush()` projects finished steps of finished runs (`argo_synced_at is null`) into rows of
`usage.records` and writes them, with the run's `usage.sessions` row, through the `UsageTransport` port. Production is
`pgUsageTransport`: the `usage` schema of the `shared` database on the mini, role `usage`, connection string
`USAGE_PG_URL` (never logged). usage-tracker owns that schema (`migrations/pg/`, `docs/usage-schema.md`); this package
never creates or alters it. Argo no longer receives usage rows.

**No row for what the gateway records.** Every LLM call passes the inference gateway (`docs/gateway.md` §Callers),
which writes one `usage.records` row per request with the run's attribution (`run_id`, workflow, step, purpose, repo,
`project_raw`, workspace): it is the only writer of token-priced inference rows. The outbox therefore writes a row only
when `callerRecords(model)` (`@agent-workflows/routes`) holds: a table model the gateway cannot price (priced per
minute, per character or per image, or on a wire outside the gateway's text wires; they reach the gateway with
`x-agw-usage: caller`, which writes no row), or a charge that never passes the gateway (`tavily-search`,
`tavily-extract`). Every other label is the gateway's and writes no row: text models in or outside the table, models an
arm's patch names, provider echoes of any shape, `sonar`, free zero-cost labels (`direct`, `cache`, `context7`, ...), and
the model-less `unknown` remainder. The rule is an allow-list on purpose: a label nobody listed is the gateway's rather
than counted twice. So a
step mixing a prep call and TTS writes the TTS row only, and a text-only run writes no record and no session. Skipped
steps are still claimed and marked synced, so none stays pending. The run record, spans and cost roll-ups keep every
call; only the `usage.records` projection is filtered.

- **After the record.** Only steps of runs whose `runPost` was delivered (`post_hooks_at`), so `raw` carries the
  run's wall time, trace id and friction.
- **No journal transaction spans a write.** A batch is claimed in one statement (`for update skip locked`, a random
  `argo_claim` token, `argo_claimed_until`), written outside any transaction in chunks of up to 500 rows (the claim is
  renewed before each chunk), then marked synced where the token still matches. Racing flushers never write the same
  claimed step; a crashed flusher's claim expires (2 min); a mark that matches fewer steps than claimed is warned.
  (The `argo_*` column names are the journal's, from before the sink moved.)
- **One transaction per chunk, in the usage database.** The run's session is upserted first, then each record, so a
  record never exists without its session, and a refused row rolls the whole chunk back.
- **Idempotent.** Both tables are upserted on their unique keys, `(source, source_id)` and
  `(source, source_session_id)`, and the `DO UPDATE` carries `WHERE ... IS DISTINCT FROM`: a re-post of identical
  rows writes no new tuple. A rescored run (regression, drift) puts its steps back into the outbox and the re-post
  updates `raw` in place; a session grows its `first_ts`/`last_ts` over all steps ever written (`least`/`greatest`).
- **Own pool, small.** `pgUsageTransport` has its own pool of 2 (the `usage` role's connection limit of 10 is shared with
  usage-tracker), and the outbox its own journal pool, so a slow or hanging usage database cannot starve the record's
  writes. A write that does not answer in `postTimeoutMs` (30 s) counts as transient; the pool's statement timeout is 20 s.
- **The database cancels a write the outbox gave up on.** Inside each write transaction `set local` (via `set_config`)
  sets `transaction_timeout` and `statement_timeout` to `writeTimeoutMs` (default 15 s) and `lock_timeout` to half of
  it, so a write that would outlive its claim aborts server-side instead of committing stale `raw`/scores over a newer
  flusher's rows. The outbox refuses a `postTimeoutMs` that does not exceed the transport's `writeTimeoutMs`.
- **Connection health.** `begin` is inside the `try`; a failed rollback, a connection error (SQLSTATE class 08), operator
  intervention (57P: a terminated backend, a shutdown) or any FATAL error releases the client as broken (destroyed, not
  pooled). A checked-out client carries an `error` listener, so a connection the server ends mid-write is a failed write,
  never an uncaught event.
- **Lock order.** A batch upserts its sessions sorted by `source_session_id`, then its records sorted by `source_id`, so
  concurrent flushers (host and audio process) take row locks in one order and cannot deadlock each other.
- **Transient vs permanent.** A row the database refuses is permanent: SQLSTATE class 22 (data exception, e.g. a
  duration that overflows `integer`) or 23 (constraint violation), or a row that cannot be built. The batch is then
  written step by step and only the bad step is quarantined (`argo_error`, logged, counted in
  `FlushResult.quarantined`); the rest keep flowing. Everything else is transient and releases the claim and backs
  off (5 s doubling to 5 min): a refused connection, a timeout, a deadlock, a shutdown.
- **Poisoned row outside 22/23.** A database answer that is about a row rather than the path (a function raising
  `P0001`, a statement timeout on one bad row) is counted per step (`runId:stepId`, in memory) each time a batch
  containing the step fails with it. Once a step reached `maxStepAttempts` (default 3), the batch is written step by
  step: healthy steps are marked, a step that fails alone with such an answer is quarantined. Counters reset when the
  step is written and cover only the latest failing batch. Network errors, client timeouts, connection loss (08, 57P),
  authentication/missing table (28, 3D, 42), deadlock/serialization (40), resources (53) and lock timeouts (55) never
  count: an outage quarantines nothing. A step that fails alone is quarantined only if the database took another step
  of the same batch in that pass (or the batch was that one step); when every step fails alone (a saturated database
  timing out each write), the flush backs off and quarantines nothing. Authentication (class 28), a missing database
  (3D) and a missing table or function (42, the schema is not migrated) are transient too but logged as errors, since
  they need a human; they are never quarantined.
- **Version guard.** `raw.scoredAt` is the run's `scored_at` (`toISOString()`). The upsert only overwrites when the
  stored `raw.scoredAt` is not newer, so two flushers sharing a journal cannot write a stale `raw.scores` after a
  newer one (precision is milliseconds).
- **Requeue.** After the cause is fixed, one statement puts quarantined steps back; the next flush writes them:
  `update <schema>.steps set argo_error = null where argo_error is not null and argo_synced_at is null [and run_id = '<id>']`.
  `make verify` prints a `verify: WARN:` line while any step is quarantined.
- **Close.** `outbox.close()` refuses new flushes and stops the drain after the batch in flight; `platform.close()` calls it
  before closing the pools, and closes the usage pool it created from `USAGE_PG_URL`.
- **Crash after the write.** The rows are written again; the upsert absorbs it.
- **No usage, no row.** Only steps with tokens, a positive cost (`cost > 0`; a free step records 0) or a failed call
  (`usage_by_model` with a `failed` list) are outbox candidates (the `steps_usage_outbox_failed` index); of
  those, a model the gateway records is no row (above).
- **Scores ride in `raw.scores`** (`runs.scores`: the inline gate verdicts, and `final` once the run is scored),
  never as top-level fields. `raw.scorePass` and `raw.scoreError` make the final score explicit: a scorer error is
  `scorePass: null` with `scoreError: { kind: 'scorer' | 'infra', message }`, never a fail.
- **Machine id.** `AGW_MACHINE`; unset, the host name with a logged warning. It is an attribute of the row, not part of
  its key: a changed name does not duplicate a row.
- **IU key label.** `billing` = `api_key`. `api_key` = `personal` for every call through the gateway, which holds only
  the personal IU key; NULL for `CALLER_CHARGES` (`tavily-search`, `tavily-extract`), paid with Tavily's own key, so no
  IU budget counts them. agw reads no `IU_KEY_ID`. The journal's `runs.iu_key`
  column stays, unwritten and unread (no migration), so a rollback to a release that stamps it still works. It is never
  in `raw`.
- **A required deploy secret.** `scripts/launch.sh` builds `USAGE_PG_URL` from the `USAGE_PG_PASSWORD` ref in `.env.tpl`
  and does not start when it does not resolve (exit 1, from `secrets-run`) or is empty (exit 78), like every other ref there: a deployed host never runs without the outbox. Seed
  the ref (`dotfiles-private/headless.refs`, `make secrets-seed`) before the deploy that needs it; it is seeded on the
  mini. Only an embedder that builds the platform itself with no `USAGE_PG_URL` and no transport runs with the outbox off
  (one warning at start; the steps wait in the journal).

### Deploy overlap and rollback

The outbox has no marker of its own: the journal's `argo_synced_at` / `argo_claim` columns are the only synced marker, and
the sink behind them changed from Argo's HTTP endpoint to `usage.records`. What follows from that:

- **Stop the previous host before the new one flushes.** Two releases flushing at once would write through two different
  sinks. `make deploy` already stops and then starts; do not run a second host by hand beside it.
- **Steps pending across the switch to gateway-written rows.** A step still pending when this rule shipped follows it:
  its text-model rows are not written (the gateway did not see those calls, so they have no row anywhere). The outbox
  drains within seconds of a run finishing, so none was expected at the deploy.
- **No replay to Argo on rollback.** Rows written to `usage.records` after this release are marked synced in the journal.
  A rollback to a release that posts to Argo will not send them there; they stay in `usage.records` only.
- **Before this release.** Steps marked synced earlier reached `usage.records` only through usage-tracker's Argo backfill
  (insert-only: later score updates to `raw` did not follow). Steps quarantined with `argo_error` before the switch
  reached neither Argo nor `usage.records`. Count them read-only with
  `select count(*) from <journal schema>.steps where argo_error is not null and argo_synced_at is null` (journal schema
  `agw`; on 2026-10-30 the count was 0). If it is not zero, once the cause is fixed put them back with
  the statement under **Requeue** (all, or add `and run_id = '<id>'` for one run); the next flush writes them to `usage.records`.

| Run record / step | `usage.records` | Note |
|-|-|-|
| — | `source` = `agent-workflows`, `grain` = `session` | a step is a whole agent loop of many requests, never one message; session grain also keeps price tiers off (they apply to a single request) |
| run id, step id, model | `source_id` = `<runId>:<stepId>:<model>` | one row per step and model (`usage_by_model`) only if `callerRecords(model)`; usage reported without a model is the remainder, `unknown`, never a row |
| a failed call (`Usage.failed`) | `source_id` = `<runId>:<stepId>:<model>:failed:<n>`, `outcome` `error` | one row per failed call, same filter; no tokens, cost 0 (the model's row holds what was billed), NULL when the model has no row and has unpriced calls; `raw` carries `route`, `status`, `audioSeconds` |
| model | `model_raw` = `model` | agw ids are already normalized |
| step start (`steps.started_at`) | `ts` | |
| step finish − start | `duration_ms` | a step longer than an `integer` of milliseconds (about 24.8 days) is refused and quarantined |
| tokens input / output / cache read / cache write / reasoning | `input_tokens` = input − cache read − cache write, `output_tokens` = output − reasoning, `cache_read_tokens`, `cache_write_5m_tokens`, `cache_write_1h_tokens` = 0, `reasoning_tokens` | **additive contract**; agw cannot split cache writes by TTL, so all of it is 5-minute |
| cost | `cost_reported_usd` = what agw measured, NULL when the usage could not be priced or any call of that row was unpriced | never a placeholder 0, never a partial sum: `usage.cost` adds the priced calls only, so a row with `unpricedCalls > 0` (its model's count; the unsplit remainder row the step's count minus the models') posts NULL and `usage.compute_cost` prices it from the tokens. A split stored without per-model counts reads the step's figure |
| — | `cost_usd`, `cost_source`, `price_id` | from `usage.compute_cost(...)` in the same `INSERT`: the reported cost wins, else the price tables, else NULL / `none` for an unknown model. Pricing is never reimplemented here |
| step failed/cancelled, or run `invalid_output` | `outcome` = `error` (else `ok`) | |
| project, workspace | `project_raw` (verbatim), `repo`, `workspace` | `repo` is the project only when it is a plain SourceRoot directory slug and the run is not declared `work` (work projects live under IuRoot, whose `iu/<dir>` namespace is usage-tracker's); else NULL. `workspace` only as declared |
| model | `billing` = `api_key`, `api_key` = `personal` (NULL for Tavily), `account` = NULL | the gateway holds only the personal key; Tavily is not paid through it |
| — | `lane` = `agw_workflow`, `lane_detail` = `{ workflow, step, caller, purpose }` | the run has no route of its own, so none is named |
| run id | `run_id`, and `session_id` of the run's `usage.sessions` row | |
| — | `machine` = `AGW_MACHINE` (else the host name, warned) | an attribute, not part of the key |
| run id, step id, root id, purpose, fingerprint, trace id, session id, tool calls, unpriced calls (the row's own), run outcome, run wall ms, scores, friction | `raw` | the table has no columns for them |

`usage.sessions` gets one row per run: `source` = `agent-workflows`, `source_session_id` = `run_id` = the run id, lane
`agw_workflow`, `lane_detail` = `{ workflow, caller, purpose }`, `billing`, `api_key` (that of any row with one), `machine`, `repo`, `model` (the
earliest row's, set once), and `first_ts`/`last_ts` over its steps. A child run is its own session; no parent link is written.

**Why normalise.** Provider usage is not additive. `output` includes reasoning, `input` includes cache reads and
writes. `reasoning_tokens` is billed on top of `output_tokens`, so an unnormalised row counts reasoning twice
(`test/usage-rows.test.ts`).

## Token effect / cache effect

- **None at runtime.** (The friction counters read session messages after a step ends; they never write into a session.) The middleware adds no model-visible text and no tokens. Every hook runs outside the agent
  session.
- **Cache reads are recorded.** They stay visible (`tokens_cache_read`, `cache_read_tokens`), so a prompt-cache
  regression shows up as a fingerprint's falling cache share.
- **Cache writes are recorded.** They have their own bucket end to end (`Tokens.cacheWrite`, `tokens_cache_write`,
  `cache_write_tokens`), so a prompt that keeps rewriting the cache shows as write volume, not as fresh input.
- **Scores cost no tokens here.** They are read from the run row; a re-post after an after-the-fact score is one more
  usage upsert per step, no model call.
- **A fingerprint change is expected to cost a cold cache once.** It means a changed `AGENTS.md`, skill, route or
  OpenCode version, and a changed prompt head misses the provider cache. Compare cache share by fingerprint before
  calling a prompt change cheaper.

## Tests

Real Postgres through the runtime's test support (`AGW_TEST_PG_URL`, a throwaway schema per file). Concurrency
runs through every test, never a single run. `usage-pg.test.ts` additionally needs an admin connection
(`USAGE_TEST_PG_URL`, set by `scripts/test-env.sh` on its private cluster and by CI) and applies the vendored copy of
usage-tracker's migrations (`packages/testing/README.md`); without the connection it skips, the reason in the suite's
name and on stderr. Under `make usage` (part of CI's `make check`) that fails the run instead. Only the generated scratch name `usage_test_<random>` ever
reaches DDL.

| File | Covers |
|-|-|
| `platform.test.ts` | 18 concurrent top-level runs with a fan-out: run record, fingerprint, purpose, span tree; `runPost` re-delivery; `wall_ms` null for a never-started run; a fingerprint source blip retried; resume of 5 runs in a second "process" keeps the admission fingerprint and links a new run span in the same trace |
| `usage-outbox.test.ts` | the outbox against an in-memory sink: 24 concurrent runs (72 runs incl. children), two racing flushers, an outage then recovery: every row exactly once, none lost; a hanging sink with 24 concurrent runs: every record written, no connection held; poison rows quarantined; `runPost` gating; backoff; machine id |
| `usage-pg.test.ts` | the real `usage` schema in a scratch database (usage-tracker's migrations applied as they are): first post (record and session), idempotent re-post (no new tuple), rescored re-post updates `raw`, unknown model cost NULL / catalog model priced by the tables, a refused row quarantined alone, a down database then recovery, a session spanning two batches, a write stalled on a row lock aborting server-side at its deadline (nothing committed after the lock frees), a terminated backend destroying its pooled connection |
| `usage-write.test.ts` | `writeBatch` against a recording client: sessions and records issued sorted by key, the deadlines set inside the transaction, a failing statement / `begin` / rollback and whether the client is marked broken; the `postTimeoutMs` > `writeTimeoutMs` guard |
| `friction.test.ts` | the document on every run, session sums and the highest repeat, every session of a step, a lost document rebuilt, `runPost` as a true recompute (stale events and steps gone, re-delivery changes nothing), `invalid_output` and re-ask steps, wallet refusal and runaway-cap failure, a failing or partial probe (incomplete, earlier entries kept, redelivered and completed), bounded probe concurrency |
| `telemetry.test.ts` | steps ended without `stepPost`, session id from the handle, redaction, the diag sink |
| `fingerprint.test.ts`, `opencode-usage.test.ts`, `usage-rows.test.ts`, `usage-caller.test.ts` | pure: stability, each input changes the hash, the OpenCode conversion, the additive projection and the row mapping (incl. no reported cost for a row with unpriced calls; no row for what the gateway records: a prep-plus-TTS step writes the TTS row, a text-only step none, `tavily-search` and a model outside the table keep theirs) |

The OpenCode message fixtures are shaped from the measured sources S2 points at, not from S2 itself. Every S2
prompt wedged, so it captured no session. The sources are usage-tracker's live-schema message and agent-gateway's
v2 probe (`test/fixtures/opencode-messages.ts`).
