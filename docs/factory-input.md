# Factory input: what the re-plan can build on

**TLDR.** The platform (concept §11, P0–P6) is done and the three gateways are retired. The factory
re-plan (`software-factory`: `docs/decisions.md`, `docs/design.md`, `docs/program.md`) starts from a running, journaled,
evaluated workflow host on the mini, reached only through `agw`. Build stations as workflows on it.
Don't build a second runtime, a second CLI, or a second usage path.

Written at the close of Wave 11, 2026-10-29. `docs/concept.md` is the design; this page lists what is
proven live, what the factory gets for free, and what is still open.

## What exists and is proven live

| Piece | State | Where |
|-|-|-|
| **Runtime** | own journal on Postgres (`agent_workflows`): three step kinds, replay by step id, effect keys, leases with fencing, cancel/steer, recovery tick, bounded runs; survives a redeploy mid-run | `packages/runtime`, concept §3 |
| **Middleware** | `run/pre … run/post` on every workflow and step: run record and fingerprint, `purpose` tag, spans to ClickStack, usage outbox to Argo, runaway caps, wallet gate | `packages/middleware`, `packages/limits`, §4–§5 |
| **Routes** | the only home of model ids; per-route effort, fallback on provider balance (402, 503 "Insufficient Balance", Anthropic's 400 "credit balance is too low") | `packages/routes`, `agw routes` |
| **Capabilities** | one zod definition = import, HTTP and CLI; `internal` for in-process only | `packages/capabilities`, v3.10 |
| **OpenCode host** | one pinned build (`make install-opencode`), deny-by-default sessions, a host-wide tool gate, re-attach across server restarts | `packages/opencode-host`, §8 |
| **CLI** | `agw`, generated from the registry; `--format json\|plain`, idempotency keys, `run status\|wait\|cancel` | `packages/cli`, §9 |
| **Evals** | scorers, `agw eval run\|compare`, reproducibility check before a set judges, friction counters, `agw retrospective`, learnings | `packages/eval`, §6–§7 |
| **Audio** | its own process, OpenAI-compatible TTS/STT door with per-caller tokens (Hermes, MacWhisper, iris) | `packages/audio` |
| **Deploy** | release directories with rollback, fail-closed on the secrets cache, `make verify` proves a priced run end to end | AGENTS.md §Validate / Deploy / Verify |

Workflows on it: review, check, research, otel, brain, diagram, prose (+ polish, gate), image, image-icon, podcast,
narrative, vault-steward, overview, triage, decide, eval, retrospective, learnings, smoke, and, for the factory, (`factory-classify` was removed on 2026-11-17: software-factory dropped the Classify station), `factory-steward` (what ends a stalled Issue's stall: wake, requeue, backoff, drop, an errand or none, never a question for the owner; an agent with a shell over the repo's checkout and the lead's worktree, the factory's read verbs and the telemetry reads, which looks before it answers and lists what it ran in `checked`; `packages/host/src/workflows/factory-steward/README.md`), `factory-triage` (amend, settled-by-a-recently-closed-Issue or new for a signal, and the `after` edges of a new Issue; `packages/host/src/workflows/factory-triage/README.md`), `factory-screen` (promote, dismiss or leave for a held signal, with the Issue it duplicates or the repo it belongs to; `packages/host/src/workflows/factory-screen/README.md`), `factory-errand` (whether an Errand, a lead's "I need the owner's hands", is worth paging the owner: pass or turn_away; an agent with a shell over the optional checkout, which tries the other way as far as a read goes before it names it and asks the mini's sudo list about a root step; `packages/host/src/workflows/factory-errand/README.md`), `factory-errand-needed` (whether an open request for the owner's hands with no check command is still needed: needed, not_needed or unsure; `packages/host/src/workflows/factory-errand-needed/README.md`), `factory-hygiene` (stale and filler findings over a read-only checkout, from an agent with read-only tools; `packages/host/src/workflows/factory-hygiene/README.md`), `telemetry-review` (one product's telemetry read against its code, weekly and after a ship; the code half gathers from ClickStack and `git log` with no model and ends `quiet` with no session when nothing stands out, otherwise an agent with read tools and three ClickStack reads answers typed findings (capture, alert, kpi, query, fix) that a guard holds to the queries it ran; `packages/host/src/workflows/telemetry-review/README.md`), `factory-plan` (the plan steward: typed plan changes with proofs, among them a bounded `prio` and `seat`, or nothing, when work in one project stops moving; an agent with a shell in the checkout and the factory's read verbs; `packages/host/src/workflows/factory-plan/README.md`), `factory-throughput` (the Throughput Engineer's judgment: at most five typed items over a packet the factory builds, from a read-only agent over the repos' checkouts; `packages/host/src/workflows/factory-throughput/README.md`), and `digest` (short texts for a batch of up to 64 items: heading, session, reply, window; `packages/host/src/workflows/digest/README.md`). Callers: Claude Code
skills, Hermes, iris, Argo (overview, usage), usage-tracker (runtimes outside the platform only).

## The case file

Every factory judge (`factory-steward`, `-triage`, `-screen`, `-errand`, `-errand-needed`) takes one
optional input, `case`: what the factory holds about the judgment beyond the request itself. One schema
(`packages/capabilities/src/capabilities/factory-case.ts`), every part optional, every text untrusted data.

| Part | Holds |
|-|-|
| `issue` | `{text, facts}`: the Issue as filed and its facts |
| `ownerNotes` | `[{at, text}]`: the owner's notes, oldest first |
| `repo` | `{project, agents}`: the project.yaml summary and the head of AGENTS.md |
| `open` | `[{id, title, summary, state, after[], before[]}]`: the repo's open Issues with their edges |
| `plan` | the plan rows of the Issue and its neighbours, as text |
| `precedents` | `[{at, subject, answer, outcome}]`: this judge's earlier answers in the repo, newest first; `outcome` is `stood`, `overruled`, `raised_again` or `unknown` |
| `pane` | steward only: the last lines of the lead's terminal (stripped from every other judge's input) |

The parts go into the prompt as their own CASE block under the prompt's fence nonce, after the request, with one line per
present part saying what it is for in that judge's work (`factory-triage` puts `repo` and `open` ahead of the request, for
the prompt cache: its README). The whole case is capped at 100,000 characters of text (a case of
60,000 is accepted); a longer one is refused with the request, never cut. A request without a case, or with an empty one,
gets exactly the prompt it got before the case existed.

## What a factory station gets for free

- **Durability.** A station that is a workflow resumes after a crash or deploy at its last journaled
  step. Long agent steps re-attach; liveness is an idle watchdog, not a ceiling (D5).
- **Cost and trace per run.** Every run is priced (or "cost unknown", never 0), traced, tagged with
  `purpose` and caller, and projected to Argo. No station writes its own usage code.
- **Model choice by name.** A station asks for a route, never a model id; fallback is per route.
- **Measurement.** A station with an eval set can answer a model or prompt question with numbers in
  one `eval compare`. Write the decision rule before the first run (Waves 6–7).
- **One door.** Claude Code and Hermes reach a new station the day it registers: the CLI is generated.

## Rules the build learned (carry them into the factory)

- **Verify before building.** Three times the inventory was wrong in the cheap direction (Argo
  projection already right, iris needed no port) and twice in the expensive one (the platform itself
  depended on agent-gateway's OpenCode build; MacWhisper was an undocumented caller). Read access logs
  for callers, not only code.
- **Pre-registered rules turn verdicts into queries.** Name the aggregation (per item vs mean).
- **A design change beats patch rounds.** When a review round finds the same class twice, re-brief.
- **Live criteria catch what tests pass.** Best-effort steps need one; so do JSON shapes quoted in docs.
- **Registration by directory**, never a shared registry file: it removed the merge collisions.
- **The lead's review on Max is the review step.** Security reviews changed designs, not only diffs.
- **Load is the fleet's main flake source.** The mini runs at load 60–120 when several fleets work;
  tests scale their timeouts by load, and a red test in an untouched file is re-run before it blocks.

## Open, not built

- **Promote-after-gate for OpenCode upgrades** (#67 review): today `install-opencode` switches `current`
  before `make verify` has seen the new build.
- **Review rework** (owner: later, outside this plan): recall is low on the paired set (Haiku angles
  0.017, Sonnet 0.13 at 9.4× cost).
- **IU constraint**: the DeepSeek provider balance; routes fall back, the gateway `/review` is off for
  the fleet until lifted.
- **One shared OpenCode server and IU key** for every agent stays an accepted risk (v3.2).
- **No multi-host story.** Everything runs on the mini; the VPS hosts nothing of the platform.
