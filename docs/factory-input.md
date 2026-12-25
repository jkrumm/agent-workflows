# Factory input: what the re-plan can build on

**TLDR.** What the factory (`software-factory`: `docs/architecture.md`, `docs/decisions.md`) builds on: a running, journaled,
evaluated workflow host on the mini, reached only through `agw`. Build stations as workflows on it.
Don't build a second runtime, a second CLI, or a second usage path.

Written at the close of Wave 11, 2026-10-29. `docs/concept.md` is the design; this page lists what is
proven live, what the factory gets for free, and what is still open.

## What exists and is proven live

| Piece | State | Where |
|-|-|-|
| **Runtime** | own journal on Postgres (`agent_workflows`): four step kinds (`code`, `effect`, `agent`, `workflow`), replay by step id, effect keys, leases with fencing, cancel/steer, recovery tick, bounded runs; survives a redeploy mid-run | `packages/runtime`, concept §3 |
| **Middleware** | `run/pre … run/post` on every workflow and step: run record and fingerprint, `purpose` tag, spans to ClickStack, usage outbox to Postgres (`usage.records`, `usage.sessions`), runaway caps, wallet gate | `packages/middleware`, `packages/limits`, §4–§5 |
| **Routes** | the only home of model ids; per-route effort, fallback on provider balance (402, 503 "Insufficient Balance", Anthropic's 400 "credit balance is too low") | `packages/routes`, `agw routes` |
| **Capabilities** | one zod definition = import, HTTP and CLI; `internal` for in-process only | `packages/capabilities`, v3.10 |
| **OpenCode host** | one pinned build (`make install-opencode`), deny-by-default sessions, a host-wide tool gate, re-attach across server restarts | `packages/opencode-host`, §8 |
| **CLI** | `agw`, generated from the registry; `--format json\|plain`, idempotency keys, `run status\|wait\|cancel` | `packages/cli`, §9 |
| **Evals** | scorers, `agw eval run\|compare`, reproducibility check before a set judges, friction counters, `agw retrospective`, learnings | `packages/eval`, §6–§7 |
| **Audio** | its own process, OpenAI-compatible TTS/STT door with per-caller tokens (Hermes, MacWhisper, iris) | `packages/audio` |
| **Deploy** | release directories with rollback, fail-closed on the secrets cache, `make verify` proves a priced run end to end | AGENTS.md §Validate / Deploy / Verify |

Workflows on it (`agw schema --index` lists every live command): check, research, otel, brain, diagram, prose-gate, prose-polish, image, image-icon, image-sheet, podcast,
iris-gist, iris-triage, vault-steward, overview, eval, eval-mine, retrospective, learnings, smoke, and, for the factory, (`factory-classify` was removed on 2026-11-17: software-factory dropped the Classify station), `factory-steward` (what ends a stalled Issue's stall: wake, requeue, backoff, drop, an errand or none, never a question for the owner; an agent with a shell over the repo's checkout and the lead's worktree, the factory's read verbs and the telemetry reads, which looks before it answers and lists what it ran in `checked`; `packages/host/src/workflows/factory-steward/README.md`), `factory-triage` (amend, settled-by-a-recently-closed-Issue or new for a signal, and the kind and size of a new Issue; `packages/host/src/workflows/factory-triage/README.md`), `factory-screen` (promote, dismiss or leave for a held signal, with the Issue it duplicates or the repo it belongs to; `packages/host/src/workflows/factory-screen/README.md`), `factory-errand` (whether an Errand, a lead's "I need the owner's hands", is worth paging the owner: pass or turn_away; an agent with a shell over the optional checkout, which tries the other way as far as a read goes before it names it and asks the mini's sudo list about a root step; `packages/host/src/workflows/factory-errand/README.md`), `factory-errand-needed` (whether an open request for the owner's hands with no check command is still needed: needed, not_needed or unsure; `packages/host/src/workflows/factory-errand-needed/README.md`), `factory-hygiene` (stale and filler findings over a read-only checkout, from an agent with read-only tools; `packages/host/src/workflows/factory-hygiene/README.md`), `telemetry-review` (one product's telemetry read against its code, weekly and after a ship; the code half gathers from ClickStack and `git log` with no model and ends `quiet` with no session when nothing stands out, otherwise an agent with read tools and three ClickStack reads answers typed findings (capture, alert, kpi, query, fix) that a guard holds to the queries it ran; `packages/host/src/workflows/telemetry-review/README.md`), `factory-plan` (the plan steward: typed plan changes with proofs, among them a bounded `prio` and `seat`, or nothing, when work in one project stops moving; an agent with a shell in the checkout and the factory's read verbs; `packages/host/src/workflows/factory-plan/README.md`), `factory-throughput` (the Throughput Engineer's judgment: at most five typed items over a packet the factory builds, from a read-only agent over the repos' checkouts; `packages/host/src/workflows/factory-throughput/README.md`), and `digest` (short texts for a batch of up to 64 items: heading, session, reply, window; `packages/host/src/workflows/digest/README.md`). Callers: Claude Code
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
  `purpose` and caller, and recorded in the Postgres `usage` schema. No station writes its own usage code.
- **Model choice by name.** A station asks for a route, never a model id; fallback is per route.
- **Measurement.** A station with an eval set can answer a model or prompt question with numbers in
  one `eval compare`. Write the decision rule before the first run (Waves 6–7).
- **One door.** Claude Code and Hermes reach a new station the day it registers: the CLI is generated.

## Open, not built

- **Promote-after-gate for OpenCode upgrades** (#67 review): today `install-opencode` switches `current`
  before `make verify` has seen the new build.
- **One shared OpenCode server and gateway door token** for every agent stays an accepted risk (v3.2, narrowed by v3.18).
- **No multi-host story.** Everything runs on the mini; the VPS hosts nothing of the platform.
