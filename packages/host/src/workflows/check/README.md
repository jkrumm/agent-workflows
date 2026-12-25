# check

The repo's validation as a workflow: `agw check --cwd <dir> [--commands '["…"]'] [--step-timeout-seconds N]`.
Output is the legacy `CHECK_OUTPUT`, a drop-in for today's callers: `{ passed, steps: [{ name, passed, errors? }], summary }`,
`name` a non-empty string, by convention `format | lint | typecheck | test | fallow | check`.

Behaviour is ported from agent-gateway's `check`, the code is written fresh. Legacy references, for the diff of intent:

| Here | Legacy (`agent-gateway/server`) |
|-|-|
| `make.ts` `makeDatabaseHasCheckTarget`, `hasMakeCheckTarget` | `jobs/handlers/check.ts` `makeDatabaseHasCheckTarget`, `hasMakeCheckTarget` (`make -p -q`, 5 s probe) |
| `exec.ts` idle watchdog, process-group kill, `PWD` pin, drain grace | `check.ts` `runStep` |
| `env.ts` `commandEnv` | `mcp/worker-shared.ts` `scrubSensitiveEnv`, the `CLAUDE_CODE_OAUTH_TOKEN` delete in `runStep` |
| `agents/check/skills/run-step/run-step.sh` | `check.ts` `idleWatchdogBlock` (`run_step`) |
| `index.ts` `contractCheck`, `commandsCheck`, `errorLines`, `stepResult` | `check.ts` `runRepoContractCheck`, `makeCheckErrorLines`, `runStep` verdicts |
| `index.ts` `agentCheck` (one retry on invalid JSON) | `check.ts` `runCheck` tail, `lib/worker-io.ts` `JSON_ONLY_RETRY` |
| `prompt.ts` `agentIdleMs`, `agentPrompt` | `check.ts` `checkSessionIdleTimeoutMs`, `explicitCommandsPrompt`, `idleWatchdogBlock` (OpenCode variant) |
| `agents/check/AGENTS.md` | `skills/check.md` plus the explicit-commands prompt |

## Paths

1. **Caller commands, no LLM.** With `commands`, each entry runs through `sh -c` in `cwd`, in order, inside
   one journaled step (`commands`; a step id is a literal, so a resume runs them all again) through the same `runStep` as the contract path: the idle watchdog, the
   output tail, the exit code. A red command does not stop the rest; the report holds every step that ran. A step is
   named `format | lint | typecheck | test` by what the command runs (`commandStepName`), else after its tool
   (`cargo audit` is `cargo`); a bare `make check` is `check`, as on the contract path; `bun check` is `typecheck`. `typecheck`, `test` and a bare `make check` steps wait for a factory test slot and get the test idle window (a command with `bun check`, `bun lint` or `bun fmt` never does: seconds),
   the others the step window (§Machine budget); `errors` are the last 50 non-empty lines, 500 characters each, minus bun's `(pass)`, `(skip)` and `(todo)` test lines (kept only when nothing else was printed), and an
   idle kill says `no output for Ns`. The summary is `All N steps passed`, else `K/N steps failed: <command> failed
   (exit C); …`. The caller's commands win over `make check`; no Makefile probe and no `fallow`.
2. **Makefile contract, no LLM.** No `commands` and the Makefile (`GNUmakefile`, `makefile`, `Makefile`) has a real
   `check:` rule: step `make-check` runs `make check`, step `fallow` runs `fallow audit --quiet` when fallow is
   installed and the repo has a remote (also after a red `make check`). `errors` are the last 50 non-empty output
   lines, 500 characters each, minus bun's `(pass)`, `(skip)` and `(todo)` test lines; nothing else of the log is kept. A `check-foo` target, a recipe-less `check:`, a file
   named `check` or a catch-all `%:` rule is not a contract.
3. **Agent, discovery only.** Neither `commands` nor a `make check` target: one agent step (`agent`, agent `check`,
   route `check`) discovers the ecosystem's validators per the guide in `AGENTS.md`. The agent works in its compiled
   location, so the step passes `options.allowDirectories: [cwd]` and the prompt names `cwd`. The step is a JSON step:
   the report comes back through the host's `submit_result` tool (`packages/opencode-host` README §Structured output).
   A turn without a valid call (or a step name outside the contract) fails the step as `invalid_output`; one more
   session (`agent-retry`) gets the same prompt with `SUBMIT_RESULT_RETRY` as its `tail` (submit the report through the tool; it is a
   new session, so running the steps again is expected). A second miss ends the run `done` with `passed: false`,
   `steps: []` and a summary. Any other step failure fails the run.

`plan` is a journaled step with a retry policy (3 attempts): it decides the contract path (and whether fallow applies),
so a resume takes the same path without re-probing; `commands` decide their path by the input alone. It refuses a `cwd` that is not an existing git work tree (the run
ends `failed`, kind `invalid_input`), but only on a definitive answer: no such directory, or `git` exiting 128 with
"not a git repository", or `false`. Any other probe failure throws and is retried, never journaled as a verdict
about the caller's input. Every probe gets the step's abort signal. The `make -p -q` probe has 30 s (a short wall
silently sends the run to the paid agent path on a loaded host) and keeps the whole output; a probe that times out
or comes back cut is logged and falls back to the agent path.

A command killed by a signal the host did not send (an OOM kill, an operator) is not a red: the step throws
`InfraError` and runs again.

## Agent path watchdog

In discovery the agent runs every command through `agents/check/skills/run-step/run-step.sh <cwd> <idle-seconds> '<command>'`
(ported from legacy's `run_step`): the command is killed alone after `idle-seconds` without new output, the wrapper
prints `run-step: IDLE_TIMEOUT no output for Ns` and exits 124, and the agent records that step as failed with
"no output for Ns — likely a watch-mode runner or a hung process" and goes on, so the report keeps the other steps.
The windows are the request's: `stepTimeoutSeconds`, else 180 s (600 s for the test step). The wrapper `cd`s into
the checked tree itself and is called from the agent's session directory, so the agent never needs the location's
absolute path. Not yet exercised against the real OpenCode host (`allowDirectories` is the other open part).

The script re-executes itself under bash. The group kill needs job control (`set -m`) and `kill -- -PGID`, which dash
(Debian/Ubuntu's `sh`) does not support without a tty, so there the kill reached nothing. Bash is required; a host
without it fails loudly rather than leaving the command running.

## Credentials and orphans

Every spawn (`make check`, `fallow`, the `make -p -q` probe, the git probes) runs with the host's environment minus
anything credential-shaped: legacy's pattern (`TOKEN|SECRET|PASSWORD|PASSWD|_KEY|APIKEY|API_KEY|CREDENTIAL|BEARER|SESSION_ID`,
case-insensitive, no exemptions, so `CLAUDE_CODE_OAUTH_TOKEN` goes too) plus `AUTHORIZATION`, `AGW_PG_URL`, `USAGE_PG_URL`, `IU_*` and
`OTEL_EXPORTER_OTLP_*` (the endpoint too: a validated repo's spans would reach the host agent and its key). A `$(shell …)` in an untrusted Makefile runs in the probe as well.

Make's own recursion state (`MAKELEVEL`, `MAKEFLAGS`, `MFLAGS`, `MAKEOVERRIDES`, `GNUMAKEFLAGS`, `MAKEFILES`,
`MAKE_TERMOUT`, `MAKE_TERMERR`) is dropped too: when the host itself runs under `make` (CI: `make check` → `bun test`),
the validated repo's `make` would otherwise be a sub-make that obeys the host's `-j`/`-k`/`-n` and jobserver and, on
GNU make 4, prints `Entering directory`. Every validated `make`, the probe included, starts top-level.

Each command's process group (pgid and start time) is recorded in `<state dir>/check/<run>_<step>.group` while it
runs. A step that starts first kills a recorded group that is still alive (a host crash between spawn and reap leaves
one); a leader whose start time differs is a reused pid and is left alone. The final group kill runs only after an
idle kill, an abort, or a drain that did not finish, never after a clean reap.

## Idle, never a wall clock

A command is killed only after `stepTimeoutSeconds` (default 180 s; 600 s for `make check`, which bundles the tests,
for a caller's `typecheck` and `test` commands, except one with `bun check`, `bun lint` or `bun fmt`, and for the agent's test step) without a new byte of output. The exec port's watchdog is re-armed per chunk, so a slow
chatty suite runs as long as it needs. The runtime's step idle timer is a backstop (window + 60 s) fed by the same
chunks (`scope.progress`); it never fires before the port's own watchdog. Only helper subprocesses have wall caps
(`git`, 30 s; `make -p -q`, 5 s). The agent step's idle window is the legacy one: the larger of the runtime default
and the longest step window + 120 s, because a shell call writes nothing to the session while it runs.

## Exec port

`Exec` (`exec.ts`) is `{ run, which }`; `createCheckWorkflows({ exec })` injects it, `bunExec` (`Bun.spawn`, own
process group, scrubbed host environment with `PWD` pinned to `cwd`) is the default. A drain read error ends the
stream; it never throws out of `run`. What leaves a step is the truncated tail in `errors`.

## Machine budget (the factory test slot)

When `factory` is on PATH (the mini), the heavy phase runs inside `factory slot run --name agw-check:<repo> -- …`
(`slot.ts`), so every agent's check on the machine shares the factory's test slots (`FACTORY_SLOTS`). `<repo>` is the
repo's directory name; a linked worktree (`<repo>/.claude/worktrees/<name>`) is named after its repo. CI and machines
without `factory` run exactly as before.

- **Makefile path:** the whole `make check` is wrapped (it bundles install, format, lint, typecheck and the tests; only the
  repo's Makefile could split the heavy part out). `fallow` is not wrapped.
- **Commands path:** each `typecheck` or `test` command, and a bare `make check`, is wrapped alone (`factory slot run … -- sh -c '<command>'`);
  format, lint, any command with `bun check`, `bun lint` or `bun fmt`, and any other command run unwrapped. A command that finds no slot is that step's `machine busy`
  verdict and the rest still run.
- **Agent path:** `run-step.sh <cwd> <idle> '<cmd>' slot` wraps one command; the agent passes `slot` for the typecheck and
  test steps (`agents/check/AGENTS.md`), not for format, lint or `bun check`.
- **Waiting is silent**, so the idle window of a wrapped command (and of the agent session) grows by
  `FACTORY_SLOT_WAIT_MS` (default 45 min, the slot CLI's own wait). The cost: a command that hangs after its slot was
  granted is killed that much later.
- **No slot within the wait** is `factory slot run` exiting 75 with `factory: no test slot within …` and the command not
  run. That is reported as `machine busy, not a failure: …` (step `passed: false`, the summary starting with those words;
  `fallow` is skipped; the shell wrapper prints `run-step: MACHINE_BUSY` and exits 75). A command that itself exits 75
  without that line is an ordinary red. An outage of the factory server is the slot CLI's concern: it runs the command
  anyway.
- **Worker cap**, half the cores (at least one), by each runner's own mechanism (researched 2026-11-05):

  | Runner | Cap | Applied |
  |-|-|-|
  | vitest (v4+) | `VITEST_MAX_WORKERS` (also `--maxWorkers`) | env, on every wrapped command |
  | jest | `--maxWorkers=<n or %>` only, no variable | flag; the discovery agent adds it to a plain jest test command, a caller's command runs verbatim |
  | `bun test` | serial unless `--parallel[=N]` (Bun 1.4); `--max-concurrency` is per-file test concurrency, not a worker cap; no variable | none needed; a repo that passes `--parallel` sets its own N |

## Token and cache effect

- The commands path and the Makefile path spend **no tokens** (no usage on any step): a model that runs the given
  commands and copies the outcome costs latency and cents and can misreport a red run as green, where code does the
  same by exit code. Both are the common paths for the repos that matter.
- The discovery agent's stable rules live in `agents/check/AGENTS.md` (the cacheable prefix, identical for every run);
  the per-run prompt is three short lines (cwd, idle window, mode) at the end.
- The retry is a fresh session with the same prompt plus a short directive, so it re-reads the cached prefix at the
  cache-read rate; a second miss costs two sessions and no more.
- The agent is told to run each command once and never to re-read: that, not the prompt size, is where tokens go.
  Route `check` is the cheap classify seat.

## Route

Model and rate: `packages/routes/src/table/check.ts` (the only home of model ids). Source seat: agent-gateway
`GET /api/routing`, 2026-10-27, unless noted.

| Route | Source seat | Wire |
|-|-|-|
| `check` | `check` (CLASSIFY) | opencode |
