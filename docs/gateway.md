# Inference gateway

**For the owner (2026-11-01).** Every LLM call from the mini goes through one local gateway. It forwards native requests
byte for byte. Claude calls are paid first from the monthly API credit of each Claude subscription, then from IU, and
every request becomes one usage row. Spending the credit is the point: ~$400 a month expires unspent today, while agw's
IU spend runs over the personal key's $500 cap and lands on the Athena team key.
Owner decisions (2026-11-01): build it, don't adopt one; agw's seats move to Claude to spend the credit; EU endpoints
don't matter (the `-eu` model ids go); the Athena team key belongs to Athena Teamchat only.

## What the credit is

Research run `01a1980b-d977-7796-a377-14349c813714` (2026-11-01).

| Fact | Consequence |
|-|-|
| Ultra $200 (`iu`), Max $100 (`me`, `me2`) a month, granted to one linked Console organization per subscription | three credit pools, one API key each |
| Expires at the end of each subscription's billing cycle, no rollover; the three cycles differ | spend the soonest-expiring pool first |
| Pays for API keys of the linked org only (Messages, Batches, Agent SDK); never interactive Claude Code | Claude Code stays on the subscriptions, outside the gateway |
| No API returns the remaining balance; `analytics/cost` (beta) returns spend at list price **before credits**, in cents, hourly snapshots typically hours late (docs: up to 24 h); legacy `cost_report` has no row for the current UTC day and cannot group by key (Wave 1 spike) | the gateway meters itself and reconciles against `cost_report` (§Meter); `analytics/cost` feeds `usage.platform_cost` |
| Prompt caches are isolated per organization | a session that changes org loses its cache |
| With no payment method on file, a drained org refuses: HTTP 400 "Your credit balance is too low…" | overspend is impossible; the headroom only avoids a mid-session refusal |
| A **funded** credit org answers a Claude-Code-shaped request with the same 400 (the `claude-code-20250219` beta, the "You are Claude Code" system prefix, a `claude-cli` user-agent; Wave 1 spike) | such a request never goes to a credit pool, and its refusal never marks a pool drained |
| Linked orgs sit at least at the Start tier (4,000 RPM on Opus) | rate limits are not a concern |

## Shape

A third agw process, `packages/gateway`, its own LaunchAgent on `127.0.0.1:7794` (7793 is the software-factory server's). It is also reachable on the tailnet through the dotfiles Caddy door `agw-gateway` (a reverse proxy to the loopback port, so the source address of every request is loopback and nothing here may trust it): the door token is the only gate, every route but `GET /health` answers 401 without one. **It is a lean process, not a
`bootProcess` one** (owner, 2026-11-01): every LLM call from the mini goes through it, so it must not depend on the
journal Postgres, the workflow runtime or OpenCode, and its import closure stays small so most releases leave its build
unchanged. It runs as one bundled file. **A local SQLite ledger in its state dir is the outbox:** each served request
writes one row synchronously when the tee has the final usage, and a flush loop upserts unsynced rows into
`usage.records`. A crash or a Postgres outage loses nothing, and the meter reads the ledger, so it survives a restart
without Postgres. In this repo because it reuses the route table (model ids stay in one place), the door tokens, the
balance classifier and deploy with rollback. A deploy restarts it only when its build changed, so unrelated deploys do
not cut streams.

**It mirrors IU's path layout**, so a caller switches by base URL and token alone:

| Path | Upstream |
|-|-|
| `/anthropic/v1/messages` (+ `count_tokens`) | a credit org, else IU `/anthropic` (same protocol, same models) |
| `GET /anthropic/v1/models`, `GET /anthropic/v1/models/<id>` (one segment of model-id characters, else 404) | IU `/anthropic`, with the `personal` key: door auth, no pick, no row, the way modelpick reads the catalog |
| `/openai/v1/*`, `/gemini/v1beta/*`, `/decisions/v1/*`, `/replicate/v1/*` | IU, with the `personal` key; a path with an encoded slash or backslash is a 404 |

**Passthrough is byte-exact.** Request bytes and end-to-end headers (`anthropic-beta`, `anthropic-version`) go upstream
unchanged; the auth header is swapped, `content-length` recomputed, hop-by-hop headers (`connection`, `keep-alive`,
`transfer-encoding`, …) dropped. The response streams through unbuffered while a tee parses the `usage` block of
`message_start` / `message_delta` (or the OpenAI final chunk). Bun's `fetch` must run with `decompress: false`: by
default it decodes the body but keeps `content-encoding: gzip`, and Anthropic compresses; only the tee's copy is
decoded. A caller that hangs up cancels the upstream, so nobody pays for the rest of an abandoned stream. The one
upstream timeout is the agent-limits hang guard: 30 minutes of silence, never a cap on a long stream. No body rewriting, no format translation: the cache
traps CLIProxyAPI falls into (`system` reshaped, `cache_control` injected, JSON re-marshalled) cannot happen.

### The model list cache

A 200 answer of `GET /anthropic/v1/models` (and `/models/<id>`) is served from the gateway's memory for 30 minutes per
url and per value of `accept`, `accept-encoding`, `anthropic-version` and `anthropic-beta`: IU takes about 2.5 s for a
list that is the same for every caller. A hit carries its own `x-agw-request-id` and the span attribute
`agw.gateway.cache=hit`. A request with `if-none-match`, `if-modified-since` or `range`, a non-200 answer, an answer cut
mid-body and one over 1 MiB are not cached, at most 32 answers are held, and a restart empties it.

**Model aliases.** `sonnet`, `haiku`, `opus` resolve to the current concrete id from `packages/routes`, the one place
model ids live. This is the only body edit, made on the `model` field of a parsed copy only when the id is an alias;
a concrete id passes untouched. agw routes keep owning roles (which family a seat uses).

## Picking a pool

Registry: the account registry, the picker's single source, gets a `platform` block per account. The gateway finds it as the accounts package does: `$CLAUDE_ACCOUNTS_REGISTRY`, else `~/.config/claude-accounts/registry.json`, else the dotfiles file of a machine that still has one (`AGW_GATEWAY_ACCOUNTS_FILE` overrides all three). It reads the file as JSON and ignores keys it does not know (a `mode`, a `host` block, a `version`):

```json
"platform": { "creditUsd": 200, "cycleDay": 14, "headroomUsd": 2, "enabled": true,
              "apiKeyRef": "op://mini/claude-platform/API_KEY_IU",
              "adminKeyRef": "op://mini/claude-platform/ADMIN_KEY_IU" }
```

`cycleDay` is the day the credit expires and renews, as the Console's Billing page shows it. It is not the
subscription's payment day: `iu` pays on the 18th, its credit turns over on the 21st. `null` means unknown:
the meter then sums the pool's rows over a rolling 31 days, which never under-counts the real cycle, and the pool stays
usable. Keys resolve through `secrets-run` at start. A ref that does not resolve disables that pool and logs why; the gateway still starts.
`platform.evalReserveUsd` (a number ≥ 0, never required) overrides the pool's computed eval reserve (§Credit pacing).

Per request, in order:

0. **A forced request goes to IU.** `x-agw-upstream: iu` on an `/anthropic` path skips the credit pools (read-only check,
   no body edit; an `eval` request is refused instead, §Credit pacing), reason `forced` in `gateway_picks` and `lane_detail.fallback` null, since it is a choice and not a fallback: modelpick's probes measure IU itself, so a probe must not land on a credit org. It
   beats a bound session, leaves the binding as it found it, and `x-agw-fallback: none` does not refuse it, since the
   caller asked for IU.
   **Claude-Code-shaped requests go to IU.** A request carrying any of the signals above or the header `x-app: cli` (read-only check, no body edit)
   skips the credit pools.
1. **Session binding.** The key is `(caller, session)`, the caller from the door token. The session id is the first of
   `x-agw-session` (agw sends its root run's id; OpenCode steps too, through the host's plugin; Hermes through
   `session_affinity_header`), `x-claude-code-session-id`, `x-session-affinity` (OpenCode's root session, so sub-agents
   share their parent's pool), `metadata.user_id`, a hash of the first user message. A bound session stays on its pool while that pool is eligible.
   Bindings are written only when a request is served, TTL 1 h refreshed per request, in memory.
   A value over 200 characters is replaced by `h:` + its hash before any use, so picks, rows and spans stay bounded.
2. **New session.** The eligible pool whose cycle ends soonest; on a tie of cycle end, the one with more credit left (`creditLeftUsd`; for `eval`, more above its reserve). Eligible: enabled, key resolved, and
   `meter + headroom < credit`. **`x-agw-purpose: eval`** narrows both this step and the binding in step 1 to pools that
   are also above their eval reserve (§Credit pacing): a bound session whose pool is not goes through this step again.
3. **No pool eligible.** IU `/anthropic`, unless the caller sent `x-agw-fallback: none`. Then the gateway answers 402
   with the balance marker, and the caller's own route fallback (agw: GPT on IU) takes over. **An `eval` request never
   gets here:** with no eval-eligible pool it is refused (403, §Credit pacing), whatever `x-agw-fallback` says.
4. **Refused for balance anyway** (meter drift): `isBalanceFailure` knows Anthropic's 400 "credit balance is too low";
   the pool is marked drained and the request is picked again without it, pool by pool, until the pick is no pool: IU,
   or the 402. One cache miss, accepted. Step 0 keeps a funded pool from being drain-marked by a Claude Code refusal, and
   the mark lasts 1 h (never past the credit's expiry) in case a refusal gets past it: a funded pool is out for an hour,
   not a month, and a really drained one costs one refused request an hour, retried on IU.
5. **Refused for a spend limit.** A credit pool's Console organization has two independent limits: the credit, which
   renews on the subscription's billing cycle (`cycleDay`), and the organization's monthly spend limit, which resets at
   00:00 UTC on the first of each calendar month; usage paid with credits counts toward it. The meter knows only the first.
   `isSpendLimitFailure` (`src/spend-limit.ts`, the gateway's own: the agw routes fall back onto GPT on
   `isBalanceFailure`) knows the two documented refusals (platform.claude.com/docs/en/api/rate-limits, §Spend limits;
   not probed live, an org cannot be capped on purpose): a limit the owner set, HTTP 400 `invalid_request_error` whose
   message starts "You have reached your specified API usage limits" (or "... workspace API usage limits"); and the
   tier's own cap, HTTP 429 `rate_limit_error` with `error.details.error_code` `enforced_spend_limit_reached`. The 429
   is told from an ordinary rate limit by that code, never by the status: a plain 429 is forwarded and marks nothing.
   The rule is step 4's (mark the pool out, pick again without it, then IU or the 402; an `eval` request ends on its 403),
   with another mark: the pool stays out **until 00:00 UTC on the first of the next month**, not 1 h and not capped at
   the credit's expiry, since the limit outlives the credit's rollover. The mark is in memory and not tied to a cycle; a
   restart re-learns it at the cost of one refused request. Step 0 holds here too: a Claude-Code-shaped request never
   reaches a pool, so it never marks one. `/health` says why a pool is out: `outReason` is `spend-limit`,
   `balance-refused`, `credit-spent`, `meter-error` or `disabled`, and `spendLimitedUntil` is the reset instant.
   Under either mark's refusal the pool is also `unproven` until it serves a request; only then does it count for
   `/health` `ok` again (gateway README §Health), so one exhaustion reads as one stretch of `degraded`, not one an hour.
   `unproven` is kept in the gateway's SQLite ledger, so a restart does not show a refused pool as working.
   **No registry field for the limit.** The limit is not readable through the Admin API on Individual Orgs, so a
   registry `monthlySpendLimitUsd` would be a second number to keep in step with the Console; the refusal is the signal,
   and one refused request a month per pool is cheaper than that.

**The fallback order** as one list: `packages/gateway/README.md` §Pick flow.

**Meter.** Per pool and cycle: at boot the ledger's charges since the cycle start, then each response priced with the
route rates. A row's `cost_reported_usd` carries only a figure priced from a complete reported usage block. Anything less
on a credit pool is an estimate, which goes to the meter and to `lane_detail.costEstimatedUsd` (`costEstimated: true`),
never to the row's cost:

- **Server tools:** a credit pool's figure, reported or estimated, also carries web searches at $10 per 1,000
  (`usage.server_tool_use`). Web fetch and code execution have no per-use price.
- **No rate for the model:** the usage at the most expensive Claude rate.
- **No complete usage** (a client abort, the hang guard, a fetch error, a 2xx nobody can read): the `message_start`
  input and cache tokens if seen, each at its own rate, else request bytes / 3 as input; output is the larger of the
  tokens seen and response bytes / 3. A non-streamed request cut before any byte takes the smaller of its `max_tokens` and 8192. Priced
  at the model's rate, else the top one.

Off `/anthropic` (IU's OpenAI, Gemini, Replicate and decision paths) nothing is metered, but a row is still priced: the
provider's `usage.cost` if IU states one (DeepSeek), else a complete usage block at the `rate` of the route that names the
requested model (`routeRate`, `@agent-workflows/routes/rates`), the figure agw's own transports wrote before the gateway
(GPT Terra and Luna). A Responses-API block is priced as its chat equivalent, its `input_tokens` holding the cached
reads. No route rate, or a cache count the rate has no price for, leaves the cost null. When IU echoes the requested model
behind a provider prefix (`openai.<id>`, `vertex_ai_eu/<id>`), the row's `model` is the requested id and `model_raw` the
echo. A Bedrock cross-region echo (`global.openai.<id>`, `global.anthropic.<id>`) is the row's `model` without its `global.`
prefix and namespace.

Spend made outside the gateway counts against the credit (`iu` spent $56.11 on 2026-10-31, before any gateway). No API
returns the grant, the balance or the cycle, so the registry's `creditUsd` and `cycleDay` stay the source. For each pool
with an admin key, at boot (before listening, 30 s at most) and hourly:

- **Reconciled** = legacy `cost_report` over the cycle's complete UTC days + the ledger since the start of the current
  UTC day. The report has no row for today, refuses a start inside it and lags 20–70 min; the ledger covers that gap. A
  cycle that started today skips the call. Amounts are cents as decimal strings.
- **The meter keeps the higher** of itself and the reconciled figure; a lagging report never lowers it. An unknown cycle
  reads the rolling 31 days, and there the reconciled figure replaces the floor.
- **Any failure** (admin key missing, a non-2xx, a 30 s timeout) keeps the ledger meter. It shows as `reconcileError` on
  `/health` and logs once per kind. A fault of the gateway itself is `internal`, logged with its message.
- **The high-water mark is stored per pool and cycle in the ledger DB:** the larger of the last mark plus the ledger since
  it and the new figure. Each start applies it first, before listening and before any live call, so a restart during an
  Admin API outage or on a lagging report keeps the outside spend. An unknown cycle stores its latest figure, since its
  window moves.

## Credit pacing

Wave 6 runs eval arms (`x-agw-purpose: eval`) on the Claude credit. Production must keep enough of it to last to each pool's
expiry, so a sweep can never push production off the credit onto the IU key that is over its cap. Each pool's `/health` entry
carries its runway, and an eval request may draw only on what production does not need.

| Field | Meaning |
|-|-|
| `creditLeftUsd` | `max(0, creditUsd − meterUsd − headroomUsd)` |
| `daysLeft` | fractional days to `cycleEnd`; null on an unknown cycle |
| `runwayUsdPerDay` | `creditLeftUsd / daysLeft`; null when `daysLeft` is null or 0 |
| `evalReserveUsd` | what production keeps (below) |
| `evalAvailableUsd` | `max(0, creditLeftUsd − evalReserveUsd)`; 0 for a pool that is not `eligible` (unusable, drained, meter error, spent) or is `unproven` (refused, no request served since) |
| `evalEligible` | `evalAvailableUsd > 0` |

**The reserve** is production's pro-rata share of the days left: `creditUsd × daysLeft / cycleLengthDays`, the cycle length
being cycleStart → cycleEnd (31, 30 or 28 days). It starts at the whole credit and falls to nothing at expiry, so a pool
that spends below its straight line has surplus and one above it has none. An **unknown cycle** has no pacing basis: the reserve is
`creditUsd`, and evals never draw from it unless `evalReserveUsd` is set. `platform.evalReserveUsd` (number ≥ 0) replaces the computed figure for that
pool; `0` frees the whole credit to evals. A reserve above `creditUsd` leaves the pool no eval draw; the gateway logs a warning at start.

**The eval rule.** For `eval`, a pool is a candidate only if it is eligible as for any request and `creditLeftUsd −
evalReserveUsd > 0` at the current meter; a request's own cost is not known beforehand. Among candidates the order is the
usual one, soonest expiry first. **An eval request never reaches IU.** With no candidate it is refused, `x-agw-fallback`
or not. So it is when it is Claude-Code-shaped (it could only go to IU) or **forced** (`x-agw-upstream: iu`): eval beats
forced, and a probe that needs IU must not carry `x-agw-purpose: eval`. The refusal is recorded in `gateway_picks` as
`picked = refused`, `reason = eval-reserve`, `eval-claude-code` or `eval-forced`, with no ledger row and no upstream call. Its span ends unset, not as an Error (§Usage and telemetry). Every other
purpose picks, orders and falls back exactly as before.

**The overshoot.** The meter counts a response once it ends, so concurrent eval requests overshoot the reserve by up to their
in-flight cost (eval concurrency × per-call cost). That is accepted: the reserve is a pacing line, not a cap, and production
still has the headroom beneath it.

**Why the refusal is a 403 and not a 402.** `isBalanceFailure` counts a 402 as an empty provider balance, so the agw route would
fall back onto GPT: that spends IU and replaces the arm's model with another, which corrupts the measurement. A
408, 409, 429 or 5xx is retried (the transports' `RETRYABLE_STATUS`, and the Anthropic, OpenAI and AI SDKs, OpenCode's included, which also
retry 409), so the same refusal would be asked again. A 403 is neither: a `permission_error` in Anthropic's body shape, whose message
is fixed text that names the reason (`eval reserve`, or why an eval request is refused) and points at each pool's `evalAvailableUsd` on `/health`; building it reads no pool state, so the refusal path does no ledger read. `x-agw-pick-reason` says which. The body carries no balance wording.

## Message threads

Verdict (spike, 2026-11-15, Issue 1447): **supported, with one gateway change and no client adoption yet.** Anthropic's
message threads (beta `message-threads-2026-08-12`, public since 2026-11-02; platform docs `build-with-claude/message-threads`)
let a client send only the new messages after the first request: `thread: {type: create}`, then `{type: continue,
previous_message_id}`, with `system` and `tools` left out of a continue. The server keeps the conversation 5 minutes after
the last request (deleted within 1 h). Price, rate limits and the usage block are unchanged; the gain is time to first
token on long conversations. Caching is still the caller's: a top-level `cache_control` on every request (at most 4
breakpoints with a thread). A thread belongs to the organization and key that created it. Not with `count_tokens`
(400, "thread: Extra inputs are not permitted"), Batches, compaction or context editing.

**Probes** (live, through this gateway, `claude-haiku-5-5`, `x-agw-purpose: verify`):

| Probe | Result |
|-|-|
| Credit pool (`iu`): create, then continue | 200, 200. Usage on a continue is the whole conversation: 47 input on the create, 60 on the continue |
| Pool, `cache_control` on a 11.5k-token prompt | create wrote 11,520; continue read 11,520 and wrote 13; the next read 11,533. The row and the meter carry exactly these numbers |
| IU leg (`x-agw-upstream: iu`): create, then continue | 200, 200. IU's LiteLLM passes `thread` and the beta header through |
| IU id continued on a pool; a made-up id on a pool | 404 `not_found_error`, `error.details.error_code: thread_not_found`, Anthropic's own body |
| Pool id continued on IU; a made-up id on IU | **503 `text/plain`** `[Anthropic API StatusCode: NotFound] {…the 404 body…}` |
| Thread request on IU that Anthropic rejects with a 400 (5 breakpoints, a continue without `previous_message_id`, no beta header) | **503 `text/plain`** `[Anthropic API StatusCode: BadRequest] {…}`; on a pool the clean 400 |

IU's wrapper is not specific to threads: every Anthropic 4xx on IU's `/anthropic` leg comes back as that 503 (a
`temperature` out of range does too). A client takes a 503 for an outage and retries it; the SDK's replay on
`thread_not_found` never fires. Also observed on IU, against the docs' 400: a second continue from the same response id
and a continue that sends `system` both answered `thread_not_found`. Either way the answer is a replay.

**The pool rule.** A thread lives in one organization, so a request that changes organization cannot continue it:

- *Pool to pool* (the bound pool drains or expires, so the session is picked again): the new org answers 404
  `thread_not_found` itself. **The gateway does not synthesize it**: the passthrough already guarantees it (a gateway-side
  answer would need a message-id map and would add a failure mode for no gain), and a test proves the body arrives
  byte for byte (`message threads`, `proxy.test.ts`).
- *Pool to IU* (drain, no pool eligible, a Claude-Code-shaped or forced request): IU answers the wrapped 503 above. **The
  gateway unwraps it, for a request that carries `thread` only:** a 503 `text/plain` from IU whose body is
  `[Anthropic API StatusCode: NotFound|BadRequest] <json>` becomes that status with the JSON as the body
  (`application/json`). Any other IU answer, and every request without `thread`, passes as before; IU's wrapper stays what
  every other caller sees, so no existing classifier (`isBalanceFailure`, the transports' retry set) changes.
- *IU to pool*: the pool answers 404 itself; nothing to do.

The cost of a pool change is one 404 and a replay (a full create on the new upstream), no worse than the cache miss
the move costs already (§What the credit is). An error row carries no tokens and no cost.

**Callers must send a session header** (`x-agw-session` and its alternatives, §Picking a pool) on every request of a thread. Without
one the session id falls back to a hash of the first user message, and a continue's first message is not the create's:
the continue would be picked as a new session and may land on another pool, a 404 and a replay for nothing.

**Meter.** Nothing changes. The tee reads `usage` from the response as for any request, and a continue's `usage` counts
the full read (the thread rebuilds the conversation before the model runs), so the row, the cost and the meter are right
without an estimate. The estimate for a cut request uses request bytes, which a continue makes small; a cut continue on
a credit pool therefore under-counts input by the stored conversation until its stream's `message_start` arrives
(usually the case). Accepted: it affects only a request that dies before any response byte. The span carries
`agw.gateway.thread` (`create` / `continue`).

**Who should adopt it.**

| Caller | Verdict |
|-|-|
| agw's Anthropic wire (`packages/capabilities`, `anthropicWire`) | No: one non-streamed request per call, no loop |
| agw agent steps (the host's OpenCode server, caller `agw-opencode`) | The long tool loops are here and are the real candidate. The change belongs to OpenCode's provider layer (its pinned build), not the gateway: **follow-up**, once a pinned build ships thread support; it must keep its own copy of the conversation and replay on `thread_not_found` |
| Hermes | No: turns are human-paced, mostly more than 5 minutes apart; prompt caching alone covers them |
| Claude Code | Not on the gateway |

A client that adopts it must: send the beta header on every request of the thread; keep the whole conversation itself;
treat `thread_not_found` (and `thread_already_continued`, `thread_continue_in_flight`) as "replay the full conversation as
a new create"; continue only after `message_stop`; start a new thread after a `refusal` or a fallback model's reply.

## Callers and attribution

Callers authenticate with a door token (`data/door-tokens`, one line per caller: `hermes`, `agw-opencode` (the OpenCode
server), `oc`, `modelpick`, `ntfy-mac`, …; the API secret is `agw`)
as `authorization: Bearer <t>`, `x-api-key`, `x-goog-api-key`, `api-key` or a `key` query parameter (whichever the
caller's SDK sends). None of them goes upstream. The caller name comes from the credential, never a header; a door token never opens the API. Optional headers: `x-agw-run-id`, `x-agw-workflow`, `x-agw-step`, `x-agw-purpose`,
`x-agw-project`, `x-agw-workspace`, `x-agw-origin`, `x-agw-route-fallback`, `x-agw-usage`, `x-agw-upstream`, `traceparent`.

**Who asked, and what a call replaces.** The door caller says which door the call came through (`agw`, `agw-opencode`);
`x-agw-origin` says who asked agw: the root run's caller (`runs.caller`: `claude-code`, `hermes`, `iris`, `cli`, …, or
`eval` / `host` for a run the host started itself), so a child run reports who asked for its tree. It is stored as
`lane_detail.origin` when it matches the caller pattern (`[a-z][a-z0-9-]{0,31}`), else dropped. `x-agw-route-fallback`
marks a call that runs because the route's Claude call was refused for balance (the 402 of `x-agw-fallback: none`) and
agw fell back onto its GPT route: it carries the refused response's `x-agw-request-id`, which is the `request_id` of that
refusal's `refused` row in `usage.gateway_picks`, so the fallback row joins the refusal. A site that cannot see the
response headers (OpenCode's error text) sends `unknown`. It is stored as `lane_detail.routeFallback`
when it is a request id as the gateway mints them (a UUIDv7) or `unknown`, else dropped. Both are attribution only: neither
changes a pick.

The caller sets the lane: `agw` and `agw-opencode` are `agw_workflow`, `hermes` is `hermes`, any other is `other` with the
caller's name in `lane_detail.raw`, the key Argo labels an `other` row from. One session overrides it: caller `oc` with a
session `lead-<issue>-<attempt>` (a factory lead on OpenCode) is lane `lead`, with the number in the `issue_id` column and
`lane_detail.role` `lead`. `x-agw-project` is the row's `project_raw`
and, as a plain slug outside workspace `work`, its `repo`; `x-agw-workspace` is `workspace` when it says `work` or
`private`. The same rule as agw's own rows (`repoOf`, `packages/middleware/src/usage.ts`), copied because the gateway may
not import middleware. A value over 200 characters is dropped.

**The gateway is the only writer of inference usage rows, with one exception (§Usage and telemetry).** agw keeps tokens
and cost in its run record and spans, but stops writing `usage.records` for calls that go through the gateway, so nothing
is counted twice.

**OpenCode** (pinned build) sends the session id on every request with no configuration (`x-opencode-session-id`, and
`x-session-affinity` with the root session's id). The host adds the attribution headers (`x-agw-session`, the root run's
id, from `rootId`; `x-agw-run-id`, `x-agw-step`, `x-agw-workflow`, `x-agw-purpose`, `x-agw-project`, `x-agw-workspace`, `x-agw-origin`; on
the session the host opens when a turn fails on provider balance, also `x-agw-route-fallback: unknown`)
through a small plugin on the `model.request` hook, reading the step's `Attribution` (`runId`, `rootId`, `workflow`, `step`,
`purpose`, `project`, `workspace`, `origin`, and `routeFallback` on a fallback session) from the session's `metadata.agw`; the plugin is a directory in the server config's
`plugins`. `traceparent` is not among them: OpenCode's HTTP client writes its own at send time. The join by
`opencode.session.id` on the step span stays as the fallback. **Hermes** sets `session_affinity_header: x-agw-session` on its gateway provider entry (an
`anthropic_messages` entry); static `extra_headers` are not relied on (auxiliary calls drop them). Neither uses
`metadata.user_id`. Evidence: `docs/spikes/gateway/headers.md`.

## Usage and telemetry

Schema changes in usage-tracker (`migrations/pg`, it owns the `usage` schema):

- `records.billing` gains `api_credit`; `account` (`iu|me|me2`) is set on those rows. Gateway rows: `source='gateway'`,
  `repo`, `project_raw`, `workspace` from the caller's headers, `issue_id` (lane `lead` only), `lane_detail {caller, raw, role, session, run_id, workflow, step,
  purpose, route, origin, routeFallback, pool, fallback}` (`raw` on lane `other` only, `role` on lane `lead` only; `origin` and `routeFallback` only when the
  caller sent a valid `x-agw-origin` / `x-agw-route-fallback`; `route` only when it sent `x-agw-route`) and the `effort`
  column: what the request body names (`output_config.effort`, `reasoning_effort`, `reasoning.effort`; thinking switched off is `none`), else
  `x-agw-effort`, else `default` on a text path (the model's own default ran); null only where no effort exists (audio, images, embeddings, decisions). Spend per route is `select lane_detail->>'route', sum(cost_usd) from usage.records where
  source = 'gateway' group by 1`; a row with a null route is a caller that sends none (OpenCode steps, Hermes, Claude Code).
- `usage.credit_cycles` (account, cycle start/end, grant, metered, reconciled, unspent at close).
- `usage.gateway_picks` (ts, caller, session, picked, reason, machine, request_id), modelled on `account_picks`, one row
  per routing decision: `picked` is a pool id, `iu-api` (the IU passthrough, because a pool is itself named `iu`) or
  `refused`. A drained retry writes two rows; `count_tokens` and a model catalog read write none.
- `usage.platform_cost` (account, day, model, api_key_id, cost_usd), filled by a usage-tracker pass from
  `GET /v1/organizations/analytics/cost` (beta header `analytics-usage-cost-2026-08-24`, `group_by[]=api_key_id` and
  `model`, `cost_usd = amount / 100`; request shapes in `docs/spikes/gateway/admin-api.md`) with each org's admin key, like
  `iu_portal_cost`. Not legacy `cost_report`: it cannot group by key. A missing
  admin key skips that org.

**Rows without a gateway row.** A request from caller `agw` with `x-agw-usage: caller` on `/openai/v1/images/`,
`/openai/v1/audio/`, `/openai/v1/live/`, `/gemini/v1beta/`, `/gemini/ws/` or `/replicate/v1/` writes no `records` row and no ledger row.
These are agw's media calls, priced per minute, per character, per image or per second of a live session: only agw can
price them, so agw writes their row itself (a live session is the audio door's `door.live` run, `docs/audio-door.md`). From any
other caller or on any other path the header is ignored and the row is written, so a Claude call always hits the meter
and no other token can opt out. The other requests without a row are a `count_tokens`, a model catalog read, a 402 and the 403 of a refused `eval` request.
Every one of them but the two refusals still sets the span's response model and usage attributes; `agw.cost.usd` comes only with a
row.

**Which key pays media calls.** The gateway's one IU key (`IU_API_KEY`, the personal key), for every image, speech and
transcription route, so agw's rows say `api_key = 'personal'`. Traced in code for two calls:
- **Image:** `capabilities/src/image/studio.ts` posts to `<AGW_GATEWAY_URL>/openai/v1/images/{generations,edits}` with the
  caller token `AGW_API_SECRET`.
- **Transcription:** `audio/src/transcriptions/dispatch.ts` posts to `<AGW_GATEWAY_URL>/openai/v1/audio/transcriptions`
  with the same token.
- **Gateway:** `gateway/src/proxy.ts` drops the caller's credential, adds the IU key (`upstreamHeaders`,
  `servePassthrough`) and forwards to the same path under IU.

The other media routes (cutout, upscale and vectorize on `/replicate/v1/`, TTS on `/gemini/v1beta/` and
`/replicate/v1/`) take the same passthrough: no route in the image or audio tables has a base or credential of its own.
Rows labelled `athena-team` date from before 2026-11-02, when agw held the IU key itself and an override could swap in the
team key. A budget that must leave media calls out cannot do it by key: select on `source = 'agent-workflows'` and the
model (one per route in `routes/src/table/`). `cost_source` is `reported` on TTS and Tavily rows too, so alone it
separates nothing. Tavily rows are no media rows: Tavily is paid with its own key, so they carry `billing = 'api_key'`
with `api_key` NULL and count against no IU key.

One span per request, service `agw-gateway` (`gen_ai.*` attributes, pool, cache read/write tokens, time to the first
body byte, `agw.gateway.route` and `agw.gateway.effort` when the caller sent them), parented by `traceparent`. Every
response of the proxy (a 402 or 403 refusal too, not a 401, 404, 405 or the shutdown 503) carries `x-agw-request-id`, the row's `source_id`, and `x-agw-pool`. The resource carries `service.name` and
`service.version` (the deployed sha, `AGW_VERSION`), `service.namespace=agw`, `deployment.environment.name` (`prod` when a deploy started it, `dev` otherwise) and `host.name` (`AGW_MACHINE`), and warn and error log lines go to the same collector as OTLP logs
(service `agw-gateway`; the stderr file stays).

**Span name and route.** The span is named `gateway <method> <route template>` and carries `http.request.method`, `http.route` (the template) and, at its end, `http.response.status_code` (a number) beside `agw.gateway.status`. The template keeps the name bounded: `/gemini/v1beta/models/<id>:<verb>` is `/gemini/v1beta/models/{model}:<verb>`, `/replicate/v1/models/<owner>/<name>/<rest>` is `/replicate/v1/models/{owner}/{name}/<rest>` (`versions/<id>` is `versions/{id}`), `/replicate/v1/predictions/<id>` and its `/cancel` are `/replicate/v1/predictions/{id}`, a catalog read `/<prefix>/models/<id>` (the four IU prefixes and `/anthropic/v1`) is `/<prefix>/models/{model}`, and every other path is its own template. The model id stays in `gen_ai.request.model`. Logs: every per-request warn and error record of the gateway carries that request's trace and span id.

**Span status.** A span is an Error when the gateway or its upstream failed: a status of 400 or above, a broken stream, an
`error` or `response.failed` event in one (its code on `agw.gateway.stream_error`), or a cut by the gateway itself (the
hang guard, the drain). Not one, though the row may stay `outcome = error`:
- the caller's own fault (upstream 400, 404, 405, 413, 415, 422);
- a caller that left, before or during the answer (`agw.gateway.ended = aborted`): `oc` cuts finished streams, `hermes`
  gives up on a slow model list;
- whatever status the upstream answers a probe: every call of `modelpick`, and a call of caller `agw` that declares
  `x-agw-purpose: probe` (a hand-run one such as `scripts/live-probe.ts`; from any other caller the purpose changes
  nothing). A broken stream or an unreachable upstream still is one.

A refusal the pick decides is not one: the 402 of `x-agw-fallback: none` hands the caller's route fallback the
word, and the eval 403 is that request's answer. Both end unset, with `agw.gateway.status`, `agw.gateway.pool=refused` and
`agw.gateway.pick_reason`, so pool exhaustion stays queryable; `/health` reports it as `no-eligible-pool`.

**Cause of a failed 5xx.** When the span is an Error and the upstream answered with a status of 500 or above, `agw.gateway.upstream_error` is the code or type of the body's `error` object (a whole JSON body or an SSE event, OpenAI or LiteLLM shape), else the stream error's code, else `unclassified:<media type of the response>` (`unclassified:none` without a content-type). The span's status message is the same value. Never the body's message text (decision issue_6885). A gateway cut or an unreachable upstream has no upstream answer and no cause attribute.

**Dropping the probes.** `agw.gateway.caller` is the door caller on every span (`agw`, `agw-opencode`, `hermes`, `oc`,
`modelpick`, …). modelpick's benchmark probes are about 20 % of the ledger rows at a high error rate by design, so an
error-rate query leaves them out: `SpanAttributes['agw.gateway.caller'] != 'modelpick'` on spans, `lane_detail->>'caller'
<> 'modelpick'` on `usage.records`. Rows and spans of `x-agw-purpose: verify` (`make verify`) are the same kind of probe.
A hand-run probe's span carries `agw.gateway.probe` (modelpick's do too) and its row `lane_detail->>'purpose' = 'probe'`.

Argo: payers `iu-credit`, `me-credit`, `me2-credit` beside `iu-api`; a Credits tab with burn-down per pool against its
cycle, projected unspent credit, picks and fallbacks, and cache-hit rate per caller.

## Callers that move

| Caller | Today | Change |
|-|-|-|
| agw transports (`iu-*`, the direct `anthropic` wire) | **done:** the gateway (`AGW_GATEWAY_URL`, the API secret as caller `agw`); `.env.tpl` holds no provider key, `iu.env` and `IU_KEY_ID` are gone | — |
| agw OpenCode providers | **done:** the gateway with the `agw-opencode` door token (`AGW_GATEWAY_TOOL_TOKEN`, read by `scripts/launch.sh`) | — |
| Hermes | **done:** the gateway, with the `hermes` door token | — |
| dotfiles `oc`, modelpick | **done** on the mini: the gateway, with their door tokens (`oc`, `modelpick`) in `data/door-tokens`; without that file (the MacBook) IU directly | — |
| `ntfy-mac` (the NtfyMac app on the MacBook) | **done:** production; Haiku summaries of missed notifications, over the tailnet door with the `ntfy-mac` door token in `x-api-key` (model alias `haiku`); the token is `op://mini/agent-workflows/ntfy-mac-door-token` | — |
| email-gateway (VPS), Karakeep (homelab) | IU | later, over Tailscale, once the gateway has run clean for two weeks |
| Claude Code, Athena Teamchat | subscription, Athena relay | never |

## Seats

Owner, 2026-11-02 (Wave 6): agw runs on Claude with a deliberate model and effort per seat, measured where an eval
suite exists. The table and its tiers are `packages/routes` (README §Tiers); the picks and their evidence are
`modelpick/docs/decisions/agw-text-seats.md`.

- **Claude is primary for every text and agent seat**, on the credit while a pool has it. Each Claude route falls back
  onto GPT on IU, never onto IU's Claude (`x-agw-fallback: none`); only `prose.write` and the pinned eval seats have no fallback.
- **A reviewer of Claude-written output stays on another lab:** `podcast.review` judges what a Claude writer (a Claude
  seat) produced, and a critic of the same lab shares its blind spots. The route guard test refuses a Claude model.
- **Speech, transcription, image and `decide` stay on IU.** The credit pays only for Anthropic's Messages API; those
  models are not Claude's. `decide` also judges the scorers' sub-scores; the review eval's judges are pinned seats of their own (`eval.judge` on Claude, `eval.judge.b` on GPT).
- **Opus only in the `EXPERT` tier** (the factory's telemetry and throughput judges; reasons in `packages/routes/README.md` §Tiers) or where an arm shows it beats Sonnet beyond the CI on the seat's own suite. Otherwise the
  seat stays on Sonnet or Haiku.
- **Pick order per seat:** score first, then wall time. Cost counts only past the credit pacing line (§Credit pacing):
  below it the credit is spent anyway.

## Thinking at effort none

Probed 2026-11-16 through the gateway, Haiku 5.5, one call per variant on a 10-line grouping prompt (the factory digest's
shape), counting `usage.output_tokens_details.thinking_tokens`:

| Request | thinking tokens | output tokens | content blocks |
|-|-|-|-|
| `thinking` omitted, `output_config.format` set | 197 | 488 | `thinking`, `text` |
| `thinking: {type: 'disabled'}`, `output_config.format` set | 0 | 295 | `text` |
| `thinking` omitted, no schema | 284 | 523 | `thinking`, `text` |
| `thinking: {type: 'disabled'}`, no schema | 0 | 184 | `text` |

The model thinks when `thinking` is absent, so the 52 to 74 % reasoning share the ledger showed on `effort: none` routes
(`digest`, `factory.digest`, `factory-classify`) was adaptive thinking the request never switched off, not a different kind of token. On a one-line
classification prompt the model chose not to think either way (56 against 58 output tokens): the share depends on the
task. The `anthropic` wire therefore sends `thinking: {type: 'disabled'}` at effort `none` (`transports/anthropic.ts`),
and `thinking: {type: 'adaptive'}` plus `output_config.effort` for any other effort; a route with no effort sends neither.
`disabled` is accepted together with `output_config.format` (no `effort` is sent with it). Sonnet and Opus (5.5 and
5.6) reject `disabled` (400), which is why the route table refuses effort `none` on both (`effortsOf`). `thinking_tokens` is
what the gateway moves into `usage.records.reasoning_tokens` (`tee.ts`); the capabilities' own `Usage` still reports
`reasoning: 0` on this wire, as thinking sits inside `output_tokens` there.

## Live voice

IU serves the Live API since 2026-12-30 (`docs/spikes/live.md`), and the gateway carries all of it. The WebRTC create, `POST /openai/v1/live/sessions`, passes like any request. WebSockets (`live.ts`) run on exactly the paths below, and every other upgrade is a JSON 404, so the gateway stays a list of known doors.

| Path | For |
|-|-|
| `/openai/v1/live/sessions` | A WebSocket session |
| `/openai/v1/live/sessions/<id>/attach` | The sideband of a session |
| `/gemini/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | Gemini Live |

- **Door and upstream:** Auth works as for HTTP, so a missing or wrong token is a 401 and nothing goes upstream. The handshake to IU carries the IU key, with no caller credentials or `sec-websocket-*` headers (a subprotocol can carry a token), and the query string is dropped.
- **Order:** IU's socket opens before the caller's is accepted, so a refusal is a 502 naming IU's status (`upstream socket answered 429`). Frames pass both ways unchanged and are never logged.
- **Ends:** A close on one side closes the other with its code (1006 becomes 1011, 1005 becomes 1000). No idle timeout cuts a session: a quiet caller is pinged, but 30 minutes of silence from IU ends it. Shutdown drain waits for open sockets as for streams, then closes both sides with 1001.
- **Usage:** Caller `agw` with `x-agw-usage: caller` writes its own row. Any other socket gets one gateway row and span with its length (`duration_ms`, `raw.seconds`), without tokens or cost. WebRTC media goes from client to provider, so only an attached server sees its `session.usage` events.

The Realtime API's WebRTC exchange (`POST /openai/v1/realtime/calls`) passes through like any other request.

## Open

- The Admin API works on a one-person org (Wave 1, `iu` and `me`); units and credit basis are proven on `iu` only, `me`
  had no spend yet.
- Whether the personal IU key's $500 is enforced by IU or only a portal figure. While credit lasts it barely matters.
- The org Admin keys sit in the mini's shared secrets cache, so any agent that can run `secrets-run` holds Admin authority over the credit orgs. An owner decision; the least-privilege option is a cache scope for the reconciler alone.
