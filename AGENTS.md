# agent-workflows — Agent Instructions

## What this repo is

The one platform for every repetitive agent job on the Mac mini: review, check, research, otel, brain, diagrams, prose, podcasts, images. The unit is the **workflow** (typed in/out, versioned, evaluated); every workflow runs inside the same middleware; Claude Code and Hermes reach all of it through one generated `agw` CLI. **`docs/concept.md` is the design (principles: §0) and wins on any difference with this file.**
Text and agent seats take their model from a tier in `packages/routes/src/table/_shared.ts`: `FAST`, `EASY`, `QUICK`, `HARD`, `EXPERT` (Claude) or `DECIDE` (the IU decision API, not Claude). Off the tiers on purpose: `podcast.review` (GPT) and the four pinned eval seats. The inference gateway (`packages/gateway`) holds every provider key; agw holds none.

## Public repo

This repo is public. Never commit IPs, hostnames, internal URLs, tokens, usernames or account ids.
Configuration comes from the environment; templates are `.env.tpl` files of `op://` refs resolved
by `secrets-run` on the mini. Placeholders: `<your-domain>`, `<tailscale-ip>`, `example.com`.
CI runs on GitHub-hosted runners (public repo).

## Who builds it

Work reaches this repo as factory Issues, one lead per Issue (software-factory owns the lifecycle, deploy and
verification). Claude sessions run on the Max subscriptions only. API tokens (IU, the credit pools' Anthropic keys)
serve agent steps inside workflows and research, and the gateway holds them: agw itself holds no provider key.

## Review flow (every change)

1. A cheap check while building: `make test-files FILES='<paths>'`, bare. Never type a `factory slot run` label for tests.
2. Read the diff, including a subagent's: a report is a claim, the diff is the proof.
3. `/review` — review v4 (below): `agw review prepare` → the reviewer agent → `agw review submit` → `dispose` every
   important finding. The router picks the tier from the diff and `REVIEW.md`'s globs (rules: `packages/host/src/review/README.md` §Routing); `--min deep` for the runtime, middleware, CLI contract
   and anything security-adjacent.
4. `make check-fast` after each change (CI's `make check` is the full gate on the pull request head).
5. After a deploy on the mini, `@verifier` proves the wiring live: run record in Postgres, spans in ClickStack,
   usage rows in the `usage` schema, the CLI end to end.

Review v4 is the only review: host operations `agw review prepare|submit|dispose|status|route|covered|cancel|stats` over a Postgres ledger, routed by `REVIEW.md`'s globs. The ledger, the repeat-`prepare` and `a..b` rules, and what `covered` proves: `docs/review-v4.md`. The reviewer agent's live definition: dotfiles `agents/reviewer.md`.

## Other repos this one touches

One agent per checkout, always. Cross-repo edits go through a worktree or wait for the checkout to
be free (`agw agents`).

| Repo | Why |
|-|-|
| vps | backup, restore drill and health probe of the mini's Postgres (`docs/mini-postgres.md`) |
| dotfiles | architecture map, Herdr groups, skills, global CLAUDE.md, the reviewer agent, the mini's Postgres roles and databases (`config/postgres/cluster.yaml`) |
| usage-tracker | owns the `usage` schema agw writes its usage rows into (`migrations/pg`) |
| argo | reads the `usage` rows |
| hermes-agent, `~/.hermes` | calls `agw`, the audio door and the gateway |

PR-required repos (`~/.claude/pr-required-repos.json`) go through a PR, self-review, merge.

## Validate / Deploy / Verify

Bun workspaces (`packages/*`). `docs/spikes/**` is excluded from every tool. Lint (`.oxlintrc.json`), format keys (`oxfmt.config.ts`, `printWidth` 120 as a named exception to the base's 100) and `tsconfig.base.json` extend `basalt-config` (exact version in `package.json`; `bunfig.toml` lists what the release-age hold exempts); the tool versions the base names (Bun, oxlint, TypeScript) are pinned exactly to it, and rules or flags the repo lowers are commented with their count in the files. A rule or version change belongs in basalt-config, not here. The full table, every gate and the CI and Postgres paragraphs: `docs/validate-deploy-verify.md`. Read it before a deploy, a verify, a live-routes run or a change to a Makefile gate.

| Command | Does |
|-|-|
| `make check` | Frozen install, mini-registry lint, `make static` (no test slot: the basalt-config pin compare, `bun fmt`, `bun lint` type-aware at `--deny-warnings`, the Effect lint of `.claude/rules/effect.md`, `bun check`, the README picture check `basalt-ui diagram --check`), `make usage`, `make test` (the merge train's gate). Needs Postgres: `AGW_TEST_PG_URL`, else a private cluster it starts (`scripts/test-env.sh`). |
| `make test-files FILES='…'` | Only those tests, with their Postgres, in the `tests` step (step host when the mini would make them wait). |
| `make check-fast` | The lead tier (`project.yaml` `checks`): install, registry lint, `make static`, `make usage`, `make test-fast` (the repo scans and the tests near the change first, those that name a changed non-TypeScript path among them; then `bun test --changed` against the merge base for the tests the branch's TypeScript reaches, none without changed TypeScript under `packages/`; the whole suite only for changed test support, an untracked path or no merge base; stops at the first failed file). CI runs `make check` on the pull request head and the merge waits for it. |
| `make deploy` | Releases `origin/master` to `~/.agent-workflows/releases/<sha>` and restarts the LaunchAgents from it. A release that never turns healthy rolls back. |
| `make verify` | Exits 0 only when the deployed sha is `origin/master`, `/health` is ok, and the smoke run and `agw llm title` each land a `done` run with priced usage, the gateway calls land their usage rows, and the doors, the hdx allowlist and the OpenCode build pass (all checks: `scripts/verify.sh`). |
| `make live-routes` | One real call per text or agent route; media routes and `decide` are not covered. Costs cents. |
| `make live-opencode` | The OpenCode live suites in one slot, stopped at the first failed test. Costs cents. |
| `make hyperdx-apply` | Upserts the prod dashboard and alerts. A definition change is not live until it runs. |
| `make install-opencode` | Pinned OpenCode build. Run it in the main checkout: refused from a worktree. |
| `make research-chrome` | Headed Chrome LaunchAgent that `web.fetch` falls back to. |
| `make test-timings` | Re-records test timings. Run it on an idle machine and commit the result. |
| `make version` | The deployed sha, one line, read-only. |

## Caching

A model call's caching is its caller's to arrange.

- Fixed instructions go in `system`, per-request data in the prompt.
- Stable parts first, cut with `cacheBreaks`; no per-call random value or timestamp ahead of a break.
- Minimum cacheable prefix: 512 tokens on Claude, 1,024 on OpenAI.
- A GPT-5.6 or later model (Terra, Luna: the Claude tiers' fallback) caches only at a breakpoint: the end of the latest user
  message, the end of an initial system block of 1,024 tokens or more, or one marked in the request. A prefix that ends mid-message reads nothing, so a call that sends `cacheBreaks`
  gets them on the `iu-openai` wire as `prompt_cache_breakpoint` parts in explicit-only mode.
- Enforced by `packages/capabilities/src/cache-shape.test.ts` (every `anthropic` route) and usage-tracker's health check
  (calls with long prompts and zero cache reads).
- An unavoidable exception goes in that test's `EXEMPT` table with its reason.

## Gotchas

Full text with the mechanisms behind each: `docs/gotchas.md`. Read it before you change the deploy, the gateway, the doors, the secrets handling or a CLI verb's shape.

- **A release is what runs, never a checkout.** Never edit a release; the dev checkout and its dirty tree never go live.
- **The host fails closed on the secrets cache.** A new `op://` ref in `.env.tpl` or `.env.gateway.tpl` must be seeded before the deploy that needs it. Never `op read` on the mini: use `secrets-run`.
- **No provider key in `.env.tpl`.** The host reaches models through the gateway (`AGW_GATEWAY_URL`).
- **Callers outlive a release.** Never remove or change the meaning of a flag or verb in the change that introduces its replacement. Remove the old one a release later, once `rg` over `~/SourceRoot` finds no caller. A step whose meaning or output shape changes takes a new step id.
- **Never point an LLM probe at a bare `opencode run`.** Use `opencode-safe` and `timeout`.
- **Docker only through Makefile targets; dev servers are never started by agents.**
- **`docs/concept.md` changes only with a version note at the top and a retro-log entry.**
