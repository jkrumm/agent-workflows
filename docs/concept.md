# agent-workflows: platform concept

**TLDR.** `agent-workflows` is a fresh monorepo. It replaces agent-gateway, research-gateway and audio-gateway in a hard rewrite. The unit is the **workflow**: typed in and out, versioned, evaluated. Every workflow runs inside the same middleware, so journaling, cost, telemetry, spend gates and scoring are global standards, not per-service code. Claude Code and Hermes reach the platform through one `agw` CLI, and chrome-devtools is the only MCP left. The factory (`software-factory`) runs on top of this.

**Where to look:** workflow shape §3, middleware §4, porting a skill or a Hermes path §10, phase order §11.

> **v3.25, 2026-12-25:** routes no longer register by directory: the list in `packages/routes/src/rates.ts` is the one place a group is registered (§Retro log). Narrows v3.8 for routes; workflows and eval suites still register by directory.
> **v3.24, 2026-12-25:** docs brought to the code, no design change: §3 the API is `defineWorkflow` (the `continue` call names its step), §4 the OpenCode server exports no spans, §5 the fingerprint's inputs, §10 the migration table is gone (§Retro log). No decision reversed.
> **v3.23, 2026-12-25:** §4 Control: `steer` is removed; `cancel` and the concurrency limit stay (§Retro log). No decision reversed: nothing in production ever sent a steer.
> **v3.22, 2026-12-25:** docs brought to the code: the review v2 and v3 designs and three factory-judge eval write-ups are deleted (§Retro log). No decision reversed.
> **v3.21, 2026-12-20:** §10 prose: `prose-gate` judges a new text with no original, `prose-polish` is a sheet, a fresh writer and the gate, `prose.write` has no fallback, and `agw prose`, `prose-critique`, the `prose.review` route and the writer brief are deleted (§Retro log). No decision reversed: the owner chose the fresh writer subagent on 20 December, and the rewrite never ran on the platform for a Claude Code session.
> **v3.20, 2026-12-19:** §8 Stack: Bun 1.5.0 formats, lints and typechecks (`bun fmt`, `bun lint`, `bun check`); `oxfmt` leaves the install, `oxlint` stays for the Effect lint only (§Retro log). Owner decision; v3.12's choice of linter and formatter carries over, the runner changes.
> **v3.19, 2026-12-16:** §3 a deploy drains synchronous door requests (§Retro log). Runs still need no drain.
> **v3.18, 2026-12-01:** §8 a shell agent's commands run under a macOS sandbox profile it names (`packages/opencode-host/README.md` §Shell sandbox; §Retro log). Narrows v3.2's accepted risk.
> **v3.17, 2026-11-16:** docs brought to the code, no design change. N8: the wallet gate's launch pause (`AGW_WALLET_PAUSED_UNTIL`, default 2026-11-02) is removed; the spend check is the only gate.
> **v3.17, 2026-11-03:** review v1 deleted (§Retro log). Review is the v4 host operations (`agw review prepare|request|submit|dispose|status|route|covered`, no LLM in agw): the `review` workflow, its angle agents, router, adversary and synthesis, OCR, react-doctor, the `review.*` routes, the legacy eval harness and `agw eval import` are gone. The v3.16 command rule stays: it is the CLI contract, argv-safe and tested, and a future parent command without positionals needs it; reverting it would be churn for no gain. No decision reversed.
> **v3.17, 2026-11-09:** docs brought to the code, no design change. §4: the host's `installLifecycle` owns signals and flush, not a middleware `installFlush` (deleted, unused). Usage outbox: a step that fails alone with a row-specific database answer is quarantined; `raw.scoredAt` versions the `usage.records` upsert; a 429 `insufficient_quota` is a provider-balance failure; a failed fallback no longer rethrows the primary's balance error.
> **v3.16, 2026-11-03:** command rule relaxed (§Retro log): a command may sit below a shorter one when the shorter declares no positional arguments. Wave 9 (review v4) needs `agw review prepare|submit|…` under the `review` workflow. No decision reversed.
> **v3.15, 2026-11-03:** docs brought to the code, no design change.
> **v3.14, 2026-11-02:** the gateway as built (`docs/gateway.md`, `packages/gateway`). It is a lean process on 127.0.0.1:7794, not a `bootProcess` one: no journal Postgres, runtime or OpenCode on the path every LLM call takes, one bundled file. A local SQLite ledger is its outbox, at-least-once into `usage.records` with idempotent upserts and quarantine, so a Postgres outage loses nothing and the meter survives a restart. A deploy restarts it only when its build hash changes. Why: the process every call depends on must depend on nothing else, and an unrelated deploy must not cut streams. One departure from v3.13: the gateway is the only writer of token-priced inference rows, not of all of them. It cannot price a minute of audio, a character of speech or an image, so those calls say `x-agw-usage: caller` and agw's outbox keeps writing them, along with charges that never pass the gateway (Tavily). agw itself holds no provider key: the API secret authenticates its calls as caller `agw`, and OpenCode gets a door token that opens the gateway only. Two seats stay on GPT by design: `review.adversary` is the cross-family critic and `podcast.write`'s tool loop speaks only the OpenAI dialects. The process shape, the ledger and the build-hash restart are owner-accepted (Wave 2 close-out); the rest are Wave 3 lead decisions, named in its close-out. One decision narrowed, none reversed.
> **v3.13, 2026-11-01:** an inference gateway (`docs/gateway.md`), a third process: every LLM call from the mini goes through it, Claude calls spend the subscriptions' monthly API credit first (one Console org per subscription, soonest-expiring first, then IU), and the gateway is the only writer of inference usage rows. agw's seats move to Claude to spend the credit. Owner decision, 2026-11-01; built in `docs/waves/PLAN.md` Waves 1–4. No decision reversed.
> **v3.12, 2026-10-30:** toolchain: oxfmt formats and `oxlint` (`.oxlintrc.json`) lints, no second linter or formatter (§Stack); owner decision, no decision reversed.
> **v3.11, 2026-10-30:** §5 usage projection as built for the shared usage schema: the outbox writes `usage.records` / `usage.sessions` in Postgres (`USAGE_PG_URL`) instead of posting to Argo's HTTP `POST /usage/records`; the outbox, claim and quarantine machinery are unchanged, the sink is the seam. No decision reversed (N6 holds: the platform is still the system of record, Argo just no longer receives usage).
> **v3.10, 2026-10-29:** capabilities may be `internal`: callable by workflows in-process, not exposed over HTTP or the CLI (first: `overview.classify`).
> **v3.9, 2026-10-29:** §12.6 flipped by the owner: `dispatch` is unused, so agent-gateway retires completely in P6 (its `agw-legacy` CLI included) instead of shrinking to `dispatch`.
> **v3.8, 2026-10-29:** P4a as built: audio in its own process with an OpenAI-compatible TTS/STT door (per-caller tokens), `image`, `podcast` and `triage` ported; workflows, eval suites and routes register by directory. Owner directions: review never runs on Max (agent-gateway's Max fallback removed, its review refuses), review OCR off unless `AGW_REVIEW_OCR=1`, routes are not pinned to EU. No decision reversed.
> **v3.7, 2026-10-29:** P3b as built (§2, §10; `docs/research/2026-10-29-wave7-ports.md`, all four pre-registered rules passed). The tool gate is one host-wide module that every agent's workflow opens with its own tool set; a grant cannot map a mutating capability. `otel` is one OpenCode agent querying HyperDX through the gate with the read-only `hdx.*` capabilities (raw SQL, webhook reads and writes are CLI-only through `agw hdx write --commit`); a finding is grounded only when it cites a query id of this run that returned rows. `brain` is a shared agent (vault search and read through the gate) with `agw brain` as its workflow, on Haiku 5.5 EU with no provider fallback: private notes never leave the Anthropic EU route. `diagram` hydrates in a short-lived child process from the pinned npm Excalidraw (no CDN at runtime) and returns the document; the host writes no caller path. `prose` is two commands: `agw prose` (lint, cross-lab review, a writer brief) and `agw prose-gate` (the keep gate, no model); the rewrite runs in the calling session on Max. No decision reversed.
>
> **v3.6, 2026-10-29:** research's design picked by numbers (§11 P3, `docs/research/2026-10-28-research-three-way.md`). The workflow is one OpenCode agent with the platform's web tools behind the tool gate (arm A-yolo), not research-gateway's code-led pipeline and not an agent driving it: on 28 golden questions × 3 runs, supported citations +0.19 over the pipeline (CI 0.07..0.32), golden level, ~5× cheaper and ~4× faster on standard questions; the focused profile never beat yolo (D4 holds). The grounding rule moved into code for every arm and stays. A follow-up continues a finished report (`--follow-up <runId>`). §8: research runs in the host process, not its own: the in-process pipeline that justified one is gone, and a full 28-case pass moved the host by +45 MB RSS and ~3 % CPU. No decision reversed.
>
> **v3.5, 2026-10-29:** review angles by depth (§4 route table). A review the caller asks to run at `depth: deep` runs its angles on route `review.angle.deep` (Sonnet 5.5 EU); every other review, a router-chosen deep included, stays on Haiku `review.angle`. Why: Wave 6's experiment on the 20 paired cases (recall 0.017 → 0.13, located +0.09, precision 0.10 → 0.50, cost per review $0.057 → $0.54, wall unchanged); ~10× the angle spend is an opt-in under N8, never a cheap router's call. The run fingerprint lists both angle routes (it is taken before the depth is known), and the `plan` step records which one a run used. No decision reversed.
>
> **v3.4, 2026-10-28:** scorer API as built (§3, §6). `ctx.continue` takes a literal step id like every step (`ctx.continue('research:reask', draft, feedback)`, named `<stepId>:reask[:<n>]` so the friction counters see it; the §3 example omits it), and `from` is the earlier agent step's output or its id. A scorer is an object (`version`, optional `reference` schema, `score(input, output, ctx)`), not a bare function, so the version and the reference schema travel with it; an LLM-judged sub-score goes only through the `judge` it receives, never on the inline path unless the scorer opts in. Regression replays `$AGW_EVAL_DIR/<workflow>/cases.jsonl` (cases are private, Wave 4), and an eval arm is a fingerprint plus the run's extra input, because an input such as `angleVariant` changes behaviour without changing the fingerprint. `agw eval run` answers the plan and an estimate unless `--yes`. No decision reversed.
>
> **v3.3, 2026-10-28:** per-route fallback on provider balance (§4 Money). A route may carry a `fallback` (a full route spec, resolved and overridable like the primary; model ids stay in the route table). A call refused for provider balance (HTTP 402, or 503 "Insufficient Balance") runs once on it instead of failing; an OpenCode step whose turn was refused before it did anything reopens once on it; review answers a typed `needs-human` / `spend` result with `degraded: "provider_balance"` when even that fails. Why: DeepSeek's IU balance ran out (Wave 3 retro; 503 "Insufficient Balance" until ~09:10 on 2026-10-28) and every review and check on it failed; the owner chose to pay for a fallback model (GPT-6.1 Terra, medium) over failing. Review's OCR child became an internal workflow (`review.ocr`, no command). No decision reversed.
>
> **v3.2, 2026-10-28:** §8 OpenCode wedge risk resolved (file-watcher boot; OPENCODE_DISABLE_FILEWATCHER=1); the OpenCode host (`packages/opencode-host`) enforces it and re-attaches across server restarts. One shared server and IU key for every agent stays an accepted risk carried from agent-gateway (a shell-capable agent can read anything the user can); shell is denied unless an agent opts in. No decision reversed.
>
> **v3.1, 2026-10-27:** Wave 1 verdicts folded in: S1 own journal (§3, §12.4), S2 telemetry and the Argo projection (§4, §5), S3 stack and P0b store (§8), the OpenCode wedge risk (§8). No decision reversed.
>
> **Status: concept v3, 2026-10-27. Canonical here** (moved from dotfiles `docs/agent-workflows/`). Supersedes dotfiles `docs/factory/design/gateways.md` (concept v2) for
> the platform. The factory (TDD v2.4) is **deferred** and gets re-planned around this setup.
> **Inputs:** owner voice note dotfiles `docs/factory/feedback/2026-10-27-owner-voice-note-platform-first.md`
> and the chat that followed; `docs/research/2026-10-27-{deepseek-harness,setup-inventory}.md`; the
> 2026-10-26 research and spike 7 cited in concept v2.
> **Status: built, P0 to P6 done 2026-10-30. Canonical here.** §12 is resolved (owner 2026-10-27: name, Postgres, budget; the rest are my defaults).

## 0. Principles

- **The optimal outcome over the plan.** The plan is a hypothesis. When a spike, an eval or a phase shows a better shape, the concept gets a new version that says why. We migrate to it cleanly: the superseded path is deleted, no compatibility shim stays behind, no half state survives a phase.
- **Every phase ends with a short retro:** what we learned, and whether this page still holds.
- **Round over fast.** A phase is done when its callers work well on the new path, not when the code exists.
- **Limits teach, they don't interrupt** (D5, §4).

## 1. Decisions

Carried from concept v2 (still hold):

| # | Decision |
|-|-|
| D2 | No MCP. chrome-devtools stays until a browser CLI exists |
| D3 | Cheap models may draft (review findings, otel explanations); the caller re-derives |
| D4 | Yolo by default; `profile: focused` is an opt-in quality lever |
| D5 | Per-run budgets, turns, steps and wall time are report-only and feed self-improvement (§7). Only runaway caps, far above normal, stop a run (§4) |
| D6 | Agents run code; artifacts come back as `[{path, kind}]` |
| D7 | Capability layer in-house, not Mastra |

New on 2026-10-27:

| # | Decision |
|-|-|
| N1 | **Platform first.** The factory waits and is re-planned on top |
| N2 | **Warden off now**, as its own step (P0), not inside a factory wave |
| N3 | **Hard rewrite in a fresh repo.** Old services freeze (fixes only) and keep running until each workflow is cut over, then they are deleted. No code is migrated; behaviour is, through eval sets |
| N4 | **Workflow is the unit.** "Station" and "engine" are retired (§2) |
| N5 | **Middleware wraps every workflow and every step** (§4) |
| N6 | **The platform is the system of record for its own runs.** The usage projection lands in the shared `usage` schema in Postgres (v3.11; Argo no longer receives usage); usage-tracker keeps only runtimes outside the platform |
| N7 | **otel needs no MCP.** HyperDX has an HTTP API; `/otel` already uses it |
| N8 | **IU budget is tight.** The wallet gate refuses a workflow declared optional-expensive while IU 30-day spend ≥ $400; none declares it today. The rebuild spends what it needs, tagged `purpose=build` for visibility, without a cap of its own |
| N9 | **Postgres on the mini is a maintained instance**, not a dev mirror: the vps repo's local Postgres grows prod-like roles, schemas, backups and upgrades (P0b). agent-workflows first; the factory and Argo later |

## 2. Vocabulary

| Term | Meaning |
|-|-|
| **workflow** | the unit: `id`, typed `input` and `output`, a `run` procedure, a scorer, an eval set. Called as `agw <workflow>` |
| **step** | one journaled unit inside a run. Four kinds: `code`, `effect` (a step with an outside effect and an idempotency key), `agent`, `workflow` |
| **agent** | a reusable definition: `AGENTS.md`, skills, route. Several workflows reference the same agent (`brain` serves research and podcast) |
| **capability** | a typed function defined once, exposed as import, HTTP and CLI. Used by code steps directly and by agents through `agw` |
| **run** | one execution of a workflow; owns a run record (§5) |

A former "station" is a workflow with one agent step. A former "engine" is a workflow that is mostly code steps. The distinction was never about the thing, only about the ratio.

## 3. A workflow

The API is `defineWorkflow` (`packages/runtime/src/workflow.ts`) with the `Ctx` type in `packages/runtime/src/types.ts`: `ctx.agent(id, spec)` runs an agent step; `ctx.continue(id, from, prompt)` re-prompts the same agent session as a new step, where `from` is an earlier value or step id. The shape is the owner's: prepare → agent → score → nudge → finish → post-process.

```ts
export default defineWorkflow({
  id: "research.report",
  input: z.object({ question: z.string(), depth: z.enum(["standard", "deep"]) }),
  output: Report,
  scorer: reportScorer,
  async run(ctx, { question, depth }) {
    const plan = await ctx.step("plan", () => caps.decide({ question, options: PLAN_OPTIONS }));
    let draft = await ctx.agent("research", { prompt: brief(question, plan), output: Draft });
    const verdict = await ctx.score("gate", draft);
    if (!verdict.pass) draft = await ctx.continue("revise", draft, verdict.feedback);
    const title = await ctx.step("title", () => caps.title({ text: draft.body }));
    return { ...draft, title };
  },
});
```

- **Journal.** Each step's result is stored under `(runId, stepId)`. After a restart or deploy, the run resumes at the first unfinished step. Completed steps are not re-run.
- **Agent steps re-attach.** An agent step's durable handle is its OpenCode session id. A restarted workflow process re-attaches to the session instead of re-prompting.
- **Effects need keys.** A step with an outside effect (send, publish, write) carries an idempotency key derived from `(runId, stepId)`. No recovery can prove an interrupted effect didn't happen.
- **Bounded runs only.** A workflow run lasts seconds to tens of minutes. Anything that lives for days, such as a factory Issue, is an entity state machine that *starts* workflows, never one long run. This is the lesson behind rejecting DBOS for the factory. It does not argue against durable steps here.
- **Failure split** (from DeepSeek Harness): a failing step is fatal. A failing child workflow in a fan-out returns `null`, and the parent decides.
- **Our own journal, decided by S1** (`docs/spikes/s1-runtime/REPORT.md`): two Postgres tables, `runs` and `steps` keyed `(run_id, step_id)`, a lease per top-level run held as a Postgres advisory lock (released the moment the holder's connection dies, no heartbeat; the lease needs its own connection budget and fencing, `docs/spikes/s1-runtime/REPORT.md` §Wave 2 must), children driven by their parent's step. It passed every kill and deploy scenario. DBOS strands in-flight runs on a code change unless the old version drains them; Vercel Workflow's Postgres world fails a run with `CORRUPTED_EVENT_LOG` when a step is inserted before recorded ones, and after a mid-step crash leaves it behind a job lock graphile-worker expires only after 4 h.
- **Replay is by step id, so a deploy needs no drain:** SIGTERM, restart, continue on the new code. The rule that keeps this safe: **a change to a step's meaning or output shape takes a new step id.** `runs.version_started` and `version_finished` show which runs crossed a deploy. Step ids are literals; fan-out adds an index.
- **Door requests are drained.** A synchronous door request (the audio and image doors: an OpenAI-compatible call whose client holds the connection) cannot resume: a cut one is lost to its caller. On SIGTERM a process refuses new requests with a retryable 503 and lets the door requests in flight finish, up to 45 s, before it closes the runtime (launchd kills a user agent 60 s after SIGTERM). The long wait is `make deploy`'s: up to 180 s for none in flight before it restarts, while requests are still served. One port and one launchd label mean the next process cannot listen while the old one drains.
- **Re-attach order:** create the session, journal its handle, then prompt; on resume, a handle with a prompt sent waits, a handle without one prompts (the send checks the session's messages first), no handle opens a new session.

## 4. Middleware

The workflow author writes `run`. Everything below belongs to the platform and is the same for every workflow.

| Layer | Workflow level | Step level |
|-|-|-|
| Contract | auth, input/output validation (one re-ask, then `invalid_output`), idempotency key | output schema for agent steps |
| Durability | journal, resume, re-attach | step result stored, effect keys |
| Record | run record with fingerprint (§5) | step timing, tokens, cost, tool calls |
| Telemetry | one OTel span per run, `traceparent` accepted | child span per step |
| Money | budget report; **runaway cap** (far above the workflow's normal, e.g. 10× its p95); **wallet gate** for optional expensive work at admission, never mid-run | cost from `usage.cost` |
| Control | cancel, concurrency limit per workflow | step timeout, retry policy |
| Quality | scorer sampling on production runs | friction counters (§7) |

Interception points follow DeepSeek Harness's taxonomy, before and after each run, step and tool call: `run/pre`, `step/pre`, `tool/pre`, `tool/post`, `step/post`, `run/post`. The spend gate that review once hand-built is one middleware rule that protects every workflow.

**Telemetry, as proven by S2** (`docs/spikes/s2-telemetry/REPORT.md`):

- Packages: `@opentelemetry/sdk-trace` 3.x with `exporter-trace-otlp-proto` and `context-async-hooks`, http/protobuf. `sdk-trace-base` is the dead 2.x line. Context nests across `await` on Bun without explicit parents.
- The host owns signals: `installLifecycle` handles SIGTERM, SIGINT and uncaught exceptions and its shutdown calls `telemetry.shutdown()` (open spans end as suspended, flush). Without that flush, spans are lost on exit and on SIGTERM. Export failures and dropped spans are logged, never silent.
- Receiver is deployment config, not code: the unauthed loopback `:4319` locally, the authed tier (`OTEL_EXPORTER_OTLP_HEADERS` from `secrets-run`) for anything leaving the host.
- The OpenCode server exports no spans (`OTEL_SDK_DISABLED=true`, `packages/opencode-host/src/server.ts`). **Tokens, cost and tool calls come from the OpenCode message API**, not from spans; spans are for latency and joining, linked by `opencode.session.id` on the step span.

## 5. Run record and fingerprint

Every run writes one record: workflow id, input hash, output, outcome, wall time, steps, tokens (input, output, cache read, reasoning), cost, tool calls, friction counters, scores, trace id.

The **fingerprint** is a hash over (`packages/middleware/src/fingerprint.ts`):

- the workflow code version, the OpenCode version and the run's arm (when it has one)
- the host's session policy (when the run has one)
- for each agent it runs: its files (`AGENTS.md`, `agent.json`, skills, plugins, active learnings) and its route (model + effort)

The route of a single model call is not in it.

"Did the change help?" becomes a query: score, cost, latency, tokens and tool calls grouped by fingerprint.

**Usage projection (S2, sink moved in v3.11; narrowed in v3.14: the gateway writes token-priced inference, one row per request, and what follows holds for the calls agw prices itself and for charges outside the gateway).** One `usage.records` row per agent step and model in the shared usage schema (usage-tracker owns the DDL: `migrations/pg`, `docs/usage-schema.md`): `source` `agent-workflows`, `source_id` `<runId>:<stepId>:<model>`, grain `session`, lane `agw_workflow` (`hermes` when Hermes is the caller) with `lane_detail` `{workflow, step, caller, purpose}`, step start as `ts`, plus one `usage.sessions` row per run; run-level facts (fingerprint, scores, friction, trace id) ride in `raw`. Cost is `cost_reported_usd` (what agw measured, NULL when unpriced) and the database's `usage.compute_cost` makes it final. Two rules the projection must hold:

- **Tokens are normalised to the additive contract** before the row (input minus cache read and cache write, output minus reasoning); provider usage is not additive, and getting it wrong double-counts reasoning.
- **Rows leave through an outbox** (a sync column on the step row, retried by the host; it is still named `argo_synced_at`, `packages/middleware/src/usage.ts`, though the sink is Postgres `usage.records` since v3.11), because the platform is the system of record and the usage database may be down. Both tables are upserted on their unique keys, so a re-post (after a crash, or a rescore) is free. No usage-tracker collector reads the platform's OpenCode store (P4 order).

## 6. Evals

One scorer per workflow, used three ways:

1. **Inline gate:** the `ctx.score` step that decides whether to nudge the agent.
2. **Regression:** `agw eval run <workflow>` replays `eval/cases.jsonl` against the current fingerprint. A change to code, prompt, skill, route or OpenCode version must not lose.
3. **Drift:** sampled production runs are scored after the fact.

`agw eval compare <workflow> --a <fp> --b <fp>` answers model, effort and prompt questions with numbers: better, cheaper, faster, fewer tokens, fewer tool calls. Eval replays spend IU money under N8.

Eval sets today: research-gateway has 28 regex-checked golden questions. Eval sets: every module that declares a suite (`packages/host/src/workflows/*/module.ts`); where a suite finds its cases: `packages/host/src/workflows/eval/README.md`.

## 7. Self-improvement

Three tiers, cheapest first:

1. **Friction counters, every run, no LLM:** schema re-ask, over budget, repeated identical tool call (nudge at 3, 5, 8 — DeepSeek Harness), tool error, a follow-up the user had to ask. A threshold breach per workflow opens an Issue with the runs as evidence.
2. **Retrospective workflow, weekly per workflow:** samples run records and transcripts and finds:
   - code the agent keeps writing → a capability
   - recurring mistakes → `AGENTS.md` or skill
   - tool pain → CLI change

   Output: proposals as Issues, never edits.
3. **Fixes land as PRs behind the eval gate.** Nothing rewrites itself in place.

Learned facts ("this shop blocks at TLS") go into a per-agent learnings store and are read back on the next run — reversible and immediate. The same retrospective later points at Claude Code sessions: per-repo setup, skills, basalt-ui, alerts. The factory, when it exists, owns the Issues.

## 8. Runtime and deployment

- **Everything on the mini.** email-gateway may stay on the VPS and consume the shared packages.
- **Agent steps run on one OpenCode server**, one location directory per agent, compiled outside any repo. Otherwise an ancestor `AGENTS.md` leaks in.
- **Processes by deploy unit, not per workflow:** one `host` process (light workflows, capabilities, HTTP API), plus own processes for heavy in-process pipelines (audio). Research runs in the host (v3.6): its agent loop runs on the shared OpenCode server, and the host only serves the tool gate and web reads. A heavy pipeline gets its own process so its deploy and its memory spikes never touch review.
- **Store:** Postgres, the matured mini instance (N9, §12.2). Since P0b: database `agent_workflows` with its own least-privilege role, nightly backup to the HomeLab that ends in a restore drill on exact snapshot counts, a minor-upgrade target, a heartbeat probe; the whole-DB `sync-from-prod` is gone. Runbook: vps `docs/mini-postgres.md`.
- **Stack (S3,** `docs/spikes/s3-stack/REPORT.md`**):** oRPC 1.x with zod 4 for every route and capability, because only oRPC calls one definition in-process (`call`) through the same validation and middleware as HTTP, which is what "import, HTTP and CLI from one definition" (§2) needs. `x-cli` rides on each procedure's `spec` callback behind one helper; the CLI generator maps oRPC's typed `code` to exit codes and dereferences `$ref`. Handlers stay plain functions of `(input, ctx)` so the framework coupling stays in the procedure layer. Toolchain: `bun test`, `bun fmt`, `bun lint --type-aware` and `bun check` from the one Bun that `packageManager` pins; `oxlint` with `effect-tsgo` for the Effect lint; all pinned exactly.

### OpenCode stays the agent runtime

DeepSeek Harness is a reference only (`docs/research/2026-10-27-deepseek-harness.md`). Why not the runtime:

- Node 24 only.
- Pre-1.0, with announced breaking changes.
- stdio-only server.
- Its workflow engine has no journal, resume or budget — our middleware would still be the point.
- Its default session-log upload to DeepSeek rules out running it unconfigured.

Taken from it:

- the event taxonomy (§4)
- "model-visible means logged"
- the repeat-tool nudge
- the failure split
- a "token effect / cache effect" note in every package README
- the provider wire rules for our cheap routes (the Claude and GPT tiers, `packages/routes/src/table/_shared.ts`; originally DeepSeek's): pass reasoning back verbatim, never edit history, append system and tool changes instead of rewriting the head, record cache-read tokens

**OpenCode wedge (S2), resolved:** it was not a hang. On the first request for a directory, 2.0.32 boots one file watcher per ancestor directory, one after the other, and answers nothing for that location until the last is up: 2.5 s to over 150 s on a loaded host, against S2's 45 s ceiling; SIGTERM is not acted on until the boot ends (`docs/spikes/opencode-wedge/REPORT.md`). The fix is `OPENCODE_DISABLE_FILEWATCHER=1` in the server env (boot 38 ms median, 54 of 54 trials prompted). The host (`packages/opencode-host`) sets it in its env allow-list on every server it spawns, probes liveness with `GET /api/info` (2 s guard) on a tick, and on three misses SIGTERMs, SIGKILLs after a grace and restarts on the same port and store; a wait in flight re-attaches by session id and resumes a cut-off turn with one appended synthetic note, never a second prompt. Liveness of a session stays the idle watchdog (no new session message for N minutes means wedged; never a turn or wall-clock cap). One server serves every agent and holds only the gateway door token of the caller `agw-opencode` (no provider key; `packages/opencode-host/src/config.ts`), an accepted risk carried from agent-gateway. The shell tool is denied unless an agent's definition opts in, each of its commands runs under the agent's macOS sandbox profile (writes, network, signals and credential files closed; a shell still reads the user's other files), and the server runs with its own `HOME` and an env allow-list.

## 9. The `agw` CLI

Generated from each process's OpenAPI document plus an `x-cli` extension per operation (spike 7 runner, 536 lines). Every workflow and capability appears without hand-written CLI code.

Contract (ADR-004, proven in spike 7):

- machine output by default
- unknown flags exit 2
- exit codes 0–10
- typed error line
- long runs exit `pending` with the exact resume command
- offline `agw schema`

## 10. Claude Code and Hermes target picture

Moved to the `agw` CLI (P5, 2026-10-29); no MCP gateway tool is left. What each skill calls is in the skill.

## 11. Order

All phases (P0 to P6) were done by 2026-10-30; the table is in git history.

| Phase | Builds | Caller moved / deleted | Gate |
|-|-|-|-|
| **P0** | warden off: the checklist in dotfiles `docs/factory/tdd/10-surfaces.md` §What is switched off, and when; Kuma and HyperDX alerts go raw to Slack | warden lane, Hermes shim and skill, warden LaunchAgents | `make doctor` green, no caller of warden left |
| **P0b** | the mini's Postgres (vps `compose.dev.yml`) matured: roles and schemas through `setup-postgres.sh` as on the VPS, nightly backup to the HomeLab, a restore drill, upgrades by make target, a heartbeat component; database `agent_workflows` with its own role. Whole-DB `sync-from-prod` is retired in favour of per-schema `pg-sync-schema`. The stray brew `postgresql@18` default instance is resolved | — | restore drill passes; `make doctor` green |
| **S1, S2** | spikes, about a day each: workflow runtime (§12.4), telemetry (run span + step span into ClickStack, record in the usage schema) | — | a written verdict each |
| **P1** | repo, workflow runtime, middleware, run record, route table with effort, capabilities, CLI generator, OpenCode host; review and check ported incl. depth gating and the OCR gate | `/check`, `/review` skills; agw MCP `check`, `review` | review and check eval sets built and not worse than the old service on findings, cost, wall time |
| **P2** | scorers, `agw eval run/compare`, friction counters, first retrospective — on review, the biggest IU spender | — | one model or effort question on review answered with numbers |
| **P3** | research (the three-way comparison picks the design), otel, brain, diagram, prose | `/research`, `/otel`, `/excalidraw-diagram`, `/prose`; research-gateway MCP | research golden set held; otel cost per query recorded |
| **P4** | audio pipeline and TTS/STT door, image, podcast; usage projection into the `usage` schema; usage-tracker trimmed | `/podcast`, `/img`, Hermes TTS/STT; usage-tracker's platform collectors | one episode produced end to end on the new path |
| **P5** | Claude Code and Hermes slimmed (§10); narratives and overview ported | agw MCP server, research MCP registration in the Makefile | CLAUDE.md and skills reference no MCP gateway tool |
| **P6** | retire research-gateway and audio-gateway; agent-gateway retires completely (v3.9) | old repos archived | `make doctor` and architecture map clean |
| **then** | factory re-plan on this base | — | — |

## 12. Decisions resolved 2026-10-27

Owner-decided:

1. **Name:** repo `agent-workflows`, CLI stays `agw`, today's becomes `agw-legacy`.
2. **Store:** Postgres — the matured mini instance (N9, P0b).
3. **Budget:** spend what is needed, no separate cap; runaway caps only (N8, §4).

Defaults I set (open to a flip, revisited at each phase retro):

4. **Workflow runtime:** our own journal on Postgres (S1, 2026-10-27; §3). Vercel Workflow and DBOS TypeScript measured and rejected on deploy and crash behaviour.
5. **Processes:** `host` (research included), `audio` and the gateway; split more only on evidence.
6. **`dispatch`:** unused, not ported; agent-gateway retires completely (v3.9).
7. **Factory in the same monorepo:** decided at the factory re-plan; bias yes.
8. **email-gateway:** stays on the VPS, consumes the packages, moves last or never.
9. **"agent"** means an OpenCode agent definition here, not a Claude Code subagent; the context disambiguates.

## Retro log

One entry per phase: what we learned, what changed on this page, and why.

### Wave 1 — Foundations (S1, S2, S3, P0b, scaffold), 2026-10-27

- **Learned.** The starting bias held on evidence: our own journal (163 lines, 1 dep) is the only
  runtime that survives a redeploy without a drain. DBOS parks in-flight runs on any code edit, and
  Vercel corrupts its event log when a step is inserted. Replay by step id makes "a changed step
  meaning takes a new id" a load-bearing authoring rule. The one-definition capability contract picked
  oRPC by itself. OpenCode telemetry is a join aid; tokens come from its message API. A single-run
  spike harness hides concurrency bugs (the lead's read found a journal pool deadlock at 20 runs).
- **Changed.** v3.1: §3, §4, §5, §8 and §12.4 detailed; no decision reversed. Agent-step liveness is
  the idle watchdog, not a ceiling.
- **Risks carried.** OpenCode 2.0.32 wedged on every prompt in S2 (6/6): isolate before the OpenCode
  host is built (Wave 3, first step).
- **Spend.** IU ≤ $1.35 (research $0.64, review $0.68), reconstructed from a time window: the legacy
  gateways cannot tag `purpose=build`. The new platform tags it natively from Wave 2.
- **Does the page hold?** Yes.

### Wave 2 — Core runtime (P1a), 2026-10-28

- **Learned.** Lead reviews on Max caught what single-run tests cannot: a lease released while a
  detached step body still ran, and an outbox posting before its run record existed. Live verification
  caught what 257 green tests did not (a route with neither provider cost nor rate); "cost unknown,
  never 0" made it visible. The OpenCode "wedge" was a 45 s ceiling against a 30–109 s file-watcher
  boot: a ceiling shorter than a slow-but-healthy phase reports a hang (D5 holds). One owner per
  package per round kept cross-package changes conflict-free.
- **Changed.** Nothing on this page; lease fencing (lock plus `lease_token`) and `toolPre` refusal are
  implementation detail in the package READMEs. §8's wedge risk is resolved; Wave 3 rewrites it.
- **Friction.** Max accounts out of room for 45 min (`rd fan` paused, never spilled); a UI modal
  silently swallowed four `rd say` messages.
- **Spend.** IU ≤ $2.67 (reviews), reconstructed from a time window; the new runtime already
  persists `purpose` on every run.
- **Does the page hold?** Yes.

### Wave 3 — CLI, agent host, deploy tooling (P1b), 2026-10-28

- **Learned.** Fixing the host↔CLI HTTP contract in the briefs let both build in parallel; the only
  drift was a contract gap (reserved flag names) caught in review. Lead reads on Max again found what
  gateway reviews missed: a 30 s client abort on synchronous calls, a pin timer dropping eviction
  protection on long turns, a deploy that overwrote the live tree with no rollback (now release
  directories with rollback). The secrets path is a deploy's critical path: request 1Password items at
  the start of a wave, while the owner is awake. Sweeps across repos need an explicit "never push to a
  work remote" rule. A lead ending its turn on a background shell stalls the fleet.
- **Changed.** §8: the OpenCode wedge is resolved (file-watcher boot), and the shared OpenCode server
  credential is an accepted, documented risk (v3.2 note).
- **Not done.** The deploy: blocked only on the owner's 1Password item; carried into Wave 4.
- **Friction.** All three Max accounts near their limits; the lead paused an hour at a 5-hour reset.
  IU/DeepSeek balance ran out mid-wave.
- **Spend.** IU ≈ $2.31 + earlier rounds on reviews (upper bound, shared gateway).
- **Does the page hold?** Yes.

### v3.3 — provider-balance fallback, 2026-10-28

- **Learned.** An empty provider account is a routing fact, not a run failure: one classifier (402, 503 "Insufficient Balance", and since v3.13 Anthropic's 400 "credit balance is too low") and one fallback per route keep review and check working while DeepSeek is out; the in-session `/code-review` is the last resort, typed so callers branch on it.

### Wave 4 — Review and check cut over (P1c), 2026-10-28

- **Learned.** A recorded corpus is not a baseline: legacy's own rerun recovered none of its recorded
  blockers, so ten paired cases on the same trees said more than nineteen against records. Eval sets
  need a reproducibility check before they judge anything (now a Wave 5 step). Each fix round needs its
  own review: a round-3 fix introduced two regressions. Deep gateway reviews (~$2 each) added little once
  their cross-family critic was dead; lead reads on Max kept finding what tests and gateways missed.
- **Changed.** Per-route fallback on provider-balance failures and an in-session degrade for `review`
  (owner direction, IU constrained); the IU key label on usage rows. Callers moved: `/check`, `/review`;
  agent-gateway's MCP `check` and `review` deleted.
- **Friction.** The DeepSeek provider behind IU ran out of balance; interim evals ran on the Athena team
  key. A worker ended its turn on a background shell (one `rd say` fixed it). The merge train flakes on
  timing under load.
- **Spend.** IU ≈ $11 on gateway deep reviews before the owner stopped them, plus eval runs on the team key.
- **Does the page hold?** Yes. P1's gate (review and check not worse) is met.

### Wave 5 — Evals and self-improvement (P2), 2026-10-28

- **Learned.** An experiment that changes nothing is still an answer: neither a caller instruction nor
  a read-only git shell moved review findings (3 arms × 20 cases, inside noise; the grep tool already
  covers it). Text-matched shell allowlists are no boundary (three escapes found by reading one), so
  OpenCode sessions now deny webfetch, websearch and subagent by default. The eval tooling paid off at
  once: one `run` + `compare` was the cleanup's regression check and exposed that the fingerprint
  ignored `agent.json`. Fix rounds converge when the lead asks for a design change instead of patching
  findings one by one. A gate that reads only the mini hid a red CI for a whole wave.
- **Changed.** Deny-by-default agent sessions; `agent.json` and the base policy in the fingerprint.
- **Friction.** Host load from parallel fleets (40–200) forced reruns of every merge; a host-wide
  `pkill` by a lead may have hit another fleet's test run (kills are scoped to a PID from now on).
- **Spend.** Team key ≈ $4.64; personal key for deploy verification only.
- **Does the page hold?** Yes. P2's model/effort question moves into Wave 6 (Sonnet angles).

### Wave 6 — Research (P3a), 2026-10-29 (v3.5, v3.6)

- **Learned.** A rule fixed before the first live run turned the verdict into a query: pure agent, yolo
  beat the code-led engine on supported claims (+0.185) at a fifth of the cost and a quarter of the
  wall time, golden level held (420/420 runs). D4 (yolo by default) holds on numbers. Sonnet review
  angles raise recall from 0.017 to 0.13 at 9.4× cost, so they run only for caller-asked deep reviews
  (v3.5). Deleting an experiment's columns is a migration hazard: expand/contract for anything a
  rollback target writes. Sleep-as-synchronisation is a flake class under load. A red CI hid behind a
  mini-only gate for a wave; the train now gates on CI.
- **Changed.** v3.5: review angles routed by depth. v3.6: research is one agent with web tools in the
  host process. Callers moved: `/research`; research-gateway's MCP deleted.
- **Spend.** Team key $26.13 (the comparison $12.57, the Sonnet experiment, the port's regression).
- **Does the page hold?** Yes; the engine design in §11 P3 is superseded by numbers, as §0 intends.

### Wave 7 — otel, brain, diagram, prose (P3b), 2026-10-29 (v3.7)

- **Learned.** Four rules written before any run made four verdicts queries; the one gap was an
  unstated aggregation (per item vs mean), so rules now name it. Shared registry files are the merge
  train's bottleneck: five parallel ports collided on almost every rebase. Design changes beat patch
  rounds again (run-cost, otel). Live use found what fakes did not (`--format plain`, stale CLI help).
  Workers follow input-box suggestions: three ran `agw review` against the owner direction.
- **Changed.** v3.7: P3b as built — `hdx` a capability over HyperDX HTTP, a shared tool gate, `brain`
  shared by research and otel, prose's rewrite in the calling session. Callers moved: `/otel`,
  `/excalidraw-diagram`, `/prose`; their MCP tools deleted.
- **Spend.** Team key ≈ $0.44 (evals $0.41); personal ≈ $0.50 (three unwanted reviews, verification).
- **Does the page hold?** Yes. Registration by directory is next (Wave 8, first).

### Wave 8 — Audio, image, podcast (P4a), 2026-10-29 (v3.8)

- **Learned.** A pre-registered live criterion caught what every unit test passed: two best-effort env
  misses (`BRAIN_DIR`, notify) failed the first episode loudly. Best-effort steps need a live criterion,
  and a port sweeps the legacy launch env by name. A JSON shape in a doc or skill is checked against a
  real run before use. Owner directives mid-wave (OCR off, review off Max, the refusal) landed as one
  small change each with a live probe as proof. Registration by directory removed the merge collisions
  of Wave 7.
- **Changed.** v3.8. Callers moved: `/img`, `/podcast`, Hermes TTS/STT, iris (audio, `decide`,
  `triage`, review). Old paths closed: agent-gateway review (refuses), iris's gateway adapters (deleted).
- **Friction.** `/code-review` forked into the main checkout again; a detached worktree fixes it.
  `rd say` to a busy lead queues, so the mother saw state late.
- **Spend.** Team key ≈ $6.1, personal ≈ $0.02, plus TTS/image vendors for two episodes.
- **Does the page hold?** Yes.

### Wave 9 — Usage (P4b), 2026-10-29

- **Learned.** Verify before building: the Argo projection already held to $0.0001 and needed no work.
  A security review changes the design, not just the diff (the audio port also served the host API);
  applying nothing live before review made the owner's later "no bridge" a clean unwind. A shared model
  id is a hidden coupling between routes; only a review reading the untouched caller caught it. A
  calendar criterion ("one week of overlap") is stated as such, never rounded.
- **Changed.** No region pinning; review's Requesty hops moved; usage rows carry caller and project;
  reasoning counted once. Callers moved: usage-tracker's research-gateway collector removed.
- **Spend.** Small; the unpriced backfill ($13.56) is a correction of earlier rows, not new spend.
- **Does the page hold?** Yes.

### Wave 10 — Claude Code and Hermes slimmed (P5), 2026-10-29 (v3.9, v3.10)

- **Learned.** Verify before building held again (Argo, iris needed no port). Security reviews changed
  designs (`internal` capabilities, host env leaks), not only diffs. A script that decides to close tabs
  needs every guard re-read at close time; a dry run on the live fleet is the cheap last gate. Rendered
  configs (OpenCode agents) drift from their source silently, so sweeps include render targets.
- **Changed.** v3.9: dispatch is unused, agent-gateway retires completely. v3.10: `internal`
  capabilities. Callers moved: global CLAUDE.md and skills, Hermes scripts and skills, statusline,
  overview, modelpick; agent-gateway's MCP server deleted; warden archived.
- **Friction.** Leftover worker tabs in other workspaces cost the owner manual cleanup; tabs now close
  at merge and the reaper closes merged fan tabs.
- **Does the page hold?** Yes. P5's gate (no MCP gateway tool referenced) is met.

### Wave 11 — Retire and hand over (P6), 2026-10-30

- **Learned.** A retirement inventory must ask what the replacement itself depends on (agw's OpenCode
  build lived inside agent-gateway) and must read the old service's access logs: they found a live owner
  device (MacWhisper) and dated every last call better than any code sweep. Observers go first (monitors
  and alerts deleted before the stops, so nothing paged). Retired services leave state outside their own
  directories; the stop checklist names it. Read every `make doctor` row, not the summary.
- **Changed.** All three gateways retired and archived, data kept and backed up; P6's gate is met.

### Final retro — the whole plan, 2026-10-30

- **Outcome.** Eleven waves in about 3.5 days. Every repetitive agent job (review, check, research, otel,
  brain, diagram, prose, image, podcast, audio, triage, decide, overview, narrative) runs as a workflow
  on this platform, verified live; Claude Code, Hermes and iris reach it only through `agw` and the
  audio door; the three gateways are retired with their data kept.
- **What carried it.** Pre-registered decision rules turned every comparison into a query (research's
  design, the review experiments, each port's parity). Lead reads on Max found what tests and gateway
  reviews missed in nearly every wave. Live verification after each deploy found the gaps fakes hid.
  Rotating leads at ~60 % context with a written handoff kept quality flat across 24 lead contexts.
- **What it cost.** IU: about $70 on the team key (mostly evals) and well under $20 personal; the
  legacy gateway reviews before Wave 4 cost more per week than the whole rebuild's evals. Max: the three
  accounts ran at their limits twice (one 3-hour pause), never spilled.
- **What to change next time.** Gate merges on CI from day one; put the caller inventory (incl. access
  logs) into Wave 1, not Wave 8; close worker tabs at merge from the first wave; keep the main checkout
  out of every `/code-review`. Owner directions mid-run (parity only, IU limits, no EU pinning, OCR off,
  review off Max, no argo bridge, dispatch unused) each landed as one small change; the plan header kept
  them standing.
- **Does the page hold?** Yes, as v3.10. The factory re-plan starts from `docs/factory-input.md`.

### Usage sink moved to the shared usage schema, 2026-10-30

- **Learned.** The outbox kept its shape: only the transport seam changed (HTTP to Argo to a Postgres
  transaction), so claim, backoff and quarantine needed no change. Session grain is the honest one for a
  step; the database prices a row (`usage.compute_cost`), so agw's measured cost is only the reported
  value, NULL when unknown. A step the database refuses (SQLSTATE 22/23) is the new permanent case.
- **Changed.** v3.11: §5 names `usage.records` / `usage.sessions` as the sink; `ArgoOutbox` is `UsageOutbox`,
  `ARGO_URL`/`ARGO_API_SECRET` no longer carry usage (Argo keeps the overview push and the podcast notice),
  `USAGE_PG_URL` is built by `scripts/launch.sh`. The journal's `argo_*` column names stay (a rename needs a runtime migration).
- **Does the page hold?** Yes, as v3.11.

### Track T — one formatter, one linter, 2026-10-30

- **Learned.** The previous linter's gate was warn/info-level for everything the code actually violated, so the oxlint rules that
  hit existing code stay `warn` and never fail `make check`; the rest are `error`.
- **Changed.** v3.12: Stack line names oxfmt and oxlint only; no other page content moved.
- **Does the page hold?** Yes, as v3.12.

### v3.13 — inference gateway planned, 2026-11-01

- **Learned.** The monthly Claude API credit (Ultra $200, Max $100, per linked Console org) has no balance API, expires
  per billing cycle and isolates prompt caches per org. So the router meters itself, spends the soonest-expiring pool
  first and binds sessions to a pool. Off-the-shelf routers miss either the budget (CLIProxyAPI, Bifrost at key level)
  or byte-exact passthrough and our usage schema (LiteLLM, CLIProxyAPI); what agw already has covers most of it.
- **Changed.** v3.13; PLAN Waves 1–4 ahead of review v2; the direct `anthropic` wire of the eval foundations becomes
  the gateway's `/anthropic`.
- **Does the page hold?** Yes, as v3.13.

### Gateway Wave 1 — spike and registry, 2026-11-01 (v3.13)

- **Learned.** Byte-exact passthrough keeps the 1h prompt cache and costs no measurable TTFT; OpenCode and Hermes both
  carry a per-session header, so attribution needs no join. The real find: a funded credit org refuses
  Claude-Code-shaped requests with the drained-org 400, which would have drain-marked healthy pools; spikes that probe
  refusal paths pay off. The cost API lags 20–70 min, not the documented 5. The Admin API works on one-person orgs.
- **Changed.** Six corrections in `docs/gateway.md` (step 0 for Claude-Code-shaped requests, `decompress: false`,
  `(caller, session)` binding with `x-session-affinity`, `analytics/cost` in cents, `cycleDay: null` = rolling 31 days);
  `isBalanceFailure` knows Anthropic's 400; the `platform` registry in dotfiles.
- **Process.** Close a worker as soon as its PR is reviewed, or the factory re-wakes its parent on every idle tick; one
  merge train per repo (~10 min per `make check`); sequence probes that depend on another worker's traffic.
- **Does the page hold?** Yes, as v3.13; the corrections live in `docs/gateway.md`.

### Gateway Wave 2 — Gateway, 2026-11-02

- **Learned.** Every test and four review rounds passed a gateway whose rows held 0 cache tokens: Claude 5.5 usage carries
  `output_tokens_details`, so the tee read it as OpenAI. Only a check against the stored row found it. On the spend path
  `agw review --deep` and `/code-review high` found largely disjoint issues; both are worth running there.
- **Changed.** Release `b25aac5`, gateway on 7794 (7793 is the software-factory server's). Departures from the first
  `docs/gateway.md`, owner-accepted: a lean process instead of `bootProcess`, a SQLite ledger as the outbox, build-hash
  restart. They reach this page as v3.14 in Wave 3's version note.
- **Process.** Fixtures come from a real response; `make verify` checks the stored row. A brief that names a port runs
  `lsof` first. Shell and SQLite tests want a Linux run before the train (GNU `mktemp`, SQLite `-wal`). The process table,
  not an agent's report, says what runs: two leads were resumed side by side and one believed in trains that were gone.
- **Does the page hold?** Yes; v3.14 records the shape as built.

### Gateway Wave 3 — Callers move, seats onto Claude, 2026-11-02

- **Learned.** Live checks on the stored rows found what every test and review passed: IU's GPT and Gemini rows unpriced
  with provider-prefixed model ids, 247 zero-token catalog rows, and a double count between the gateway and agw's outbox
  that only a join of both writers by `run_id` showed. The dogfooded reviewer itself was broken by a react-doctor schema
  change until a real PR hit it.
- **Changed.** Release `3e6026e`. v3.14: the gateway writes token-priced inference only; media priced per minute,
  character or image stays on agw's outbox (`x-agw-usage: caller`). Seats on Claude with a GPT-on-IU fallback per route;
  `review.adversary` and `podcast.write` stay on GPT by design, `prose.review` on DeepSeek. Hermes, `oc` and modelpick
  call the gateway with their own door tokens.
- **Process.** A declared wait is not enough: a lost wake cost 3 h, so a lead follows its wait with a bounded poll on the
  thing it waits for. Each role commits only its own paths (`git commit -- <paths>`): a shared-checkout commit swept the
  lead's uncommitted concept edit. Formatters skip paths under `.claude/worktrees/`, so a worker runs them on `.` from the
  worktree root.
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 4 — Reconcile and Argo, 2026-11-02

- **Learned.** The meter and the cost report agree (iu $67.58 = $56.12 reported outside the gateway + $11.44 through it).
  Giving two repos the exact DDL let Argo build against `platform_cost` while usage-tracker was still in review. A
  worker's targeted test run hid two whole-suite failures: tests that read deployed paths under the real `HOME`.
- **Changed.** Release `2e7d5f2`. `usage.platform_cost` and closed `credit_cycles` in usage-tracker; Argo's credit payers
  and Credits tab; `make verify` runs a smoke review and checks the gateway and its door; Hermes liveness checks the
  gateway too. The gateway plan (Waves 1–4) is done; me2 waits for its keys.
- **Process.** Never merge on a `workers done` note: a worker mid-turn reads idle between tool calls. Briefs that touch
  scripts reading deployed paths ask for a run with `HOME` at an empty temp dir.
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 5 — Eval foundations, 2026-11-02

- **Learned.** "Disjoint changes" was not true at the file level; naming the owned functions inside shared files let four
  workers run at once without a conflict. The two reviewers again found disjoint defects; the native review found the
  two call sites that silently dropped the arm, the one defect that would have corrupted the review sweep.
- **Changed.** Release `bf76dc4`. Run-scoped arms (`agw eval run --arm`; `AGW_ROUTES` and `routes.json` gone), case
  replays as children of `eval.run` with tree cost, agent JSON through `submit_result`, `json_schema` on the wires, one
  model id per model and the route id on every step.
- **Process.** A worker that stops to ask about a wrong brief beats one that routes around it. A CI flake on the train's
  sha needs `gh run rerun --failed` before the train runs again. `agw review` cost scales with the diff ($1.77 on +1449).
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 6 — Claude seats, measured, 2026-11-02

- **Learned.** Credit pacing built before any arm kept the whole sweep at ~$7 of credit and off `iu`. No Opus arm beat
  Sonnet beyond the CI. Sonnet at low or medium effort spends almost no reasoning tokens in OpenCode agent steps, so its
  effort arms are nearly one arm. Review was the credit sink ($0.78 a review, $46 of it Sonnet angles); the owner's
  hotfix put `review.angle` back on Haiku ($0.077 of angles per review).
- **Changed.** Releases `61b7687` (hotfix) and `9cf9625`. Tiers `FAST`/`EASY`/`HARD`/`DECIDE` in `_shared.ts` with a guard
  that fails a route naming a model; research and otel on Sonnet medium, diagram on Haiku none, the podcast stages on
  Claude (`podcast.review.b` on Terra); eval runs keep a reserve per pool and never fall to IU. Report
  `docs/evals/2026-11-02-claude-seats.md`.
- **Process.** Start every sweep with a 3-case slice to measure the cost before planning the budget. A picks brief owns
  the tests that pin the moved routes (`git grep` the route ids first). A refactor proven by identical fingerprints
  needs only a light review.
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 7 — Usage view v7 spec, 2026-11-02

- **Learned.** Checking the live page against the rows showed the v6 view wrong in the ways that matter: credit left
  read from the lagging cost report ($100 shown, $88 real), pools projected alone although the gateway drains `iu` first,
  and agw still writing its own rows for agent steps the gateway records ($5 a day of phantom personal-key spend).
- **Changed.** Spec v7 in argo (`docs/design/usage-tracking.md`): supply, router, demand; 12 questions each with view and
  endpoint; mocks. The build waits for the owner (Wave 7b); the double rows are fixed in Wave 8.
- **Process.** A spec wave stays in one session (editorial work); grounding each number in a read-only query is what
  found the double rows.
- **Does the page hold?** Yes; the double rows contradict v3.14's writer rule and are a bug, not a design change.

### Gateway Wave 7b — Usage view v7 build (argo), 2026-11-03

- **Learned.** The new view answered its headline on day one, and the answer is no: at today's burn `iu` runs dry about
  11-03 and `me` about 11-04, so most of each cycle spills to the GPT fallbacks. Seam stubs let two frontend workers run in
  parallel; under a load of 50–100 argo's merge gate needed 30 s unit timeouts and a de-flaked fetch test.
- **Changed.** argo `6702133`: Flow and Explore replace the v6 tabs and `/usage/credits`; pace checked against the
  gateway's `/health`; Athena shown apart; rule-based insights. agw `f5b3df1`: fallbacks marked, the caller of agw recorded.
- **Process.** Give one worker the route-registration lines a parallel batch shares. A lead in another repo's checkout
  works beside a lead here when it touches this repo only through fan worktrees and asks before deploying.
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 16 — Accounting and eval import, 2026-11-03

- **Learned.** Pulling a self-contained wave forward kept the fleet useful while the review track waited; one fix (#119)
  read runs that never exist and needed a follow-up, caught only on stored rows.
- **Changed.** Release `9c34697`: `agw eval import`, failed agent steps keep their spend, `cost` null means unknown and
  free steps record 0 (migration 0016), door errors fail their run, `eval.mine`'s estimate from the label step cost.
- **Process.** Under a load of 50–100 on the mini, CI's `make check` is the merge gate.
- **Does the page hold?** Yes, as v3.14.

### Gateway Wave 17 — Review on the subscriptions (design), 2026-11-03

- **Learned.** The native `/code-review high` found a real bug that v1 had passed, and severity is its weak spot (2 real
  of 20 `important`), which a verify vote corrects. A standard review costs ~0.3–0.5 % of a Max 5x five-hour window.
  Interactive sessions are the only sound subscription path. `claude -p` and entrypoint relabels are out: a relabel reports a client that is not the one running, which the 2026-11-12 clause on misrepresenting the client rules out.
- **Changed.** a review v3 design and six spikes (git history: `docs/review-v3.md`); nothing live changed. The owner signs before Waves 9–11 are rewritten.
- **Process.** A design wave with spikes on the real host answers in hours what a desk design guesses; cap a spike's
  extra sessions (two) on a shared mini.
- **Does the page hold?** Pending the owner: review v3 would be a concept version note when signed.

### Gateway Wave 8 — Ground truth, 2026-11-03

- **Learned.** Two judges from different vendors agreed at κ 0.93 [0.85–1.00] on 100 pairs, so one judge suffices and
  the owner's labels were not needed. Credit, not tooling, limits the case count (~10–17 accepted cases a day).
  Eval commands run without `AGW_PURPOSE=eval` spent production credit until eval became the default purpose.
- **Changed.** Release `360e5f8`: ground truth by LLM consensus (labeller c, 2 of 3; judge b), the owner pack deleted,
  43 bug cases and 100 controls; `agw agents` reads the factory's fleet view.
- **Process.** Plan no owner work beyond minutes; a human check is a small sample only when an automated bar fails.
- **Does the page hold?** Yes; the ground-truth limit (LLM consensus, no human check) is stated in every report.

### Gateway Wave 20 — Review v4 papercuts, 2026-11-03

- **Learned.** The locale struck twice in one day: launchd starts processes without `LANG`, so git answered in German
  and the host misread a non-repo (Wave 19: Postgres died the same way). Any parse of a tool's English text under the
  host needs `LC_ALL=C`.
- **Changed.** agw `4bd04cc` (`agw check` green on this repo, relative `--cwd`, thread keys, in-session cancel,
  `gt calibrate` deleted, recall `minSamples`), factory `4bdc4b8` (structured 409), dotfiles `e7a1da0` (skills match
  the CLI).
- **Process.** Cross-repo claims in skill text are the lead's to check; a reviewer in one repo cannot see another.
- **Does the page hold?** Yes.

### Gateway Wave 12 — Central tiers, 2026-11-03

- **Learned.** Most of the wave was already done by earlier waves; the plan's provisional table was stale against
  measured seats and owner decisions, and the lead rightly did not apply it. Research on Haiku high: golden 28/28,
  `supported` 0.78 (Sonnet medium 0.88), so golden cases do not separate arms.
- **Changed.** agw `d781796`: tiers own the output ceiling, no route overrides its tier, guards enforce it; modelpick
  decision record.
- **Process.** A plan table written days earlier is a proposal, not an order; check it against decisions since.
- **Does the page hold?** Yes.

### Gateway Wave 19 — Review v4 follow-ups, 2026-11-03

- **Learned.** The watchdog holds live (a frozen reviewer killed after the idle window, a2 frozen → needs a human, no
  a3). The factory's 74 "unnamed" failures were a locale: launchd gives no `LANG` and Postgres 18 dies. First recall
  through the hidden path: 0/3 at light/standard, n too small to mean anything. A worker's "dead code" removal
  half-deleted a concept mechanism; the diff caught it, the report did not.
- **Changed.** agw `60a5bcd` (`agw eval recall`, given-up hidden jobs, static runaway ceilings), factory `07f2f7b`,
  dotfiles `c91898f` (cross-repo wave gate via `**Repos:**`). Mother plan commits route to no review.
- **Process.** The gate now covers every repo a wave names.
- **Does the page hold?** Yes; recall is Wave 11's open question.

### Gateway Wave 10 — Review v4 cutover, 2026-11-03

- **Learned.** The ceiling held the wave's own close-out ~1 h (me2 72 % of 5 h, me/iu 93-94 % of the week): quota is
  now the binding constraint, not credit. A hidden reviewer with no shell ignored a planted instruction and reported
  it. At deep on a 178-file deletion the reviewer skimmed until the files guard refused its reply.
- **Changed.** agw `932cb29` (v1 deleted, −13k lines; hidden transport; `covered` needs no open important), factory
  `f7ac112` (hidden reviewer, admission, ship needs coverage), dotfiles `45ea336` (reviewer agents, `/review` on v4,
  wave gate coverage). Review spends no API credit.
- **Process.** Every repo the wave touched was reviewed to clean on v4 itself; the gate checks only the plan's repo.
- **Does the page hold?** Yes; Wave 11 measures it once the ledger has two weeks.

### Gateway Wave 9 — Review v4, agw side, 2026-11-03

- **Learned.** The loop converges on its own work: round 1 deep found a real dedupe bug (3/3 votes), round 2 diff-only
  at standard came back clean in 22 s. Reviewers that background their verifiers linger on `sleep` timers; forbidding
  background work in the prompt stopped it. A lead that edits the reviewer's reply loses ledger fidelity.
- **Changed.** Release `bde7659`: `agw review prepare|submit|dispose|status|route|covered`, ledger (migration 0017),
  router with REVIEW.md frontmatter, ceiling and deep cap; REVIEW.md in five repos. No API spend.
- **Process.** A wave on Max can be reviewed by the thing it builds; `make verify`'s paid v1 smoke now blocks the
  no-API rule and goes in Wave 10.
- **Does the page hold?** Yes; `covered` must also require no open important finding (Wave 10).

### Gateway Wave 18 — Review v4 spike, 2026-11-03

- **Learned.** Asked for intent, fit and domain rules, a plain reviewer agent with context by pointer (intent, path
  history, prior findings, REVIEW.md) reached 4 of 5 known defects at deep; v1 reached 1 of 4. Opus matched Sonnet high
  at ~1.9x, so Opus is not a tier. Path rules over-route: the first cut sent 5 of 7 PoC PRs deep.
- **Changed.** Nothing deployed; spike in git history (`docs/spikes/review-v4/`), mining job paused.
- **Process.** v3 copied the article's machinery and missed its point (intent first); start a design from the owner's
  goal and the source's core question, not its mechanics.
- **Does the page hold?** Pending the owner's sign-off; quota (~25-40 % of a Max 5x week) is the open cost.

### Gateway Wave 15 — Coverage and debt, 2026-11-03

- **Learned.** Eval credit (~$0.14 an hour) gates even small suite runs; a lead waiting hours on it stalls the fleet,
  so credit-bound runs go to the next wave's first step. Gemini under `json_object` failed the schema on every call.
- **Changed.** Release `b2701de`: nightly mining LaunchAgent (46/200 at its first run, IU capped under $20); compaction
  buffer 40k with a read-only restart on the fallback; suites for seven uncovered workflows, audio scored by the host;
  test fakes in `packages/testing`; concept v3.15.
- **Process.** Close out on merged, verified code; never hold a close-out for credit.
- **Does the page hold?** Yes; open: a failed eval case scores zeros instead of erroring, compaction proven by tests only.

### Docs and small debt, 2026-11-03

- **Changed.** v3.15: stale sentences brought to the code (podcast seat, brain tier, OpenCode credential, Argo and `dispatch` leftovers, eval sets); no decision reversed.

### Command rule relaxed, 2026-11-03

- **Changed.** v3.16: the host refused any command that was the prefix of another. Now a command may sit below a shorter one only when the shorter declares no positional arguments (argv can then never be ambiguous; the CLI already resolves the longest match). Identical commands, and a shorter command with positionals, still collide. Why: review v4 adds `agw review prepare|submit|…` while the `review` workflow keeps `agw review`. No decision reversed.

### Review v1 deleted, 2026-11-03

- **Changed.** v3.17: Wave 10's last step. Every caller (the `/review` skill, the wave gate, the factory's evidence, `scripts/verify.sh` §10 as a hidden smoke review) is on review v4, so the v1 `agw review` workflow went with its 15 angle agents, the router and adversary capabilities (`/review/route` is now v4's route operation, `reviewRoute`), the `review.*` route group, OCR, react-doctor (pin, installer, Makefile targets), the legacy eval harness and `ReviewCase` reader, and the `agw eval import` arm. Kept and moved: the process helpers to `packages/host/src/process.ts` (the factory fleet uses them too), clone and scope helpers into `src/review/`. The v3.16 command rule is kept. `contextLimit` (the 100k Haiku bound) stays as an arm override; no table route sets it any more.

### Shell agents sandboxed, 2026-12-01

- **Changed.** v3.18: a shell agent's boundary was its prompt, over text that can come from outside (issues, CI output, web pages). Now every shell command runs under `sandbox-exec`, through the server's one `shell` wrapper, which refuses a session without a grant. Not a plugin: one that fails to load would leave the shell open.
- **Measured.** A profile that denies process inspection still let `sysctl` read another process's environment (the host's, with every secret); `kern.procargs` has its own deny. Loopback is no boundary by itself: the OpenCode API, and a factory CLI that resolves the owner token where it can read secrets, so reading agents reach the factory only through a GET-only port.

### Door requests drained on deploy, 2026-12-16

- **Changed.** v3.19: "a deploy needs no drain" held for runs, not for callers. A deploy cut MacWhisper's meeting transcription mid-request: the run resumed, found no request to answer and failed, and the owner had to retry by hand. The deploy now waits for door requests in flight before it restarts, and a stopping process finishes what arrived after.
- **Measured.** launchd holds a user agent's exit timeout to 60 s whatever `ExitTimeOut` says (a throwaway job set to 240 was killed after 60), so a SIGTERM drain alone cannot cover a long request.
- **Kept.** Durable runs still resume; held `Prefer: wait` and capability calls are cut as before, since their callers resume them by run id or idempotency key.

### Bun 1.5.0 checks, lints and formats, 2026-12-19

- **Changed.** v3.20: §8 Stack. `make static` runs `bun fmt`, `bun lint` and `bun check` and takes no factory test slot; `agw check` gives a command with one of them no slot either. `oxlint` stays for the Effect lint, which `bun lint` cannot run.
- **Why.** The owner's decision, one Bun across the repos. `bun check` finds what `tsc` finds here in seconds less and about a fifth of the memory, so a slot bought nothing.

### Prose review removed, 2026-12-20

- **Changed.** v3.21: `agw prose`, `prose-critique`, the `prose.critique` capability, the `prose.review` route, the rubric and the writer brief are deleted. `prose-gate` stays and judges a new text with no original; `prose-polish` is a sheet, a fresh writer and the gate; `prose.write` has no fallback. No decision reversed.
- **Why.** The owner chose a fresh writer subagent over a rewrite by the session that built the thing, so no writer read the reviewer's notes or the brief any more. The rewrite never ran on the platform for a Claude Code session.

### Docs brought to the code, 2026-12-25

- **Changed.** v3.22: wrong or repeated passages in the pages agents read corrected against the code; dead pages deleted (the review v2 and v3 designs, the factory-ask and steward-wording eval reports). The one reason of review v3 still in force, R6's, is kept in §Gateway Wave 17.
- **Why.** Agents take these pages for the truth: one named a verb deleted with review v1, another sent usage to Argo, which now writes to Postgres.

### Steer removed, runs of a removed workflow booked, 2026-12-25

- **Changed.** v3.23: `Runtime.steer`, its delivery tick and `AgentHost.steer` are deleted. No CLI verb, host operation or workflow ever called them, yet every live run asked Postgres for pending steers twice a second. The `signals` table stays, and so does the reading of steer inputs in stored sessions.
- **Fixed.** A run whose workflow a deploy removed was ended by the sweep, but its closing hooks went only to processes that serve the workflow: its tokens and cost were never written. The host now delivers them after the sweep's grace period, with the usual retries. Only the host does: the friction hook reads OpenCode sessions, and those live in the host's state directory.

### Docs corrected to the code, 2026-12-25

- **Changed.** Corrections and deletions only: the docs sweep's corrections to AGENTS.md, this file, `docs/shop.md`, `docs/review-v4.md` and `docs/validate-deploy-verify.md`; the spike pages `docs/spikes/review-v3`, `docs/spikes/review-v4` and `docs/spikes/gateway/REPORT.md` are deleted (git history), and the Admin-key finding of the gateway spike is in `docs/gateway.md` §Open. The owner's dated decisions keep their words, with the note that supersedes them behind.
- **Process.** A correction whose quote is a dated decision of the owner keeps the decision's words and stands behind it, so the record of what was decided stays readable.
- **Does the page hold?** Yes, as v3.23, with the corrections above.

### The route table is listed once, 2026-12-25

- **Changed.** v3.25: `rates.ts` imports and lists the route groups, `DEFAULT_ROUTES` and `RouteId` come from that list, and the directory scan and the per-file type declarations are deleted. The test that retyped each route's model and effort keeps one case per tier.
- **Why.** The table was found twice (a static list for the bundles, a scan for everyone else), and a route edit was made in three places. A new group already had to join the static list, so the list adds no new shared file.
